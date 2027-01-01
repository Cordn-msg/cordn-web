/**
 * Kind reference parsing, send-side tag building, and the shared annotation
 * index. See `src/lib/chat/README.md`.
 *
 * Parsers are pure functions of `(kind, content, tags)` — they do not depend on
 * `StoredChatMessage`. The annotation index is consumed by the chat shell (for
 * the inline view-model fold) and by search (for its own scoping); rich
 * renderers call the parsers directly to self-resolve their context.
 */
import { safeNormalizePubKey, samePubKey } from '$lib/utils';
import { ChatKinds } from '$lib/chat/kinds';
import { createPollMessageTags, createPollResponseTags, type PollDraft } from '$lib/chat/polls';
import { emojiMapFromTags, nameOfWholeShortcode, type EmojiDisplay } from '$lib/chat/emoji';
import type { StoredChatMessage } from '$lib/services/chatGroupMessages.svelte';

// ---------------------------------------------------------------------------
// Reference + target types
// ---------------------------------------------------------------------------

export interface ChatMessageReplyTarget {
	id: string;
	pubkey: string;
	kind: number;
	content: string;
	tags: string[][];
	/** The parent's epoch key when its quote carries custom emoji. */
	mediaKeyBase64?: string;
}

/** Common target shape for annotation sends (reaction / edit / delete).
 *  All three carry exactly {id, pubkey, kind}; one type replaces three. */
export interface MessageTarget {
	id: string;
	pubkey: string;
	kind: number;
}

export interface ChatMessageThreadReference {
	rootId: string;
	rootPubkey: string;
	rootKind: number;
	parentId: string;
	parentPubkey: string;
	parentKind: number;
}

export interface ChatMessageReactionReference {
	targetId: string;
	targetPubkey: string;
	targetKind: number;
	reaction: string;
}

export interface ChatMessageEditReference {
	targetId: string;
}

export interface ChatMessageDeleteReference {
	targetId: string;
	targetKind: number;
}

export type PinOp = 'add' | 'remove';

export interface ChatMessagePinReference {
	targetId: string;
	op: PinOp;
}

// ---------------------------------------------------------------------------
// Tag helpers
// ---------------------------------------------------------------------------

function findTag(tags: string[][], name: string): string[] | undefined {
	return tags.find((tag) => tag[0] === name);
}

function isFiniteKind(value: string | undefined): value is string {
	if (!value) return false;
	return Number.isFinite(Number(value));
}

// ---------------------------------------------------------------------------
// Send-side tag builders (consumed by resolveOutboundMessage)
// ---------------------------------------------------------------------------

function createReplyMessageTags(target: ChatMessageReplyTarget): string[][] {
	const rootEventTag = findTag(target.tags, 'E');
	const rootKindTag = findTag(target.tags, 'K');
	const rootPubkeyTag = findTag(target.tags, 'P');

	const rootId = rootEventTag?.[1] ?? target.id;
	const rootPubkey = rootPubkeyTag?.[1] ?? rootEventTag?.[3] ?? target.pubkey;
	const rootKind = rootKindTag?.[1] ?? String(target.kind);

	return [
		['E', rootId, '', rootPubkey],
		['K', rootKind],
		['P', rootPubkey],
		['e', target.id, '', target.pubkey],
		['k', String(target.kind)],
		['p', target.pubkey]
	];
}

function createReactionMessageTags(target: MessageTarget): string[][] {
	return [
		['e', target.id, '', target.pubkey],
		['p', target.pubkey],
		['k', String(target.kind)]
	];
}

export function createEditMessageTags(target: MessageTarget, tags: string[][] = []): string[][] {
	return [
		['e', target.id, '', target.pubkey],
		['p', target.pubkey],
		['k', String(target.kind)],
		...tags
	];
}

function createDeleteMessageTags(target: MessageTarget): string[][] {
	return [
		['e', target.id, '', target.pubkey],
		['k', String(target.kind)]
	];
}

function createPinMessageTags(target: MessageTarget, op: PinOp): string[][] {
	return [
		['e', target.id, '', target.pubkey],
		['p', target.pubkey],
		['k', String(target.kind)],
		['op', op]
	];
}

// ---------------------------------------------------------------------------
// Inbound reference parsers
// ---------------------------------------------------------------------------

export function getMessageThreadReference(tags: string[][]): ChatMessageThreadReference | null {
	const rootEventTag = findTag(tags, 'E');
	const rootKindTag = findTag(tags, 'K');
	const parentEventTag = findTag(tags, 'e');
	const parentKindTag = findTag(tags, 'k');

	if (!rootEventTag || !rootKindTag || !parentEventTag || !parentKindTag) {
		return null;
	}

	if (!isFiniteKind(rootKindTag[1]) || !isFiniteKind(parentKindTag[1])) {
		return null;
	}

	const rootId = rootEventTag[1];
	const parentId = parentEventTag[1];
	const rootPubkey = findTag(tags, 'P')?.[1] ?? rootEventTag[3] ?? '';
	const parentPubkey = findTag(tags, 'p')?.[1] ?? parentEventTag[3] ?? '';

	if (!rootId || !parentId || !rootPubkey || !parentPubkey) {
		return null;
	}

	return {
		rootId,
		rootPubkey,
		rootKind: Number(rootKindTag[1]),
		parentId,
		parentPubkey,
		parentKind: Number(parentKindTag[1])
	};
}

export function getMessageReactionReference(
	kind: number,
	content: string,
	tags: string[][]
): ChatMessageReactionReference | null {
	if (kind !== ChatKinds.Reaction) {
		return null;
	}

	const eventTag = findTag(tags, 'e');
	const pubkeyTag = findTag(tags, 'p');
	const kindTag = findTag(tags, 'k');
	const reaction = content.trim();

	if (!eventTag?.[1] || !pubkeyTag?.[1] || !kindTag?.[1] || !reaction) {
		return null;
	}

	if (!isFiniteKind(kindTag[1])) {
		return null;
	}

	return {
		targetId: eventTag[1],
		targetPubkey: pubkeyTag[1],
		targetKind: Number(kindTag[1]),
		reaction
	};
}

export function getMessageEditReference(
	kind: number,
	content: string,
	tags: string[][]
): ChatMessageEditReference | null {
	if (kind !== ChatKinds.Edit || !content.trim()) {
		return null;
	}

	const eventTag = findTag(tags, 'e');
	if (!eventTag?.[1]) {
		return null;
	}

	return {
		targetId: eventTag[1]
	};
}

export function getMessageDeleteReference(
	kind: number,
	tags: string[][]
): ChatMessageDeleteReference | null {
	if (kind !== ChatKinds.Deletion) {
		return null;
	}

	const eventTag = findTag(tags, 'e');
	const kindTag = findTag(tags, 'k');
	if (!eventTag?.[1] || !isFiniteKind(kindTag?.[1])) {
		return null;
	}

	return {
		targetId: eventTag[1],
		targetKind: Number(kindTag[1])
	};
}

export function getMessagePinReference(
	kind: number,
	tags: string[][]
): ChatMessagePinReference | null {
	if (kind !== ChatKinds.Pin) {
		return null;
	}

	const eventTag = findTag(tags, 'e');
	if (!eventTag?.[1]) {
		return null;
	}

	const op = findTag(tags, 'op')?.[1];
	if (op !== 'add' && op !== 'remove') {
		return null;
	}

	return {
		targetId: eventTag[1],
		op
	};
}

// ---------------------------------------------------------------------------
// Outbound kind + tag resolution (unified so send stays in sync with parsing)
// ---------------------------------------------------------------------------

export interface OutboundMessageInput {
	content: string;
	tags?: string[][];
	replyTo?: ChatMessageReplyTarget;
	reactionTo?: MessageTarget;
	editTo?: MessageTarget;
	deleteTo?: MessageTarget;
	pinTo?: MessageTarget;
	pinOp?: PinOp;
	/** Kind-1068 poll send: question in `content`, option/polltype/endsAt tags
	 *  built (and validated) here from the draft. */
	poll?: PollDraft;
	/** Kind-1018 poll response: complete selection of option ids for the poll.
	 *  `content` is the human-readable fallback for clients without polls. */
	voteTo?: { target: MessageTarget; optionIds: string[] };
	/** Explicit kind for replays of an already-resolved intent (offline outbox):
	 *  the plain branch preserves it instead of re-deriving Text/ThreadReply. */
	kind?: number;
}

export interface OutboundMessageShape {
	kind: number;
	content: string;
	tags: string[][];
}

/** Resolves the outbound kind, content, and tags for a send. Replaces the two
 *  parallel switches (one for tags, one for kind) that previously had to be
 *  kept in sync by hand. */
export function resolveOutboundMessage(input: OutboundMessageInput): OutboundMessageShape {
	const isReaction = Boolean(input.reactionTo);
	const isEdit = Boolean(input.editTo);
	const isDelete = Boolean(input.deleteTo);
	const isPin = Boolean(input.pinTo);

	if (input.poll) {
		return {
			kind: ChatKinds.Poll,
			content: input.poll.question,
			tags: createPollMessageTags(input.poll)
		};
	}

	if (input.voteTo) {
		return {
			kind: ChatKinds.PollResponse,
			// Bubble text for pre-poll clients; the NIP-31 `alt` tag in the tags
			// covers future clients that know to fall back to it.
			content: input.content,
			tags: createPollResponseTags(input.voteTo.target, input.voteTo.optionIds)
		};
	}

	if (isPin) {
		return {
			kind: ChatKinds.Pin,
			content: '',
			tags: createPinMessageTags(input.pinTo!, input.pinOp ?? 'add')
		};
	}

	if (isReaction) {
		return {
			kind: ChatKinds.Reaction,
			content: input.content,
			tags: [...createReactionMessageTags(input.reactionTo!), ...(input.tags ?? [])]
		};
	}

	if (isDelete) {
		return {
			kind: ChatKinds.Deletion,
			content: '',
			tags: createDeleteMessageTags(input.deleteTo!)
		};
	}

	if (isEdit) {
		return {
			kind: ChatKinds.Edit,
			content: input.content.trim(),
			tags: createEditMessageTags(input.editTo!, input.tags)
		};
	}

	return {
		kind: input.kind ?? (input.replyTo ? ChatKinds.ThreadReply : ChatKinds.Text),
		content: input.content.trim(),
		tags: [...(input.replyTo ? createReplyMessageTags(input.replyTo) : []), ...(input.tags ?? [])]
	};
}

// ---------------------------------------------------------------------------
// Annotation index — shared by the chat shell (inline fold) and search
// ---------------------------------------------------------------------------

export interface ReactionIndexEntry {
	emoji: string;
	/** Reactor pubkey -> their kind-7 event ids (multi-device reacting adds
	 *  ids; membership means "at least one live reaction event", so deleting
	 *  one of two events keeps the chip). */
	reactors: Map<string, Set<string>>;
	/** A custom emoji picture carried by the first reaction event that has one. */
	display?: EmojiDisplay;
	mediaKeyBase64?: string;
}

export interface AnnotationIndex {
	byEventId: Map<string, StoredChatMessage>;
	/** targetId -> (emoji -> entry) */
	reactionMap: Map<string, Map<string, ReactionIndexEntry>>;
	/** targetId -> latest edit message */
	editMap: Map<string, StoredChatMessage>;
	/** ids of messages whose deletion has been validated */
	deletedIds: Set<string>;
	/** targetId -> winning pin op (last-write-wins). `op === 'add'` means the
	 *  target is currently pinned; the entry carries who/when for ordering. */
	pinSet: Map<string, PinIndexEntry>;
}

export interface PinIndexEntry {
	targetId: string;
	op: PinOp;
	pinnedBy: string;
	pinnedAt: number;
	cursor: number;
}

/** Builds the reaction/edit/delete index over a group's messages. Both the chat
 *  shell (for the inline view-model fold) and search consume this so the
 *  resolution rules cannot drift between them.
 *
 *  `messages` is iterated once per annotation kind (deletes, reactions,
 *  edits, pins) in creation order — deletes must be known before reactions
 *  and edits resolve, so that ordering is load-bearing; pins are
 *  order-independent. */
export function buildAnnotationIndex(messages: StoredChatMessage[]): AnnotationIndex {
	const byEventId = new Map(messages.map((message) => [message.id, message]));
	const reactionMap = new Map<string, Map<string, ReactionIndexEntry>>();
	const editMap = new Map<string, StoredChatMessage>();
	const deletedIds = new Set<string>();
	const pinSet = new Map<string, PinIndexEntry>();

	// Deletes resolve first: a deleted event must not contribute to the
	// reaction/edit folds below (this includes kind-5 deletions of kind-7
	// reaction events themselves — removing a reaction un-chips it).
	for (const message of messages) {
		const reference = getMessageDeleteReference(message.kind, message.tags);
		if (!reference) continue;

		const original = byEventId.get(reference.targetId);
		if (!original) continue;
		if (reference.targetKind !== original.kind) continue;
		if (!samePubKey(original.sender, message.sender)) continue;

		deletedIds.add(reference.targetId);
	}

	for (const message of messages) {
		if (deletedIds.has(message.id)) continue;

		const reference = getMessageReactionReference(message.kind, message.content, message.tags);
		if (!reference) continue;

		const sender = safeNormalizePubKey(message.sender);
		if (!sender) continue; // malformed sender: the reaction can't be attributed

		const byEmoji = reactionMap.get(reference.targetId) ?? new Map<string, ReactionIndexEntry>();
		const entry = byEmoji.get(reference.reaction) ?? {
			emoji: reference.reaction,
			reactors: new Map<string, Set<string>>()
		};

		const eventIds = entry.reactors.get(sender) ?? new Set<string>();
		eventIds.add(message.id);
		entry.reactors.set(sender, eventIds);
		const customName = nameOfWholeShortcode(reference.reaction);
		const custom = customName ? emojiMapFromTags(message.tags).get(customName) : undefined;
		if (custom && (!entry.display || (custom.media && !entry.display.media))) {
			entry.display = custom;
			entry.mediaKeyBase64 = custom.media ? message.mediaKeyBase64 : undefined;
		}
		byEmoji.set(reference.reaction, entry);
		reactionMap.set(reference.targetId, byEmoji);
	}

	for (const message of messages) {
		const reference = getMessageEditReference(message.kind, message.content, message.tags);
		if (!reference) continue;
		if (deletedIds.has(reference.targetId)) continue;

		const original = byEventId.get(reference.targetId);
		if (!original) continue;
		if (!samePubKey(original.sender, message.sender)) continue;

		const current = editMap.get(reference.targetId);
		if (!current || message.createdAt > current.createdAt) {
			editMap.set(reference.targetId, message);
		}
	}

	for (const message of messages) {
		const reference = getMessagePinReference(message.kind, message.tags);
		if (!reference) continue;

		// Any member may pin/unpin (no author check, unlike edits/deletes).
		// Last-write-wins by createdAt; ties break on cursor (monotonic).
		const current = pinSet.get(reference.targetId);
		if (
			!current ||
			message.createdAt > current.pinnedAt ||
			(message.createdAt === current.pinnedAt && message.cursor > current.cursor)
		) {
			pinSet.set(reference.targetId, {
				targetId: reference.targetId,
				op: reference.op,
				pinnedBy: safeNormalizePubKey(message.sender),
				pinnedAt: message.createdAt,
				cursor: message.cursor
			});
		}
	}

	return { byEventId, reactionMap, editMap, deletedIds, pinSet };
}

/** Single-target edit/delete overlay using the exact predicates and rules of
 *  `buildAnnotationIndex` — for one-off surfaces like the chat-list preview
 *  line that need only one message's effective state without a full fold. */
export function resolveMessageOverlay(
	target: StoredChatMessage,
	messages: readonly StoredChatMessage[]
): { deleted: boolean; edit?: StoredChatMessage } {
	let deleted = false;
	let edit: StoredChatMessage | undefined;
	for (const message of messages) {
		if (message.kind !== ChatKinds.Deletion && message.kind !== ChatKinds.Edit) continue;
		const deleteRef = getMessageDeleteReference(message.kind, message.tags);
		if (
			deleteRef &&
			deleteRef.targetId === target.id &&
			deleteRef.targetKind === target.kind &&
			samePubKey(target.sender, message.sender)
		) {
			deleted = true;
			continue;
		}
		const editRef = getMessageEditReference(message.kind, message.content, message.tags);
		if (!editRef || editRef.targetId !== target.id) continue;
		if (!samePubKey(target.sender, message.sender)) continue;
		if (!edit || message.createdAt > edit.createdAt) edit = message;
	}
	return { deleted, edit: deleted ? undefined : edit };
}
