import { normalizePubKey } from '$lib/utils';

/**
 * Pure guard rules for auto-approving join requests. Kept out of the runner so
 * every rule is unit-testable without MLS state or a coordinator.
 *
 * The feature exists to save admins a tap, not to make membership decisions for
 * them: a removed person stays manual, and an existing member's repair is
 * rate-limited to one automatic replace per person per day.
 */

/** Keep each MLS Commit bounded; the runner drains larger backlogs in serial batches. */
export const MAX_AUTO_APPROVE_BATCH_SIZE = 15;

/** Session attempts per request before it is left for a human. */
export const MAX_AUTO_APPROVE_ATTEMPTS = 3;

/** How many newcomers one hour may auto-admit until a person looks: a script holding the link can't add more. */
export const DEFAULT_AUTO_APPROVE_HOURLY_CAP = 10;
export const AUTO_APPROVE_CAP_CHOICES = [2, 5, 10, 25, 50] as const;
export const AUTO_APPROVE_CAP_WINDOW_MS = 60 * 60 * 1000;

/** At most one automatic repair re-add per person per chat in this window. */
export const AUTO_REPAIR_WINDOW_MS = 24 * 60 * 60 * 1000;

/** A stored cap read safely: anything outside the offered choices falls back to the default. */
export function normalizeAutoApproveCap(value: unknown): number {
	return typeof value === 'number' &&
		(AUTO_APPROVE_CAP_CHOICES as readonly number[]).includes(value)
		? value
		: DEFAULT_AUTO_APPROVE_HOURLY_CAP;
}

export interface AutoApproveCandidate {
	/** Stable id of the join request row. */
	id: string;
	/** Requester's stable pubkey (normalized here). */
	requester: string;
	/** Request timestamp in ms. */
	at: number;
}

export interface AutoApproveGroupContext {
	/** The active account is an admin of this group. */
	isAdmin: boolean;
	/** Current member pubkeys. */
	members: string[];
	/** Pubkeys turned away by a removal (self-leaves and later re-adds excluded). */
	removed: string[];
	/** Session attempt counts by request id. */
	attempts: Record<string, number>;
	/** Requests already being accepted by hand. */
	submitting: string[];
	/** Newcomers this device may still auto-admit in the current hour (absent = no cap). */
	capRemaining?: number;
}

/**
 * Up to one batch of requests this group may auto-approve now, oldest first.
 * Every skip is a guard: not an admin, already a member, previously removed,
 * already being handled by hand, out of attempts, or over the hour's cap.
 */
export function selectAutoApproveTargets(
	candidates: AutoApproveCandidate[],
	context: AutoApproveGroupContext
): AutoApproveCandidate[] {
	if (!context.isAdmin) return [];

	const members = new Set(context.members.map(normalizePubKey));
	const removed = new Set(context.removed.map(normalizePubKey));
	const submitting = new Set(context.submitting);

	const limit = Math.max(
		0,
		Math.min(MAX_AUTO_APPROVE_BATCH_SIZE, context.capRemaining ?? Infinity)
	);
	if (limit === 0) return [];
	const seen = new Set<string>();
	const targets: AutoApproveCandidate[] = [];
	for (const candidate of [...candidates].sort((a, b) => a.at - b.at)) {
		const requester = normalizePubKey(candidate.requester);
		if (!requester) continue;
		if (seen.has(requester)) continue;
		if (members.has(requester)) continue;
		if (removed.has(requester)) continue;
		if (submitting.has(candidate.id)) continue;
		if ((context.attempts[candidate.id] ?? 0) >= MAX_AUTO_APPROVE_ATTEMPTS) continue;
		seen.add(requester);
		targets.push(candidate);
		if (targets.length >= limit) break;
	}
	return targets;
}
