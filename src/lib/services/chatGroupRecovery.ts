/**
 * What this device's own evidence says about a message it could not open.
 *
 * - `foreign-keys`: another member's message opened at this device's current
 *   epoch (the line cursor is cleared whenever the epoch is replaced), so at
 *   least one other member is on the same line; the unopenable payloads were
 *   sealed under keys this line does not use.
 * - `behind`: no such proof. This device may have missed a group change, and
 *   the outbound gate already holds sends.
 * - `poisoned`: the inner MLS state failed, not the outer seal — a different
 *   (existing) recovery path owns it.
 */
export type ChatGroupUnopenedVerdict = 'poisoned' | 'foreign-keys' | 'behind' | 'catch-up';

/**
 * The cursor the UI should name for "something here would not open". The
 * durable frontier is earliest; a drop-recovery horizon is next; `staleMark`
 * is the fallback that survives document adoption clearing the frontier (the
 * incident had `staleMark.cursor` 338 but no `firstUnopenedCursor` and no sync
 * issues, so neither banner rendered). No evidence means no banner.
 */
export function chatGroupUnopenedCursor(input: {
	firstUnopenedCursor?: number;
	dropHorizon?: number;
	staleMarkCursor?: number;
}): number | undefined {
	return input.firstUnopenedCursor ?? input.dropHorizon ?? input.staleMarkCursor;
}

export function classifyChatGroupUnopened(input: {
	poisoned: boolean;
	/** Any UI evidence cursor, including old drop issues. */
	firstUnopenedCursor?: number;
	/** The durable behind frontier, cleared by document adoption. */
	durableFrontier?: number;
	/** Cursor of the adopted document that made the MLS state current. */
	adoptedCursor?: number;
	/** Fresh stale/sibling evidence earned after adoption. */
	stateBehind?: boolean;
	lineCursor?: number;
}): ChatGroupUnopenedVerdict | undefined {
	if (input.poisoned) return 'poisoned';
	if (input.firstUnopenedCursor === undefined) return undefined;
	if (
		input.durableFrontier === undefined &&
		input.stateBehind !== true &&
		input.adoptedCursor !== undefined &&
		input.firstUnopenedCursor <= input.adoptedCursor
	)
		return 'catch-up';
	return input.lineCursor !== undefined ? 'foreign-keys' : 'behind';
}

/**
 * Line evidence for records written before `lineCursor` existed: the newest
 * inbound message from another member after the current epoch began, within
 * the loaded window. Best-effort by design — a window without such a message
 * yields no evidence rather than a guess.
 */
export function deriveLineCursor(input: {
	epochStartCursor: number | undefined;
	ownerPubkey: string | undefined;
	messages: ReadonlyArray<{ cursor: number; direction: string; sender: string }>;
}): number | undefined {
	if (input.epochStartCursor === undefined || input.ownerPubkey === undefined) return undefined;
	const owner = input.ownerPubkey.toLowerCase();
	let line: number | undefined;
	for (const message of input.messages) {
		if (message.direction !== 'inbound' || !message.sender) continue;
		if (message.sender.toLowerCase() === owner) continue;
		if (message.cursor <= input.epochStartCursor) continue;
		if (line === undefined || message.cursor > line) line = message.cursor;
	}
	return line;
}

/**
 * Actionable attention for a group list — built on the same verdict
 * `ChatHeader` uses to warn, never the raw `syncIssues` log (which keeps old,
 * healed or off-line-sender rows until flushed). Removed groups, `foreign-keys`
 * and clean groups all return `undefined`.
 */
export type ChatGroupAttentionKind = 'poisoned' | 'behind' | 'catch-up' | 'sibling-hold';

export function classifyChatGroupAttention(input: {
	removed: boolean;
	verdict?: ChatGroupUnopenedVerdict;
	skippedSiblingCommit?: unknown;
}): ChatGroupAttentionKind | undefined {
	if (input.removed) return undefined;
	if (input.verdict === 'poisoned') return 'poisoned';
	// Skipped sibling commits block commits even without an unopened cursor.
	if (input.skippedSiblingCommit) return 'sibling-hold';
	if (input.verdict === 'behind') return 'behind';
	if (input.verdict === 'catch-up') return 'catch-up';
	return undefined;
}

/** Higher sorts earlier in attention lists; clean and removed groups keep their relative order. */
export function chatGroupAttentionRank(kind: ChatGroupAttentionKind | undefined): number {
	if (kind === 'poisoned') return 4;
	if (kind === 'behind' || kind === 'sibling-hold') return 3;
	if (kind === 'catch-up') return 2;
	return 0;
}

export function chatGroupAttentionWarning(
	kind: ChatGroupAttentionKind | undefined
): { label: string; destructive?: boolean } | undefined {
	switch (kind) {
		case 'poisoned':
			return {
				label: 'This group is in an unhealthy state — open group details to recover',
				destructive: true
			};
		case 'behind':
			return { label: 'This device may be behind this group' };
		case 'sibling-hold':
			return { label: "Waiting for your other device's group update (read-only)" };
		case 'catch-up':
			return { label: 'Some earlier messages are still missing' };
		default:
			return undefined;
	}
}

export interface ChatGroupAttentionSummary {
	behindCount: number;
	catchUpCount: number;
	poisonedCount: number;
	/** Groups needing attention (removed groups and foreign-keys excluded). */
	total: number;
}

export function summarizeChatGroupAttention(
	kinds: Iterable<ChatGroupAttentionKind | undefined>
): ChatGroupAttentionSummary {
	let behindCount = 0;
	let catchUpCount = 0;
	let poisonedCount = 0;
	for (const kind of kinds) {
		if (kind === 'behind' || kind === 'sibling-hold') behindCount += 1;
		else if (kind === 'catch-up') catchUpCount += 1;
		else if (kind === 'poisoned') poisonedCount += 1;
	}
	return {
		behindCount,
		catchUpCount,
		poisonedCount,
		total: behindCount + catchUpCount + poisonedCount
	};
}

/** Short non-zero breakdown, e.g. `"2 behind · 3 missing"`; empty string when all clear. */
export function formatAttentionSummary(summary: ChatGroupAttentionSummary): string {
	const parts: string[] = [];
	if (summary.behindCount > 0) parts.push(`${summary.behindCount} behind`);
	if (summary.catchUpCount > 0) parts.push(`${summary.catchUpCount} missing`);
	if (summary.poisonedCount > 0) parts.push(`${summary.poisonedCount} unhealthy`);
	return parts.join(' · ');
}
