import { browser } from '$app/environment';

import { manager } from './accountManager.svelte';
import {
	RemovedFromGroupError,
	confirmChatGroupDelivery,
	ensureGroupsLoaded,
	getChatGroup,
	isChatGroupPoisoned,
	isSiblingRemovalHoldActive,
	isChatGroupRemoved,
	listChatGroupMessages,
	sendChatGroupMessage
} from './chatGroups.svelte';
import { getChatStorage, type StoredChatOutboxRecord } from '$lib/storage/chatStorage';
import {
	addPendingEdit,
	addPendingMessage,
	replaceAllPending,
	replaceAllPendingEdits,
	removePendingEdit,
	removePendingMessage,
	updatePendingEdit,
	updatePendingMessage,
	type PendingEdit
} from './chatOutbox.svelte';
import { getChatGroupResumePromise } from './chatGroupWatchStatus.svelte';
import { ChatKinds } from '$lib/chat/kinds';
import { stampClientTag } from '$lib/chat/clientTag';
import { currentClientTag } from '$lib/services/chatComposerSettings.svelte';
import {
	createEditMessageTags,
	type ChatMessageReplyTarget,
	type MessageTarget
} from '$lib/chat/references';
import { ensureEmojiCollectionLoaded } from '$lib/services/chatEmojiCollection.svelte';
import { describeEmojiFailures, emojiMediaTagsForContent } from './chatEmojiMedia';
import { emojiDisplayTags } from './chatEmojiPacks.svelte';
import { buildReplyQuote } from '$lib/chat/replyQuote';
import type { ChatMessage as UiChatMessage } from '$lib/components/chat/chat.types';
import { errorMessage, formatUnixTimestamp, normalizePubKey } from '$lib/utils';
import {
	REMOVED_FROM_GROUP_SEND_DETAIL,
	isPermanentSendFailureDetail
} from '$lib/chat/sendFailureDetail';

export { OUTBOX_ID_PREFIX };

/**
 * Offline outbox — durable queue of plaintext send INTENTS.
 *
 * Text sends persist here BEFORE any network attempt, so they survive reload,
 * app close, and offline spells. The drain re-encrypts each intent against the
 * group's CURRENT MLS state at attempt time (which makes epoch changes while
 * queued a no-op) and posts strictly FIFO per group — MLS generations must stay
 * contiguous per sender, so a blocked head blocks its group's queue.
 *
 * Duplicate safety: msg_post has no server-side dedup, so every attempt
 * persists its event id (via sendChatGroupMessage's onSealed hook) BEFORE the
 * post. An ambiguous outcome (timeout / app closed mid-post) is resolved by a
 * per-group backlog fetch + event-id check before any retry — confirm-before-
 * retry through the entry's OWN coordinator, so a dead coordinator blocks only
 * its group's lane. Retries also derive the SAME event id (frozen created_at
 * at enqueue), so even a duplicate that slips through collapses everywhere via
 * ingestion's event-id dedupe.
 *
 * Scope: text/reply/mention sends and edits. Media (upload-first), reactions,
 * deletes, and pins keep their direct fail-fast paths. The optional `client` tag
 * is stamped into `tags` at enqueue time, so a queued message goes out as it was
 * queued (matching Staircase's outbox convention).
 */

const OUTBOX_ID_PREFIX = 'outbox:';
const RETRY_BACKOFF_BASE_MS = 15_000;
const RETRY_BACKOFF_MAX_MS = 5 * 60_000;
const RETRY_INTERVAL_MS = 30_000;
/** Web Lock name for cross-tab lane serialization (per group: `${DRAIN_LOCK}:${groupId}`). */
const DRAIN_LOCK = 'cordn-outbox-drain';

/** In-memory bookkeeping for hydrated entries (seq → record). The chatOutbox
 *  projection is the reactive UI; this map is for retry/lookup plumbing. */
const entriesBySeq = new Map<number, StoredChatOutboxRecord>();

let lastSeq = 0;
let draining = false;
let drainAgain = false;
let retryTimer: ReturnType<typeof setInterval> | undefined;
/** In-flight lanes by group — one lane per group, ever (MLS FIFO within the
 *  group). Lanes run DETACHED from the scheduler so one coordinator's 8-20s
 *  attempt/confirm time never delays another group's sends. */
const laneInFlight = new Map<string, Promise<void>>();
/** Groups whose lane was requested while their lane was running — only these
 *  re-arm the drain on lane completion (entries arrived mid-lane). Unconditional
 *  re-arming would hot-loop: a lane that instantly breaks on backoff would
 *  re-dispatch itself forever. */
const laneDeferred = new Set<string>();

function activePubkey(): string {
	const pubkey = manager.getActive()?.pubkey;
	return pubkey ? normalizePubKey(pubkey) : '';
}

function nextSeq(): number {
	// ponytail: time-derived monotonic seq; two tabs enqueuing in the same ms can
	// collide (last write wins) — hydrate-on-focus re-seeds, so it needs same-ms
	// cross-tab sends to bite. Per-tab counters + a lock would close it.
	lastSeq = Math.max(Date.now(), lastSeq + 1);
	return lastSeq;
}

function bubbleId(entry: Pick<StoredChatOutboxRecord, 'seq'>): string {
	return `${OUTBOX_ID_PREFIX}${entry.seq}`;
}

function outboxEntryToChatMessage(entry: StoredChatOutboxRecord): UiChatMessage {
	return {
		id: bubbleId(entry),
		// Once an attempt is sealed, point eventId at the real event id so the
		// UI can hide the bubble the instant its confirmed copy is ingested
		// (live-subscription echo / backlog) — never render both at once.
		eventId: entry.attemptedEventId ?? bubbleId(entry),
		author: entry.ownerPubkey,
		text: entry.content,
		kind: entry.kind ?? ChatKinds.Text,
		createdAt: entry.createdAt,
		timeLabel: formatUnixTimestamp(entry.createdAt, true, false),
		isOwn: true,
		deliveryState: entry.state === 'failed' ? 'error' : 'queued',
		deliveryDetail: entry.lastError,
		reactions: [],
		tags: entry.tags,
		// The queued bubble can draw its pack emoji from the local pack list; the
		// sent event carries only the encrypted `emoji-media` tags.
		displayTags: emojiDisplayTags(entry.content),
		emojiBlocked: entry.emojiBlocked,
		replyTo: entry.replyTo
			? buildReplyQuote({
					id: entry.replyTo.id,
					author: entry.replyTo.pubkey,
					content: entry.replyTo.content,
					tags: entry.replyTo.tags,
					mediaKeyBase64: entry.replyTo.mediaKeyBase64
				})
			: undefined
	};
}

/** Was this intent's last attempt actually delivered? (Backlog check.) */
function isEditEntry(entry: Pick<StoredChatOutboxRecord, 'kind'>): boolean {
	return entry.kind === ChatKinds.Edit;
}

/** The edited message's id for an edit intent (its `e` tag, set at enqueue). */
function editTargetOf(entry: Pick<StoredChatOutboxRecord, 'tags'>): string {
	return entry.tags.find((tag) => tag[0] === 'e')?.[1] ?? '';
}

function outboxEntryToPendingEdit(entry: StoredChatOutboxRecord): PendingEdit {
	return {
		id: bubbleId(entry),
		targetId: editTargetOf(entry),
		content: entry.content,
		deliveryState: entry.state === 'failed' ? 'error' : 'queued',
		deliveryDetail: entry.lastError,
		emojiBlocked: entry.emojiBlocked
	};
}

/** Reflect an entry's delivery state in its UI projection: the pending bubble
 *  for text sends, the target's optimistic edit for kind-1010 intents. */
function projectDeliveryState(
	entry: StoredChatOutboxRecord,
	patch: {
		deliveryState: UiChatMessage['deliveryState'];
		deliveryDetail?: string;
		eventId?: string;
	}
) {
	if (isEditEntry(entry)) {
		updatePendingEdit(entry.groupId, bubbleId(entry), (edit) => ({
			...edit,
			deliveryState: patch.deliveryState,
			deliveryDetail: patch.deliveryDetail,
			emojiBlocked: Boolean(entry.emojiBlocked)
		}));
		return;
	}
	updatePendingMessage(entry.groupId, bubbleId(entry), (message) => ({
		...message,
		...patch,
		emojiBlocked: Boolean(entry.emojiBlocked)
	}));
}

function dropProjection(entry: StoredChatOutboxRecord) {
	if (isEditEntry(entry)) {
		removePendingEdit(entry.groupId, bubbleId(entry));
		return;
	}
	removePendingMessage(entry.groupId, bubbleId(entry));
}

function isConfirmedDelivered(entry: StoredChatOutboxRecord): boolean {
	if (!entry.attemptedEventId) return false;
	return listChatGroupMessages(entry.groupId).some(
		(message) => message.id === entry.attemptedEventId
	);
}

function withinBackoff(entry: StoredChatOutboxRecord): boolean {
	if (entry.attempts <= 0 || !entry.lastAttemptAt) return false;
	const delay = Math.min(RETRY_BACKOFF_BASE_MS * 2 ** (entry.attempts - 1), RETRY_BACKOFF_MAX_MS);
	return Date.now() - entry.lastAttemptAt < delay;
}

function isAccountAbort(error: unknown): boolean {
	if (error instanceof DOMException && error.name === 'AbortError') return true;
	return /^You must be logged in/i.test(errorMessage(error));
}

/** Errors that no amount of retrying will fix: the intent is undeliverable. */
function isDefinitiveFailure(error: unknown): boolean {
	if (error instanceof RemovedFromGroupError) return true;
	const message = errorMessage(error);
	if (/unhealthy and is read-only/i.test(message)) return true;
	if (/Message content is required/i.test(message)) return true;
	return false;
}

function isAmbiguousTimeout(error: unknown): boolean {
	return /timed out/i.test(errorMessage(error));
}

async function dropEntry(entry: StoredChatOutboxRecord): Promise<void> {
	entriesBySeq.delete(entry.seq);
	// UI removal BEFORE the awaited storage delete: the confirmed copy is
	// already reactive in the message store at this point, and any await in
	// between renders both rows (visible jump) before the bubble disappears.
	dropProjection(entry);
	const storage = await getChatStorage();
	await storage.deleteOutboxEntry(entry.seq);
}

async function persistEntry(entry: StoredChatOutboxRecord): Promise<void> {
	entriesBySeq.set(entry.seq, entry);
	const storage = await getChatStorage();
	await storage.putOutboxEntry(entry);
}

/** Enqueue a text send. Adds the optimistic bubble synchronously (instant
 *  feedback), persists the intent, then kicks the drain — online or not. */
export function enqueueTextMessage(input: {
	groupId: string;
	content: string;
	tags?: string[][];
	replyTo?: ChatMessageReplyTarget;
	/** Resolved event kind (polls enqueue as kind 1068 with their option tags);
	 *  absent keeps the legacy Text resolution. */
	kind?: number;
}): void {
	const ownerPubkey = activePubkey();
	if (!ownerPubkey) return;
	const entry: StoredChatOutboxRecord = {
		seq: nextSeq(),
		groupId: input.groupId,
		ownerPubkey,
		content: input.content,
		tags: stampClientTag(input.tags ?? [], currentClientTag()),
		replyTo: input.replyTo,
		kind: input.kind,
		createdAt: Date.now(),
		state: 'queued',
		attempts: 0
	};
	addPendingMessage(input.groupId, outboxEntryToChatMessage(entry));
	void persistEntry(entry).then(() => requestDrain());
}

/** Queue an edit of an existing message. Same durable intent as text sends:
 *  persisted BEFORE any network attempt, drains FIFO with the group's other
 *  sends (MLS order), retries with the same event id. Unlike text it projects
 *  as the optimistic text swap + delivery clock on the TARGET message instead
 *  of a pending bubble. */
export function enqueueEditMessage(input: {
	groupId: string;
	target: MessageTarget;
	content: string;
	tags?: string[][];
}): void {
	const ownerPubkey = activePubkey();
	if (!ownerPubkey) return;
	const entry: StoredChatOutboxRecord = {
		seq: nextSeq(),
		groupId: input.groupId,
		ownerPubkey,
		content: input.content,
		tags: stampClientTag(createEditMessageTags(input.target, input.tags), currentClientTag()),
		kind: ChatKinds.Edit,
		createdAt: Date.now(),
		state: 'queued',
		attempts: 0
	};
	addPendingEdit(input.groupId, outboxEntryToPendingEdit(entry));
	void persistEntry(entry).then(() => requestDrain());
}

/** User tapped a failed pending bubble: reset backoff and retry immediately. */
export function retryOutboxEntry(id: string): void {
	if (!id.startsWith(OUTBOX_ID_PREFIX)) return;
	const entry = entriesBySeq.get(Number(id.slice(OUTBOX_ID_PREFIX.length)));
	if (!entry) return;
	// A send that can never succeed (removed from the group) is discard-only.
	if (isPermanentSendFailureDetail(entry.lastError)) return;
	entry.state = 'queued';
	entry.attempts = 0;
	entry.lastAttemptAt = undefined;
	entry.lastError = undefined;
	entry.emojiBlocked = undefined;
	projectDeliveryState(entry, { deliveryState: 'queued', deliveryDetail: undefined });
	void persistEntry(entry).then(() => requestDrain());
}

/** Send a bubble that was held back only by its custom emoji: the shortcodes
 *  travel as text, which is the choice the person just made explicitly. */
export function sendOutboxEntryWithoutEmoji(id: string): void {
	if (!id.startsWith(OUTBOX_ID_PREFIX)) return;
	const entry = entriesBySeq.get(Number(id.slice(OUTBOX_ID_PREFIX.length)));
	if (!entry) return;
	if (isPermanentSendFailureDetail(entry.lastError)) return;
	entry.skipEmojiMedia = true;
	entry.state = 'queued';
	entry.attempts = 0;
	entry.lastAttemptAt = undefined;
	entry.lastError = undefined;
	entry.emojiBlocked = undefined;
	projectDeliveryState(entry, { deliveryState: 'queued', deliveryDetail: undefined });
	void persistEntry(entry).then(() => requestDrain());
}

/** User discarded a wedged or failed pending bubble: the intent is abandoned
 *  (the "could not delete a wedged message" escape hatch). Safe for ambiguous
 *  entries too — a copy that already landed still arrives via ingestion;
 *  dropping only gives up on re-posting. */
export function discardOutboxEntry(id: string): void {
	if (!id.startsWith(OUTBOX_ID_PREFIX)) return;
	const entry = entriesBySeq.get(Number(id.slice(OUTBOX_ID_PREFIX.length)));
	if (!entry) return;
	void dropEntry(entry);
}

type AttemptOutcome = 'sent' | 'transient' | 'definitive' | 'abort';

async function attemptEntry(entry: StoredChatOutboxRecord): Promise<AttemptOutcome> {
	projectDeliveryState(entry, { deliveryState: 'sending' });
	try {
		// Custom emoji are re-encrypted per attempt: the blob is sealed under the
		// room's epoch, and an epoch may have moved while this intent waited.
		// shortcut: a retry after an epoch change makes a new tag and therefore a
		// new event id; confirm-before-retry covers the ordinary ambiguous case.
		// Persist the prepared tags on the entry if a duplicate ever shows up.
		const emojiMedia = entry.skipEmojiMedia
			? { tags: [], mediaKeyBase64: undefined, failed: [] }
			: await emojiMediaTagsForContent(entry.groupId, entry.content);
		// Held back rather than posted as bare text: the bubble showed a picture, and
		// sending the shortcode instead would be a different message. The person can
		// retry, or choose "send without emoji" on the failed bubble.
		if (emojiMedia.failed.length > 0) {
			entry.state = 'failed';
			entry.emojiBlocked = true;
			entry.lastError = describeEmojiFailures(emojiMedia.failed);
			await persistEntry(entry);
			projectDeliveryState(entry, {
				deliveryState: 'error',
				deliveryDetail: entry.lastError
			});
			return 'definitive';
		}
		await sendChatGroupMessage({
			groupId: entry.groupId,
			content: entry.content,
			tags: [...entry.tags, ...emojiMedia.tags],
			mediaKeyBase64: emojiMedia.mediaKeyBase64,
			replyTo: entry.replyTo,
			kind: entry.kind,
			clientTagApplied: true,
			// Frozen at enqueue: every retry re-seals against the group's CURRENT
			// MLS state (epoch changes stay a no-op) but derives the SAME event id,
			// so whichever attempt lands is confirmed by id everywhere — no more
			// permanently-stuck clocks when an earlier attempt's copy delivered.
			// ponytail: second-resolution created_at means two identical intents
			// enqueued within one second collide (pre-existing for direct sends too);
			// a nonce tag fixes it if it ever bites.
			eventCreatedAt: Math.floor(entry.createdAt / 1000),
			// Persist the attempt marker (event id + ambiguous) BEFORE the post
			// leaves, so any ambiguous outcome can be resolved by backlog check.
			onSealed: async (eventId) => {
				entry.attemptedEventId = eventId;
				entry.state = 'ambiguous';
				await persistEntry(entry);
				projectDeliveryState(entry, { deliveryState: 'sending', eventId });
			}
		});
		return 'sent';
	} catch (error) {
		if (isAccountAbort(error)) return 'abort';
		if (isDefinitiveFailure(error)) {
			entry.state = 'failed';
			if (error instanceof RemovedFromGroupError) {
				entry.lastError = REMOVED_FROM_GROUP_SEND_DETAIL;
			}
			await persistEntry(entry);
			projectDeliveryState(entry, {
				deliveryState: 'error',
				deliveryDetail: entry.lastError
			});
			return 'definitive';
		}
		// ponytail: a transient failure where the per-group confirm could not
		// run (offline) still falls through to one harmless re-attempt per drain;
		// the request never reaches the coordinator while truly offline. A
		// flapping connection inside the confirm window is the residual risk —
		// server-side msg_post dedup by event id closes it for good.
		entry.attempts += 1;
		entry.lastAttemptAt = Date.now();
		entry.state = isAmbiguousTimeout(error) ? 'ambiguous' : 'queued';
		entry.lastError = errorMessage(error);
		await persistEntry(entry);
		projectDeliveryState(entry, { deliveryState: 'queued', deliveryDetail: entry.lastError });
		return 'transient';
	}
}

/** Drain one group's FIFO lane. Strictly ordered within the group (MLS
 *  generations must stay contiguous per sender), fully independent of every
 *  other group's lane — a slow or dead coordinator stalls only its own group. */
async function drainGroupLane(
	groupId: string,
	groupEntries: StoredChatOutboxRecord[]
): Promise<void> {
	const group = getChatGroup(groupId);
	if (!group) {
		// Group deleted while queued — the intents die with it.
		for (const entry of groupEntries) await dropEntry(entry);
		return;
	}
	const removed = isChatGroupRemoved(group);
	// Multi-device sibling hold (Staircase siblingHoldStands): a Replace of our
	// shared leaf may be healed by a sibling's group document shortly. Keep these
	// sends queued (not permanently failed) during the hold window; the periodic
	// drain retries them once the group is active again.
	if (removed && isSiblingRemovalHoldActive(groupId)) return;
	if (removed || isChatGroupPoisoned(group)) {
		for (const entry of groupEntries) {
			entry.state = 'failed';
			// A poisoned chat can be repaired; only a removed one can never send again.
			entry.lastError = removed
				? REMOVED_FROM_GROUP_SEND_DETAIL
				: 'This chat is read-only until its sync is repaired.';
			await persistEntry(entry);
			projectDeliveryState(entry, {
				deliveryState: 'error',
				deliveryDetail: entry.lastError
			});
		}
		return;
	}
	// Confirm-before-retry, per group: one fetch per lane at most, through
	// THIS group's coordinator. A failed fetch (dead coordinator, offline)
	// blocks only this lane's ambiguous head — never another group's drain.
	let confirmed = false;
	let confirmSucceeded = false;
	for (const entry of groupEntries) {
		if (isConfirmedDelivered(entry)) {
			await dropEntry(entry);
			continue;
		}
		// 'failed' is terminal until the user taps retry (retryOutboxEntry
		// resets it) — auto-retrying a definitive failure would re-post an
		// undeliverable intent on every drain.
		if (entry.state === 'failed') continue;
		if (withinBackoff(entry)) break;
		// An ambiguous head is only retried after a successful per-group fetch
		// proved its event id absent. Runs only when a re-post is actually due
		// (past backoff): fetching on every pass would hang this lane for the
		// full coordinator timeout on every dead-coordinator tick. Landed
		// copies still drop early via the isConfirmedDelivered store check above
		// (watch ingest), so this fetch only resolves true unknowns.
		if (entry.state === 'ambiguous') {
			if (!confirmed) {
				confirmed = true;
				// Offline the fetch cannot leave the machine — same unproven
				// semantics as a dead coordinator; wait for an online drain trigger.
				confirmSucceeded =
					browser && !navigator.onLine ? false : await confirmChatGroupDelivery(groupId);
			}
			if (!confirmSucceeded) break;
			// The fetch may have just ingested the landed copy — re-check.
			if (isConfirmedDelivered(entry)) {
				await dropEntry(entry);
				continue;
			}
		}
		const outcome = await attemptEntry(entry);
		if (outcome === 'sent') {
			await dropEntry(entry);
			continue;
		}
		// Account switched — this lane stops; the other lanes abort at their
		// next attempt too (assertCoordinatorOperationActive).
		if (outcome === 'abort') return;
		break; // transient/definitive — head blocked, rest waits (MLS order)
	}
}

/** Run one group's lane: cross-tab serialized per group (MLS seals must never
 *  race another tab for the same group), fresh entry list under the lock (a
 *  sibling tab's lane may have drained the dispatch snapshot while we queued),
 *  never rejects (detached callers must not see unhandled rejections). */
async function runLane(ownerPubkey: string, groupId: string): Promise<void> {
	const run = async () => {
		const storage = await getChatStorage();
		const entries = (await storage.listOutboxEntries(ownerPubkey)).filter(
			(entry) => entry.groupId === groupId
		);
		await drainGroupLane(groupId, entries);
	};
	try {
		await (browser && navigator.locks
			? navigator.locks.request(`${DRAIN_LOCK}:${groupId}`, run)
			: run());
	} catch (error) {
		// Lanes are detached; an unexpected error must not become an unhandled
		// rejection or poison the lane registry — the next trigger retries.
		console.warn('[outbox] lane failed', groupId, error);
	}
}

async function drainPass(ownerPubkey: string): Promise<number> {
	// The resume gate must be awaited OUTSIDE the per-group operation lock
	// (sendChatGroupMessage takes it) — same deadlock rule as the UI action.
	const resume = getChatGroupResumePromise();
	if (resume) await resume.catch(() => undefined);

	const storage = await getChatStorage();
	const entries = await storage.listOutboxEntries(ownerPubkey);

	// Lanes are dispatched DETACHED — this pass must not wait on any lane.
	// That was the last scheduling coupling: a dead coordinator's 20s
	// confirm-fail/attempt hang used to hold the whole drain chain, so sends to
	// healthy groups sat 'queued' behind it. A finished lane re-arms the drain
	// to pick up entries that arrived while it ran (FIFO preserved: one lane
	// per group, ever). Lanes re-list their own entries under their lock.
	for (const groupId of new Set(entries.map((entry) => entry.groupId))) {
		if (laneInFlight.has(groupId)) {
			laneDeferred.add(groupId);
			continue;
		}
		const lane = runLane(ownerPubkey, groupId);
		laneInFlight.set(groupId, lane);
		void lane.finally(() => {
			laneInFlight.delete(groupId);
			if (laneDeferred.delete(groupId)) return requestDrain();
		});
	}

	// Failed entries hold no remaining work (user-driven retry only) — counting
	// them would keep the 30s retry timer alive forever. Entries a lane is
	// about to drop count as remaining here — the timer just stays armed one
	// extra cycle and self-corrects on the next pass.
	return entries.filter((entry) => entry.state !== 'failed').length;
}

async function runDrain(): Promise<void> {
	try {
		const ownerPubkey = activePubkey();
		if (!ownerPubkey) {
			// Logged out: nothing to drain — also drop the retry interval so it
			// doesn't tick forever against a no-op drain.
			if (retryTimer !== undefined) {
				clearInterval(retryTimer);
				retryTimer = undefined;
			}
			return;
		}
		await ensureGroupsLoaded();
		// Scheduler only — lanes hold their own per-group locks and run detached.
		const remaining = await drainPass(ownerPubkey);
		if (retryTimer === undefined && remaining > 0) {
			// ponytail: blunt 30s poll while the queue is non-empty; move onto the
			// watch driver's tick if coordinator-outage retries ever need finesse.
			retryTimer = setInterval(() => void requestDrain(), RETRY_INTERVAL_MS);
		} else if (retryTimer !== undefined && remaining === 0) {
			clearInterval(retryTimer);
			retryTimer = undefined;
		}
	} catch (error) {
		// Triggers are fire-and-forget; an unexpected drain error must not become
		// an unhandled rejection — the next trigger retries anyway.
		console.warn('[outbox] drain failed', error);
	}
}

let currentDrain: Promise<void> = Promise.resolve();

/** Coalescing entry point — safe to call from every trigger. Returns a promise
 *  that settles once the scheduler chain (including any re-run requested while
 *  it was in flight) and its dispatched lanes have completed — observational
 *  only; SCHEDULING never waits on that (draining is free while lanes run), so
 *  a new enqueue starts its own lane immediately even while another group's
 *  lane hangs on a dead coordinator. */
export function requestDrain(): Promise<void> {
	if (draining) {
		drainAgain = true;
		return currentDrain;
	}
	draining = true;
	currentDrain = (async () => {
		try {
			while (true) {
				drainAgain = false;
				await runDrain();
				if (!drainAgain) break;
			}
		} finally {
			draining = false;
		}
		await Promise.allSettled([...laneInFlight.values()]);
	})();
	return currentDrain;
}

/** Rebuild the pending-message projection from durable storage. Called on
 *  load, account change, and regaining focus (another tab may have drained). */
export async function hydrateOutbox(): Promise<void> {
	if (draining) return; // the drain keeps the projection in sync
	// A queued bubble draws its pictures from the local collection, so the
	// projection must not render before that collection is ready to answer.
	await ensureEmojiCollectionLoaded();
	const ownerPubkey = activePubkey();
	const storage = await getChatStorage();
	if (!ownerPubkey) {
		replaceAllPending({});
		replaceAllPendingEdits({});
		entriesBySeq.clear();
		return;
	}
	const entries = await storage.listOutboxEntries(ownerPubkey);
	if (activePubkey() !== ownerPubkey) return; // account switched mid-read
	lastSeq = entries.reduce((max, entry) => Math.max(max, entry.seq), 0);
	entriesBySeq.clear();
	for (const entry of entries) entriesBySeq.set(entry.seq, entry);
	const record: Record<string, UiChatMessage[]> = {};
	const editRecord: Record<string, PendingEdit[]> = {};
	for (const entry of entries) {
		if (isEditEntry(entry)) {
			(editRecord[entry.groupId] ??= []).push(outboxEntryToPendingEdit(entry));
			continue;
		}
		(record[entry.groupId] ??= []).push(outboxEntryToChatMessage(entry));
	}
	replaceAllPending(record);
	replaceAllPendingEdits(editRecord);
}

if (browser) {
	manager.active$.subscribe(() => {
		void hydrateOutbox();
		requestDrain();
	});
	window.addEventListener('online', () => {
		void hydrateOutbox();
		requestDrain();
	});
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'visible') {
			void hydrateOutbox();
			requestDrain();
		}
	});
	window.addEventListener('focus', () => {
		void hydrateOutbox();
		requestDrain();
	});
}
