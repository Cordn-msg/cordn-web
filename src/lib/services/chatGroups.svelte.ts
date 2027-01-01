import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import {
	bytesToBase64,
	base64ToBytes,
	clientStateDecoder,
	clientStateEncoder,
	encode,
	type ClientState,
	type KeyPackage
} from 'ts-mls';
import { markCoordinatorUsed } from '$lib/services/chatCoordinators.svelte';
import {
	clearChatGroupPersistFailures,
	noteChatGroupPersistFailure,
	noteChatGroupPersistSuccess
} from '$lib/services/chatStorageStatus.svelte';
import {
	onGroupStateAdvance,
	isMultiDeviceActive,
	reconcileMultiDeviceGroupDocument,
	reconcileMultiDeviceNow,
	reconcileTipForOutbound
} from '$lib/services/multiDevice.svelte';
import {
	DEFAULT_COORDINATOR_PAGE_LIMIT,
	fetchGroupMessagesPages
} from '$lib/services/coordinatorPagination';
import { createChatKeyPackage, pruneZombieKeyPackages } from '$lib/services/chatKeyPackages.svelte';
import {
	addMembersToGroup,
	createSelfUpdateCommit,
	encodeWelcomeBase64,
	findMemberLeafIndexByStablePubkey,
	getCordnGroupMetadataExtension,
	parseConsumedPublishedKeyPackage,
	removeMemberFromGroup,
	replaceMembersInGroup,
	updateGroupMetadataExtension,
	SelfRemovalNotSupportedError,
	type CordnGroupMetadata,
	type LeafNodeProofPatch
} from '$lib/services/chatMlsUtils';
import {
	cachedOwnLeafProofPatch,
	ownUnprovedLeaf,
	proofLeafNodePatch,
	verifyAccountIdentityProofBytes
} from '$lib/services/chatAccountIdentityProof';
import {
	assertCanAdministerGroup,
	deriveGroupStateFacts,
	type GroupStateFacts
} from '$lib/services/chatAdminPolicy';
import { greetNewMembers } from '$lib/services/chatGreet.svelte';
import {
	buildInboundSystemMessage,
	createApplicationMessageBase64,
	createSystemMessagesFromStateChange,
	createUnsignedCordnMessageEvent,
	encodeAuthenticatedSender,
	ingestChatGroupMessages,
	isUnrecoveredDropIssue,
	markDropIssuesRecovered,
	nextUnopenedCursor,
	noteFormerPayloadKey,
	staleGenerationLeafIndex,
	probeSealedMessage,
	unrecoveredDropHorizon,
	type StoredChatMessage,
	type StoredChatSyncIssue
} from '$lib/services/chatGroupMessages.svelte';
import { noteStateFingerprint, stateFingerprint } from '$lib/services/multiDevice';
import {
	chatGroupUnopenedCursor,
	classifyChatGroupAttention,
	classifyChatGroupUnopened,
	deriveLineCursor,
	type ChatGroupAttentionKind,
	type ChatGroupUnopenedVerdict
} from '$lib/services/chatGroupRecovery';
import { encryptGroupPayloadBase64 } from '$lib/services/chatGroupPayloadCrypto';
import { deriveMediaKey, hasEncryptedMediaTag } from '$lib/services/chatMediaCrypto';
import { dropStaleEmojiMediaTags, EMOJI_MEDIA_TAG } from '$lib/chat/emoji';
import {
	resolveOutboundMessage,
	type ChatMessageReplyTarget,
	type MessageTarget,
	type PinOp
} from '$lib/chat/references';
import type { PollDraft } from '$lib/chat/polls';
import { isCalendarSendKind } from '$lib/chat/calendar';
import { ChatKinds } from '$lib/chat/kinds';
import { stampClientTag } from '$lib/chat/clientTag';
import { currentClientTag } from '$lib/services/chatComposerSettings.svelte';
import {
	createGroupPendingEpochStore,
	dropPendingAddMemberForTarget,
	enqueuePendingEpochOperation,
	findOperation,
	markOperationLost,
	outstandingOperations,
	rejectPendingEpochOperations,
	stampOperationPosted,
	type PendingEpochOperation
} from '$lib/services/chatGroupProtocol';
import { CoordinatorRejectedError } from '$lib/services/coordinatorClient';
import {
	buildPersistedChatGroup,
	createWorkingChatGroupSession,
	syncChatGroupMessages
} from '$lib/services/chatGroupSessions.svelte';
import {
	acceptWelcomeToGroup,
	buildStoredChatGroup,
	createInitialGroupState,
	createMemberArtifacts,
	getProtocolGroupId,
	type GroupMetadataInput
} from '$lib/services/chatGroupLifecycle.svelte';
import {
	getWelcomeNotification,
	markWelcomeAccepted
} from '$lib/services/chatWelcomeNotifications.svelte';
import { removeSentJoinRequest } from '$lib/services/chatJoinRequests.svelte';
import { errorMessage, normalizePubKey, safeNormalizePubKey } from '$lib/utils';
import { manager } from '$lib/services/accountManager.svelte';
import {
	assertCoordinatorOperationActive,
	getCoordinatorClient,
	requireActiveAccount,
	withCoordinatorClient,
	withCoordinatorClientRetry
} from '$lib/services/chatRuntime';
import {
	dedupeSyncIssues,
	getChatStorage,
	type ChatStorage,
	type StoredChatGroupData
} from '$lib/storage/chatStorage';
import { queryClient } from '$lib/query-client';
import { chatQueryKeys } from '$lib/queries/chatQueryKeys';
import { isGroupActivelyWatched, isGroupFeedLive } from '$lib/services/chatGroupWatchStatus.svelte';
import {
	createOutboundTentativeSnapshot,
	getNewestHealthySnapshot,
	promoteTentativeSnapshot,
	replaceTentativeSnapshot,
	type ChatGroupStateSnapshot
} from '$lib/services/chatGroupSnapshots';
import { advanceNativeCursor, groupFetchWatermark } from '$lib/services/nativeBridge';
import {
	buildMessageLedgerRows,
	refreshMessageLedgersForGroups
} from '$lib/services/chatUnreadLedger.svelte';
import { traceChat } from '$lib/services/chatTrace';
import {
	capWindowRows,
	HISTORY_PAGE_ROWS,
	IDLE_WINDOW_ROWS,
	MAX_WINDOW_ROWS,
	mergeWindowMessages,
	TAIL_WINDOW_ROWS,
	windowHasNewRows
} from '$lib/services/chatGroupWindows';

const groupIdDecoder = new TextDecoder();

export interface StoredChatGroup {
	id: string;
	ownerPubkey?: string;
	coordinatorKey: string;
	createdAt: number;
	stateBase64: string;
	/** Tiny derived facts matching stateBase64; refreshed with stateBase64. */
	stateFacts?: GroupStateFacts;
	lastCursor: number;
	fetchCursor: number;
	messages: StoredChatMessage[];
	syncIssues: StoredChatSyncIssue[];
	snapshots: ChatGroupStateSnapshot[];
	status?: 'active' | 'removed' | 'poisoned';
	removedAtCursor?: number;
	poisonedAtCursor?: number;
	metadata?: GroupMetadataInput;
	joinedWithKeyPackageRef?: string;
	joinEpoch: bigint;
	/** The adopted group-document identity (spec §10). */
	appliedDocument?: { address: string; cursor: number; fingerprint?: string };
	/** Epoch fingerprints of held states, keyed by epoch (spec §8 descent check). */
	epochFingerprints?: Record<string, string>;
	/** Shared-leaf race side (spec §10 step 1); cleared on document adoption. */
	branch?: { kind: 'live' | 'dead'; sinceEpoch: string };
	/** Last skipped sibling Commit (spec §10 step 1 evidence). */
	skippedSiblingCommit?: { epoch: string; cursor: number };
	/** Missed-update evidence (staircase StaleEpochTest): an unopenable sealed
	 *  payload. Refuses commits while set, sends once the run reaches 2; cleared
	 *  by any message that decrypts at the current epoch. */
	staleMark?: { cursor: number; unopenableCount: number };
	/** Newest cursor at which another member's message decrypted at the current
	 *  epoch — positive evidence this device is on a line someone else is on. */
	lineCursor?: number;
	/** Earliest cursor whose sealed payload never opened here (durable beyond
	 *  the 50-issue cap). */
	firstUnopenedCursor?: number;
	/** Healed floor: unopenable evidence at or below it was resolved by the
	 *  reader, so a re-offered old cursor must not re-raise it. */
	healedCursor?: number;
	/** Retained per-epoch payload keys (epoch → base64 key): a lagging sender
	 *  seals under an epoch we already left (report-05 disappearing messages). */
	formerPayloadKeys?: Record<string, string>;
	/** The epoch's commit point (spec §8.5 gen-0, §10.3 rank). */
	commitPoint?: { epoch: string; cursor: number; clientState: string; published?: boolean };
	/** Recorded fork winner for the fork epoch (spec §10). */
	forkDecision?: {
		epoch: string;
		fingerprint: string;
		by: 'coordinator-order' | 'third-party' | 'rank';
	};
}

const groupOperationChains = new SvelteMap<string, Promise<unknown>>();
const pendingEpochOperations = createGroupPendingEpochStore();

/** Seal an outbound MLS message under the current epoch's exporter secret
 *  (spec/03 §4-§5). Sealing is always on: the posted `msg_64` is the sealed
 *  wrapper and `gid` lets the coordinator route an opaque payload without
 *  MLS-decoding it. Inbound traffic is always decrypted (encrypted-only
 *  delivery — see ingestChatGroupMessages). */
async function sealForPosting(params: {
	state: ClientState;
	opaqueMessageBase64: string;
}): Promise<{ msg_64: string; gid: string }> {
	const { encryptedBase64 } = await encryptGroupPayloadBase64(params);
	return {
		msg_64: encryptedBase64,
		gid: getProtocolGroupId(params.state)
	};
}
let groupsReady: Promise<void> | null = null;
let persistGroupsPromise: Promise<void> = Promise.resolve();
let groupsLoaded = false;

/**
 * Per-group memo of the stored MLS state and everything read paths derive
 * from it: the decoded ClientState itself (fat tier) plus the member roster,
 * removed flag and protocol gid (tiny facts tier).
 *
 * `clientStateDecoder` is expensive and was re-run on every read/render that
 * needed members, admin checks, or removed status. The first memo keyed by
 * the group object missed on every ingest batch — the group record is
 * copy-on-write (a new object per window update); the next keyed by the
 * base64 bytes with a 32-slot FIFO, which thrashed across 80+ groups (every
 * sidebar row re-decoded every state — 219MB of base64 per chat switch).
 * Keying by group id keeps at most one epoch per group; a byte change
 * replaces the entry in place, so the facts can never drift from the state
 * they describe (the bytes determine the ClientState, as before).
 * `fromStoredGroupData` seeds the facts from its load-time decode.
 */
type GroupStateEntry = {
	stateBase64: string;
	/** Fat tier, trimmed to DECODED_STATE_CACHE_MAX; only crypto paths need it. */
	state?: ClientState;
	/** Tiny facts tier; survives trimming. */
	facts?: GroupStateFacts;
};
const DECODED_STATE_CACHE_MAX = 32;
const groupStateEntries = new Map<string, GroupStateEntry>();

function groupStateEntry(groupId: string, stateBase64: string): GroupStateEntry {
	let entry = groupStateEntries.get(groupId);
	if (entry?.stateBase64 !== stateBase64) {
		entry = { stateBase64 };
		groupStateEntries.set(groupId, entry);
	}
	return entry;
}

function groupFacts(group: StoredChatGroup): GroupStateFacts {
	const entry = groupStateEntry(group.id, group.stateBase64);
	if (!entry.facts) {
		entry.facts = group.stateFacts ?? deriveGroupStateFacts(decodeStoredGroupState(group));
	}
	return entry.facts;
}

/** base64 -> Uint8Array LRU: putGroup re-encodes unchanged state bytes on every
 *  persist otherwise. Storage backends clone bytes on write, so cached buffers
 *  are never handed to a writer by reference. */
const stateBytesCache = new Map<string, Uint8Array>();
const STATE_BYTES_CACHE_MAX = 128;

function stateBytesFromBase64(base64: string): Uint8Array {
	const cached = stateBytesCache.get(base64);
	if (cached) {
		stateBytesCache.delete(base64);
		stateBytesCache.set(base64, cached);
		return cached;
	}
	const bytes = base64ToBytes(base64);
	if (stateBytesCache.size >= STATE_BYTES_CACHE_MAX) {
		const oldest = stateBytesCache.keys().next().value;
		if (oldest !== undefined) stateBytesCache.delete(oldest);
	}
	stateBytesCache.set(base64, bytes);
	return bytes;
}

export const chatGroupsStore = $state<{ groups: StoredChatGroup[] }>({
	groups: []
});

/** Svelte 5's `$state` deep proxy only wraps plain objects and arrays (see
 *  svelte/internal/client/proxy.js — any other prototype is returned
 *  untouched). Message history lives in this Array subclass so the thousands
 *  of stored message objects never become proxies: no per-property reactive
 *  sources, no proxy-trap constant factor on every scan — while still reading
 *  as a normal array everywhere (type stays StoredChatMessage[]).
 *  Invariant: store arrays are copy-on-write — every mutation path produces a
 *  new array (ingestion works on createWorkingChatGroupSession copies); never
 *  mutate a store array or message in place or its readers go stale. */
export class StoredChatMessageList extends Array<StoredChatMessage> {}

/** Wrap a group's history for the reactive store — see StoredChatMessageList.
 *  Also the ingest-side window cap ('low'): working sessions append freely,
 *  the store never grows past MAX_WINDOW_ROWS. */
function asStoredGroup(group: StoredChatGroup): StoredChatGroup {
	if (group.messages instanceof StoredChatMessageList && group.messages.length <= MAX_WINDOW_ROWS) {
		return group;
	}
	return { ...group, messages: toWindowList(capWindowRows([...group.messages], 'low')) };
}

// --- Message windows (docs/long-history.md decision 1) ----------------------
// The reactive store holds a bounded window per group: a tail that ingest
// extends, prepend pages for scroll-up history, and around-pages for jumps.
// Durable storage keeps everything — windows are a read-side concern only,
// and unread counts stay exact via the ledger (chatUnreadLedger). The merge/
// cap math lives in chatGroupWindows.

function toWindowList(messages: StoredChatMessage[]): StoredChatMessageList {
	const list = new StoredChatMessageList();
	for (const message of messages) list.push(message);
	return list;
}

/** Window-only store update: history pages change nothing durable. Merges with
 *  the CURRENT store rows in one synchronous step — a page fetch must never
 *  write back the window captured before its await, or rows that arrived during
 *  the fetch get erased (and the persisted-cursor dedupe then hides them until
 *  reload). */
function updateGroupMessagesWindow(groupId: string, incoming: StoredChatMessage[]) {
	const current = chatGroupsStore.groups.find((group) => group.id === groupId);
	if (!current) return;
	// An idempotent page must not rewrite the group object: every reader of it
	// (ChatShell's ensure effect included) would run again on identical data,
	// and that read→write→read cycle is what spun an open group at ~90% CPU.
	if (!windowHasNewRows(current.messages, incoming)) {
		traceChat('window update: page added nothing', { groupId, incoming: incoming.length });
		return;
	}
	const window = toWindowList(
		capWindowRows(mergeWindowMessages(current.messages, incoming), 'high')
	);
	chatGroupsStore.groups = chatGroupsStore.groups.map((group) =>
		group.id === groupId ? { ...group, messages: window } : group
	);
}

function isLegacyEmojiMediaRow(message: StoredChatMessage): boolean {
	return !message.mediaKeyBase64 && message.tags.some((tag) => tag[0] === EMOJI_MEDIA_TAG);
}

/** Rows stored before `emoji-media` existed carry no media key. The current
 *  epoch's exporter secret is the only one still held, so hand it to those rows
 *  as a candidate: the normal authenticated decrypt accepts it, or the emoji
 *  stays the shortcode. Applied to loaded pages only — never a history scan. */
export async function withLegacyEmojiMediaKey(
	group: StoredChatGroup,
	messages: StoredChatMessage[]
): Promise<StoredChatMessage[]> {
	if (!messages.some(isLegacyEmojiMediaRow)) return messages;
	let key: string;
	try {
		key = bytesToBase64(await deriveMediaKey(decodeStoredGroupState(group)));
	} catch {
		return messages; // undecodable state: nothing to derive from
	}
	return messages.map((message) =>
		isLegacyEmojiMediaRow(message) ? { ...message, mediaKeyBase64: key } : message
	);
}

/** Window signature already confirmed against storage, per group: an effect or
 *  retry re-asking for the same window must not re-read the database. */
const ensuredWindowSignatures = new Map<string, string>();

function windowSignature(group: StoredChatGroup): string {
	const first = group.messages[0];
	const last = group.messages[group.messages.length - 1];
	return `${group.messages.length}:${first ? first.cursor : 0}:${last ? last.cursor : 0}`;
}

/** Grow the open-group tail window. Idempotent: a group whose window already
 *  matched storage once returns without a read until its window changes, so a
 *  short history settles instead of re-reading on every caller pass. */
export async function ensureChatGroupWindow(groupId: string): Promise<void> {
	const group = getChatGroup(groupId);
	if (!group || group.messages.length >= TAIL_WINDOW_ROWS) return;
	if (ensuredWindowSignatures.get(groupId) === windowSignature(group)) {
		traceChat('ensureChatGroupWindow: settled, no read', { groupId });
		return;
	}
	traceChat('ensureChatGroupWindow: reading', { groupId, rows: group.messages.length });
	const storage = await getChatStorage();
	const page = await storage.getGroupMessagesPage(groupId, { limit: TAIL_WINDOW_ROWS });
	if (page.length > 0) {
		updateGroupMessagesWindow(groupId, await withLegacyEmojiMediaKey(group, page));
	}
	// Record the window the read was settled against, so only a real change
	// (new rows, eviction) buys another read.
	const settled = getChatGroup(groupId);
	if (settled) ensuredWindowSignatures.set(groupId, windowSignature(settled));
}

/** Load the next history page below the window (scroll-up). Returns the rows
 *  fetched — 0 means the window reached the start of this group's history. */
export async function loadOlderChatGroupMessages(
	groupId: string,
	limit: number = HISTORY_PAGE_ROWS
): Promise<number> {
	const group = getChatGroup(groupId);
	if (!group || group.messages.length === 0) return 0;
	const storage = await getChatStorage();
	const page = await storage.getGroupMessagesPage(groupId, {
		before: group.messages[0].cursor,
		limit
	});
	if (page.length === 0) return 0;
	updateGroupMessagesWindow(groupId, await withLegacyEmojiMediaKey(group, page));
	return page.length;
}

/** Jump support (docs/long-history.md decision 5): load a page centered on
 *  `cursor`. The page merges into the window; the MAX_WINDOW_ROWS cap bounds
 *  memory, and unread counts are hole-safe because the ledger covers what the
 *  window does not hold. */
export async function loadChatGroupMessagesAround(
	groupId: string,
	cursor: number,
	radius: number = Math.floor(HISTORY_PAGE_ROWS / 2)
): Promise<void> {
	const group = getChatGroup(groupId);
	if (!group) return;
	const storage = await getChatStorage();
	const [atOrBelow, above] = await Promise.all([
		storage.getGroupMessagesPage(groupId, { before: cursor + 1, limit: radius + 1 }),
		storage.getGroupMessagesPage(groupId, { after: cursor, limit: radius })
	]);
	updateGroupMessagesWindow(
		groupId,
		await withLegacyEmojiMediaKey(group, [...atOrBelow, ...above])
	);
}

/** Per group: event ids already point-looked up in storage (`asked`, found or
 *  not) and the out-of-window rows found (`found`). Kept OUTSIDE group.messages
 *  so resolving a below-window quote never churns the scroll window, the
 *  summary cache, or virtualizer measurements. */
interface DurableIdMemo {
	asked: Set<string>;
	found: Map<string, StoredChatMessage>;
	list?: StoredChatMessage[];
}
const durableIdLookups = new Map<string, DurableIdMemo>();
const durableIdLookupsInFlight = new Map<string, Promise<void>>();
let durableIdLookupEpoch = $state(0);

/** Look up messages by event id through the durable `groupIdId` index and keep
 *  found rows in a side map (`getChatGroupDurableMessage(s)`). Callers pass only
 *  the ids the window lacks; each id is queried at most once per session
 *  unless storage threw. */
export async function loadChatGroupMessagesById(
	groupId: string,
	ids: readonly string[]
): Promise<void> {
	if (ids.length === 0) return;
	// One batch at a time per group: a second caller waits instead of repeating it.
	const previous = durableIdLookupsInFlight.get(groupId) ?? Promise.resolve();
	const run = previous.then(() => lookupChatGroupMessagesById(groupId, ids));
	durableIdLookupsInFlight.set(
		groupId,
		run.catch(() => {})
	);
	await run;
}

async function lookupChatGroupMessagesById(groupId: string, ids: readonly string[]): Promise<void> {
	const group = getChatGroup(groupId);
	if (!group) return;
	const memo: DurableIdMemo = durableIdLookups.get(groupId) ?? {
		asked: new Set(),
		found: new Map()
	};
	durableIdLookups.set(groupId, memo);

	const wanted = [...new Set(ids.filter((id) => !memo.asked.has(id)))];
	if (wanted.length === 0) return;
	for (const id of wanted) memo.asked.add(id);
	try {
		const storage = await getChatStorage();
		const rows = await withLegacyEmojiMediaKey(
			group,
			await storage.getGroupMessagesByIds(groupId, wanted)
		);
		if (rows.length === 0) return;
		for (const message of rows) memo.found.set(message.id, message);
		memo.list = undefined;
		durableIdLookupEpoch += 1;
	} catch (error) {
		// A failed read may be retried later; a confirmed absence is remembered.
		for (const id of wanted) memo.asked.delete(id);
		throw error;
	}
}

/** Reactive single-row read of the below-window lookup side map (reads the
 *  lookup epoch so $derived callers update when a batch lands). */
export function getChatGroupDurableMessage(
	groupId: string,
	id: string
): StoredChatMessage | undefined {
	void durableIdLookupEpoch;
	if (!getChatGroup(groupId)) return undefined;
	return durableIdLookups.get(groupId)?.found.get(id);
}

/** Reactive list of all below-window rows currently cached for this group. */
export function getChatGroupDurableMessages(groupId: string): StoredChatMessage[] {
	void durableIdLookupEpoch;
	if (!getChatGroup(groupId)) return [];
	const memo = durableIdLookups.get(groupId);
	if (!memo || memo.found.size === 0) return [];
	memo.list ??= [...memo.found.values()];
	return memo.list;
}

function toStoredGroupData(
	group: StoredChatGroup,
	opts?: { rebaseStateCursor?: boolean }
): StoredChatGroupData {
	// $state.snapshot at the storage boundary: the reactive store hands over
	// proxies nested in these fields (branch, skippedSiblingCommit, ...), and a
	// proxy reaching IDB's structured clone aborts the whole putGroup
	// transaction (DataCloneError) — record, MLS state and snapshots together.
	// See ownCommitRegression.test.ts ("bug 3").
	const stateEntry = groupStateEntries.get(group.id);
	const stateFacts =
		group.stateFacts ??
		(stateEntry?.stateBase64 === group.stateBase64 ? stateEntry.facts : undefined);
	return $state.snapshot({
		id: group.id,
		ownerPubkey: group.ownerPubkey,
		coordinatorKey: group.coordinatorKey,
		createdAt: group.createdAt,
		lastCursor: group.lastCursor,
		fetchCursor: group.fetchCursor,
		status: group.status,
		removedAtCursor: group.removedAtCursor,
		poisonedAtCursor: group.poisonedAtCursor,
		joinedWithKeyPackageRef: group.joinedWithKeyPackageRef,
		joinEpoch: group.joinEpoch > 0n ? group.joinEpoch.toString() : undefined,
		appliedDocument: group.appliedDocument,
		epochFingerprints: group.epochFingerprints,
		branch: group.branch,
		skippedSiblingCommit: group.skippedSiblingCommit,
		staleMark: group.staleMark,
		lineCursor: group.lineCursor,
		firstUnopenedCursor: group.firstUnopenedCursor,
		healedCursor: group.healedCursor,
		formerPayloadKeys: group.formerPayloadKeys,
		commitPoint: group.commitPoint,
		forkDecision: group.forkDecision,
		metadata: group.metadata,
		stateFacts,
		stateBytes: stateBytesFromBase64(group.stateBase64),
		rebaseStateCursor: opts?.rebaseStateCursor === true ? true : undefined,
		// Passed through un-cloned: both storage backends clone what they
		// actually persist (IDB per written message, memory backend on write),
		// so a per-message shallow map here was redundant O(n) work per persist.
		// Store arrays are copy-on-write (every mutation path produces a new
		// array), so the reference stays stable while the write is queued.
		messages: group.messages,
		syncIssues: group.syncIssues,
		// Unread-ledger facts for the messages above, derived here where the
		// owner account is known (docs/long-history.md decision 4).
		messageLedger: buildMessageLedgerRows(group.id, group.messages, manager.getActive()?.pubkey),
		snapshots: group.snapshots.map((snapshot) => ({
			groupId: snapshot.groupId,
			status: snapshot.status,
			epoch: snapshot.epoch,
			cursor: snapshot.cursor,
			createdAt: snapshot.createdAt,
			stateBytes: stateBytesFromBase64(snapshot.stateBase64),
			triggerCursor: snapshot.triggerCursor,
			triggerMessageId: snapshot.triggerMessageId
		})),
		// Persist not-yet-finalized outbound epoch ops (see StoredChatGroupRecord).
		// Cloned so the stored copy is detached from the in-memory Map entry.
		pendingEpochOperations: (pendingEpochOperations.get(group.id) ?? []).map((op) => ({
			...op
		}))
	});
}

function fromStoredGroupData(group: StoredChatGroupData): StoredChatGroup {
	const stateBase64 = bytesToBase64(group.stateBytes);
	// Fast path: stateFacts and metadata on GROUP_STORE were written in the same
	// putGroup transaction as stateBytes, so they describe this exact state and
	// need no clientStateDecoder run.
	const canUseStoredFacts = group.stateFacts !== undefined;
	const decoded = canUseStoredFacts ? undefined : clientStateDecoder(group.stateBytes, 0);
	let metadata = group.metadata;
	let stateFacts = group.stateFacts;
	if (decoded) {
		try {
			metadata = toPersistedGroupMetadata(getCordnGroupMetadataExtension(decoded[0]));
		} catch {
			// A malformed metadata extension must not abort loading the group.
		}
		stateFacts = deriveGroupStateFacts(decoded[0]);
	}
	// Seed the read-side facts cache (see groupStateEntries) so the first paint
	// never decodes for rosters or the removed flag. The fat decoded state is
	// deliberately NOT retained — boot must not pin all groups' states.
	if (stateFacts) {
		groupStateEntry(group.id, stateBase64).facts = stateFacts;
	}
	// Records from before `lineCursor` existed: derive it from the loaded window
	// so the first verdict needs no new traffic. Only messages after the current
	// epoch began count.
	const derivedLineCursor = (() => {
		const epoch = decoded ? decoded[0].groupContext.epoch.toString() : stateFacts?.epoch;
		if (group.lineCursor !== undefined || !epoch) return group.lineCursor;
		const epochStarts = (group.snapshots ?? [])
			.filter((snapshot) => snapshot.epoch === epoch)
			.map((snapshot) => snapshot.cursor);
		const epochStartCursor =
			epochStarts.length > 0
				? Math.min(...epochStarts)
				: group.joinEpoch !== undefined && BigInt(group.joinEpoch).toString() === epoch
					? 0
					: undefined;
		return deriveLineCursor({
			epochStartCursor,
			ownerPubkey: group.ownerPubkey ?? manager.getActive()?.pubkey,
			messages: group.messages
		});
	})();
	return {
		id: group.id,
		ownerPubkey: group.ownerPubkey,
		coordinatorKey: group.coordinatorKey,
		createdAt: group.createdAt,
		stateBase64,
		stateFacts,
		lastCursor: group.lastCursor ?? 0,
		fetchCursor: group.fetchCursor ?? 0,
		// Shallow spread only: both storage backends return freshly-cloned
		// messages from getGroup(), so the per-tag clone here was redundant.
		messages: group.messages.map((message) => ({ ...message })),
		syncIssues: group.syncIssues.map((issue) => ({ ...issue })),
		snapshots:
			group.snapshots?.map((snapshot) => ({
				...snapshot,
				stateBase64: bytesToBase64(snapshot.stateBytes)
			})) ?? [],
		status: group.status ?? 'active',
		removedAtCursor: group.removedAtCursor,
		poisonedAtCursor: group.poisonedAtCursor,
		metadata,
		joinedWithKeyPackageRef: group.joinedWithKeyPackageRef,
		joinEpoch: group.joinEpoch !== undefined ? BigInt(group.joinEpoch) : 0n,
		appliedDocument: group.appliedDocument,
		epochFingerprints: group.epochFingerprints,
		branch: group.branch,
		skippedSiblingCommit: group.skippedSiblingCommit,
		staleMark: group.staleMark,
		lineCursor: derivedLineCursor,
		firstUnopenedCursor: group.firstUnopenedCursor,
		healedCursor: group.healedCursor,
		formerPayloadKeys: group.formerPayloadKeys,
		commitPoint: group.commitPoint,
		forkDecision: group.forkDecision
	};
}

async function loadAndNormalizeChatGroup(
	storage: ChatStorage,
	groupId: string
): Promise<{ group: StoredChatGroup; changed: boolean }> {
	const data = await storage.getGroup(groupId, { messageLimit: IDLE_WINDOW_ROWS });
	if (!data) {
		throw new Error(`Stored group ${groupId} not found`);
	}

	const group = fromStoredGroupData(data);
	group.messages = await withLegacyEmojiMediaKey(group, group.messages);
	// Persist once when the record predates stored stateFacts so the next boot
	// takes the decode-free path.
	let changed = group.stateFacts !== undefined && !data.stateFacts;

	if (group.snapshots.length === 0 && !isChatGroupPoisoned(group)) {
		try {
			const state = decodeStoredGroupState(group);
			group.snapshots = [
				{
					groupId: group.id,
					status: 'healthy',
					epoch: state.groupContext.epoch.toString(),
					cursor: group.fetchCursor,
					createdAt: Date.now(),
					stateBase64: group.stateBase64
				}
			];
			changed = true;
		} catch {
			// State is undecodable; leave snapshots empty.
		}
	}

	return { group, changed };
}

async function loadGroups(ownerPubkey?: string) {
	const startedAt = performance.now();
	await persistGroupsPromise;
	// Failed writes belonged to the previous owner/session; a reload is a fresh baseline.
	failedGroupPersists.clear();
	clearChatGroupPersistFailures();
	// Re-baseline the in-memory pending store for this owner: every group record
	// carries its own not-yet-finalized ops, so a reload no longer strands a
	// pending Welcome (the next watch sync finalizes + delivers it).
	pendingEpochOperations.clear();
	groupStateEntries.clear();
	stateBytesCache.clear();
	// Group ids can be shared across accounts; a stale signature would let
	// ensureChatGroupWindow skip a read this owner still needs.
	ensuredWindowSignatures.clear();
	// Same reason for the by-id side map: rows found for another owner must never
	// render as this owner's quotes or permalinks.
	durableIdLookups.clear();
	durableIdLookupsInFlight.clear();
	durableIdLookupEpoch += 1;
	const storage = await getChatStorage();
	const normalizedOwner = ownerPubkey ? normalizePubKey(ownerPubkey) : undefined;

	if (!normalizedOwner) {
		chatGroupsStore.groups = [];
		groupsLoaded = false;
		return;
	}

	const records = await storage.listGroups(normalizedOwner);
	for (const record of records) {
		if (record.pendingEpochOperations?.length) {
			pendingEpochOperations.set(
				record.id,
				record.pendingEpochOperations.map((op) => {
					// Boundary migration: records written before the status field carry
					// `lost` directly. The settlement would re-derive it anyway (and
					// duplicate the commit-lost row on the way), so migrate here.
					const legacyLost = (op as { lost?: boolean }).lost === true;
					return { ...op, status: op.status ?? (legacyLost ? 'lost' : 'pending') };
				})
			);
		}
	}
	const settled = await Promise.all(
		records.map((record) =>
			loadAndNormalizeChatGroup(storage, record.id).then(
				(entry) => ({ ok: true as const, entry }),
				(error: unknown) => {
					// One corrupt or unreadable record must never reject loading every
					// other group on the account. Leave its durable row untouched.
					console.error('[chat-storage] failed to load group', { groupId: record.id, error });
					return { ok: false as const };
				}
			)
		)
	);
	const loaded = settled.flatMap((result) => (result.ok ? [result.entry] : []));

	chatGroupsStore.groups = loaded.map((entry) => asStoredGroup(entry.group));
	// Persist only the records normalization actually changed, never all groups.
	for (const entry of loaded) {
		if (entry.changed) void persistSingleGroup(entry.group);
	}
	groupsLoaded = true;
	traceChat('loadGroups', {
		groups: loaded.length,
		rows: loaded.reduce((total, entry) => total + entry.group.messages.length, 0),
		ms: Math.round(performance.now() - startedAt)
	});
	// Unread ledger read model: durable rows per group, with the one-time
	// backfill for histories that predate the ledger.
	void refreshMessageLedgersForGroups(
		chatGroupsStore.groups.map((group) => group.id),
		normalizedOwner
	);
}

export async function ensureGroupsLoaded() {
	groupsReady ??= loadGroups(manager.getActive()?.pubkey);
	await groupsReady;
}

/**
 * Persist a single group on the shared chain. Single-group mutations (a new
 * message ingested, a sent message, a status change) must not re-write every
 * group: each `putGroup` rewrites that group's full message history, so
 * persisting all N groups on every incoming message makes live delivery
 * latency scale with the total group count. The shared `persistGroupsPromise`
 * chain is kept so bulk loads and single-group writes still order safely.
 *
 * Repeated calls for one group coalesce latest-wins: N queued writes become a
 * single `putGroup` of the newest state. `toStoredGroupData` reads the group's
 * current fields at drain time, so the surviving write is strictly fresher
 * than any enqueue-time snapshot it replaces, and a caller awaiting its
 * promise still resolves only once a state at least as new as its own is
 * durable (the commit-intent `replaceGroup` invariant).
 */
interface PendingGroupPersist {
	group: StoredChatGroup;
	/** Sticky across coalesced writes: once any pending write rebases state+cursor,
	 *  the surviving newest write persists its fetchCursor verbatim alongside its
	 *  own stateBytes so the two never diverge on disk. */
	rebaseStateCursor?: boolean;
	waiters: Array<() => void>;
}
const pendingGroupPersists = new Map<string, PendingGroupPersist>();
/** Groups whose last write failed; kept so the "Not saved on this device" banner can retry them. */
const failedGroupPersists = new Map<string, StoredChatGroup>();

function persistSingleGroup(
	group: StoredChatGroup,
	opts?: { rebaseStateCursor?: boolean }
): Promise<void> {
	const existing = pendingGroupPersists.get(group.id);
	const entry: PendingGroupPersist = existing ?? {
		group,
		rebaseStateCursor: opts?.rebaseStateCursor,
		waiters: []
	};
	entry.group = group; // latest reference wins
	if (opts?.rebaseStateCursor) entry.rebaseStateCursor = true;
	if (!existing) {
		pendingGroupPersists.set(group.id, entry);
		persistGroupsPromise = persistGroupsPromise
			.then(drainPendingGroupPersists)
			.catch(() => undefined);
	}
	return new Promise<void>((resolve) => entry.waiters.push(resolve));
}

/** Write every pending group once, newest state first-seen. Late arrivals
 *  during the drain land in a fresh map entry and schedule their own chained
 *  drain, so nothing is lost and cross-group order still follows the chain. */
async function drainPendingGroupPersists(): Promise<void> {
	const entries = [...pendingGroupPersists.entries()];
	pendingGroupPersists.clear();
	let storage: Awaited<ReturnType<typeof getChatStorage>> | undefined;
	try {
		storage = await getChatStorage();
	} catch (error) {
		console.error('[chat-storage] failed to open storage for persist', { error });
	}
	for (const [groupId, entry] of entries) {
		if (storage) {
			try {
				await storage.putGroup(
					toStoredGroupData(entry.group, { rebaseStateCursor: entry.rebaseStateCursor })
				);
				failedGroupPersists.delete(groupId);
				noteChatGroupPersistSuccess(groupId);
			} catch (error) {
				// Surface, never throw: persistence failure must not crash a flow, but
				// silent loss here is what turned a transient race into permanent
				// divergence (report 05: frozen history + reload rollback). The banner
				// reports it and can retry the same group.
				console.error('[chat-storage] failed to persist group', { groupId, error });
				failedGroupPersists.set(groupId, entry.group);
				noteChatGroupPersistFailure(groupId);
			}
		} else {
			failedGroupPersists.set(groupId, entry.group);
			noteChatGroupPersistFailure(groupId);
		}
		for (const resolve of entry.waiters) resolve();
	}
}

/** Re-attempt every group write that failed, for the storage banner's Retry. */
export async function retryFailedChatGroupPersists(): Promise<void> {
	const groups = [...failedGroupPersists.keys()]
		.map((groupId) => getChatGroup(groupId) ?? failedGroupPersists.get(groupId))
		.filter((group): group is StoredChatGroup => Boolean(group));
	if (groups.length === 0) return;
	await Promise.all(groups.map((group) => persistSingleGroup(group)));
}

export function reloadChatGroupsForOwner(ownerPubkey?: string) {
	groupsLoaded = false;
	groupsReady = loadGroups(ownerPubkey);
	return groupsReady;
}

/**
 * Restore raw group objects to durable storage (backup import). Bypasses the
 * group operation chains: this is a state restore, not a protocol operation.
 * The in-memory store is repopulated by the caller via the active-account
 * reload, or directly via reloadChatGroupsForOwner for the active owner.
 */
/**
 * Add missing groups from a backup. A group this device already has is left
 * exactly as it is (never rolled back to the backup's older state); returns
 * how many groups were actually added.
 */
export async function importChatGroups(groups: StoredChatGroup[]): Promise<number> {
	const storage = await getChatStorage();
	const existingIds = new Set((await storage.listGroups()).map((group) => group.id));
	let added = 0;
	for (const group of groups) {
		if (existingIds.has(group.id)) continue;
		await storage.putGroup(toStoredGroupData(group));
		existingIds.add(group.id);
		added += 1;
	}
	return added;
}

function encodeState(state: ClientState): string {
	return bytesToBase64(encode(clientStateEncoder, state));
}

export function decodeStoredGroupState(group: StoredChatGroup): ClientState {
	const entry = groupStateEntry(group.id, group.stateBase64);
	if (entry.state) return entry.state;
	const decoded = clientStateDecoder(base64ToBytes(group.stateBase64), 0);
	if (!decoded) {
		throw new Error(`Unable to decode stored group state for ${group.id}`);
	}
	const state = decoded[0];
	entry.state = state;
	trimDecodedStates(entry);
	return state;
}

/** Keep only the fat tier bounded — the facts stay. FIFO by entry age (first
 *  seen); with one entry per group a trim costs at most one re-decode of a
 *  cold group, never a thrash. */
function trimDecodedStates(keep: GroupStateEntry): void {
	let fat = 0;
	for (const entry of groupStateEntries.values()) if (entry.state) fat++;
	for (const entry of groupStateEntries.values()) {
		if (fat <= DECODED_STATE_CACHE_MAX) return;
		if (entry.state && entry !== keep) {
			entry.state = undefined;
			fat--;
		}
	}
}

/** Test seam: the memo above assumes decode(bytes) is pure. Tests re-program
 *  the decoder mock between cases while reusing dummy state bytes, so they must
 *  reset the memo or a previous case's state leaks into the next. */
export function clearDecodedStateCacheForTests(): void {
	groupStateEntries.clear();
	stateBytesCache.clear();
}

class RemovedFromGroupError extends Error {
	constructor(groupId: string) {
		super(`You were removed from this group and can no longer participate: ${groupId}`);
		this.name = 'RemovedFromGroupError';
	}
}
export { RemovedFromGroupError };

class GroupBehindSiblingError extends Error {
	constructor(groupId: string, message: string) {
		super(`${message} (${groupId})`);
		this.name = 'GroupBehindSiblingError';
	}
}
export { GroupBehindSiblingError };

/** The Commit lost a race to another member's Commit from the same base (the
 *  coordinator stored theirs first). Not adopted, rolled back, retryable. */
class CommitRaceLostError extends Error {
	constructor(groupId: string) {
		super(
			`Someone changed this group at the same moment and the coordinator stored their change first. This change was not applied — try again (${groupId})`
		);
		this.name = 'CommitRaceLostError';
	}
}
export { CommitRaceLostError };

/** An earlier own Commit is still unconfirmed and could not be settled (the
 *  coordinator would not say whether it landed). One own Commit in flight at
 *  a time (staircase `CommitUnconfirmedException(waiting)`): a second one
 *  built on the first one's epoch could only race it. */
class CommitUnconfirmedError extends Error {
	constructor(groupId: string) {
		super(
			`A previous change to this group has not been confirmed yet; waiting for the coordinator before making another (${groupId})`
		);
		this.name = 'CommitUnconfirmedError';
	}
}
export { CommitUnconfirmedError };

/** How many consecutive unopenable payloads hold SENDS too (staircase
 *  `STALE_SEND_RUN`): one stray garbage message must not block chat, but two
 *  in a row mean this device's sends would be unreadable noise to everyone. */
const STALE_SEND_RUN = 2;

/**
 * Spec §10 / staircase StaleEpochTest / fork-MR scenario A: never stage
 * outbound work from a view the fleet is not on.
 *
 * - A skipped sibling Commit (shared leaf) is an epoch this device cannot
 *   derive. With multi-device the group document fast-forward resolves it;
 *   without, nothing ever will — only a rejoin does.
 * - An unopenable sealed payload (`staleMark`) is missed-update evidence: a
 *   Commit staged from the stale view splits the group (seen live: a join
 *   approved from 10 epochs back). Commits always refuse; sends hold once the
 *   run proves the device is behind.
 */
function assertGroupNotBehind(group: StoredChatGroup, kind: 'send' | 'commit'): void {
	if (group.skippedSiblingCommit) {
		const mdActive = isMultiDeviceActive(
			normalizePubKey(requireActiveAccount('You must be logged in').pubkey)
		);
		throw new GroupBehindSiblingError(
			group.id,
			mdActive
				? 'Another of your devices advanced this group; waiting for its group document to fast-forward. This device is read-only until then'
				: 'Another holder of this account advanced this group and nothing here can apply it. Enable multi-device sync to follow it, or rejoin the group. This device is read-only until then'
		);
	}
	if (group.staleMark) {
		if (kind === 'commit') {
			throw new GroupBehindSiblingError(
				group.id,
				'This device may have missed a group update (the newest messages would not open). Changes are refused until the group reads normally again'
			);
		}
		if (group.staleMark.unopenableCount >= STALE_SEND_RUN) {
			throw new GroupBehindSiblingError(
				group.id,
				'Held: this device may be behind this group (it cannot open the newest messages)'
			);
		}
	}
}

export function isChatGroupRemoved(group: StoredChatGroup | undefined): boolean {
	if (!group) return false;
	if (group.status === 'removed') return true;
	try {
		return groupFacts(group).removed;
	} catch {
		return false;
	}
}

function isPoisoningSyncIssue(issue: StoredChatSyncIssue): boolean {
	return issue.detail.startsWith('Fatal MLS decryption failure');
}

export function isChatGroupPoisoned(group: StoredChatGroup | undefined): boolean {
	if (!group) return false;
	return group.status === 'poisoned' || group.syncIssues.some(isPoisoningSyncIssue);
}

/** Multi-device sibling-removal hold (Staircase SIBLING_HOLD_MS): a Replace of
 *  our shared leaf removes this device's stream state before the answering
 *  Welcome is opened on another device. Keep queued sends from failing as
 *  permanently removed while a sibling group document heals us, and pull the
 *  tip document on a short ladder. */
const SIBLING_REMOVAL_HOLD_MS = 2 * 60 * 1000;
const siblingRemovalHoldUntil = new Map<string, number>();
const removalRescueTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function isSiblingRemovalHoldActive(groupId: string): boolean {
	if ((siblingRemovalHoldUntil.get(groupId) ?? 0) <= Date.now()) return false;
	if (getChatGroup(groupId)?.status !== 'removed') {
		siblingRemovalHoldUntil.delete(groupId);
		return false;
	}
	return true;
}

function noteMultiDeviceSelfRemoval(groupId: string): void {
	siblingRemovalHoldUntil.set(groupId, Date.now() + SIBLING_REMOVAL_HOLD_MS);
	if (removalRescueTimers.has(groupId)) return;
	const delays = [2_000, 10_000, 30_000];
	let step = 0;
	function scheduleNext(delay: number) {
		removalRescueTimers.set(groupId, setTimeout(tick, delay));
	}
	function tick() {
		const group = getChatGroup(groupId);
		if (
			!isSiblingRemovalHoldActive(groupId) ||
			!isMultiDeviceActive() ||
			group?.status !== 'removed'
		) {
			removalRescueTimers.delete(groupId);
			return;
		}
		// Keep the map entry while the reconcile is in flight so a concurrent call
		// cannot start a second ladder for the same group.
		void reconcileMultiDeviceGroupDocument(groupId)
			.catch(() => 'no-tip' as const)
			.then(() => {
				const current = getChatGroup(groupId);
				if (
					!current ||
					current.status !== 'removed' ||
					!isSiblingRemovalHoldActive(groupId) ||
					delays[step + 1] === undefined
				) {
					removalRescueTimers.delete(groupId);
					return;
				}
				step += 1;
				scheduleNext(delays[step]);
			});
	}
	scheduleNext(delays[0]);
}

/** The protocol gid (MLS group id) the coordinator routes by — immutable per
 *  group, so one decode ever per stored state. */
export function getChatGroupGid(group: StoredChatGroup): string {
	return groupFacts(group).gid;
}

function assertChatGroupIsActive(group: StoredChatGroup): void {
	if (isChatGroupRemoved(group)) {
		throw new RemovedFromGroupError(group.metadata?.name || group.id);
	}
	if (isChatGroupPoisoned(group)) {
		throw new Error('This group is unhealthy and is read-only until recovered.');
	}
}

/**
 * A freshly created group: born on this device (creator epoch 0n — welcome
 * adopters carry their join epoch ≥ 1n), nothing posted, nothing observed, no
 * epoch op ever staged. Its gid is private and its state has a single member,
 * so there is nothing on the coordinator the pre-outbound catch-up could find —
 * the fetch would be a pure round trip on the new-conversation path. Anything
 * more established (including a retried invite with an outstanding op) keeps
 * the full catch-up discipline.
 */
function isProvablyFreshChatGroup(group: StoredChatGroup): boolean {
	return (
		group.joinEpoch === 0n &&
		group.fetchCursor === 0 &&
		group.lastCursor === 0 &&
		group.messages.length === 0 &&
		(pendingEpochOperations.get(group.id)?.length ?? 0) === 0
	);
}

/**
 * Catch up with coordinator messages before performing an outbound operation.
 * This runs inline (not through runGroupOperation) since it is called from
 * within an already-serialized group operation context.
 * Returns the refreshed group after catch-up.
 */
async function catchUpGroupBeforeOutboundOperation(
	group: StoredChatGroup,
	gid: string,
	kind: 'send' | 'commit'
): Promise<StoredChatGroup> {
	assertChatGroupIsActive(group);

	const account = requireActiveAccount('You must be logged in to catch up group messages');
	if (isProvablyFreshChatGroup(group)) {
		return requireChatGroup(group.id);
	}
	const hasCursor = group.fetchCursor > 0;

	let messages: Array<{ cursor: number; createdAt: number; opaqueMessageBase64: string }>;
	try {
		messages = await withCoordinatorClient(account, group.coordinatorKey, (client) =>
			fetchGroupMessagesPages(client, {
				groups: [{ gid, after: hasCursor ? group.fetchCursor : undefined }]
			})
		);
	} catch (error) {
		// Network/fetch errors are transient - log and continue with current state
		console.warn('[catch-up] failed to fetch messages before outbound operation', {
			groupId: group.id,
			error: errorMessage(error)
		});
		return requireChatGroup(group.id);
	}

	if (messages.length > 0) {
		// Ingestion errors (including poison) must propagate - they indicate real problems
		await applyIncomingChatGroupMessages(group, messages);
		return requireChatGroup(group.id);
	}

	// The fetch SUCCEEDED and the coordinator has nothing beyond our cursor.
	// That is the wedged-send heal's evidence: run the drop-recovery window (if
	// any) through the normal ingest pass, then — with every drop either
	// recovered or proven unopenable — the staleMark is permanently unopenable
	// traffic (lagging senders, losing branches), NOT missed updates. Clearing
	// it un-holds sends that would otherwise wait for exogenous traffic to
	// prove the same thing (report: wedged clock until someone else talked).
	// A FAILED fetch returns above without proof — the hold stays.
	if (unrecoveredDropHorizon(group) !== undefined) {
		await applyIncomingChatGroupMessages(group, []);
	}
	let refreshed = requireChatGroup(group.id);
	if (kind === 'send' && refreshed.staleMark && unrecoveredDropHorizon(refreshed) === undefined) {
		// ponytail: an empty successful fetch proves nothing exists beyond our
		// cursor — if the fleet were ahead of us, its commit would be out there.
		// Residual corner: a below-cursor skip whose drop issues were evicted by
		// the 50-issue cap can clear a justified hold — cost is one unreadable
		// send vs. today's indefinite silent wedge. skippedSiblingCommit is a
		// different (permanent, multi-device) hold and is untouched here.
		replaceGroup(refreshed.id, { ...refreshed, staleMark: undefined });
		refreshed = requireChatGroup(group.id);
	}
	return refreshed;
}

/**
 * Fetch this group's messages from ITS coordinator and ingest them — the
 * outbox's per-group "confirm-before-retry" primitive. Returns true only
 * when the fetch succeeded: that is what makes "the attempted event id is
 * absent" provable (a failed fetch proves nothing, and msg_post has no
 * server-side dedup, so re-posting on an unproven absence ships duplicates).
 *
 * Runs OUTSIDE the per-group operation lock — ingestion takes it internally
 * via ingestIncomingChatGroupMessages (same deadlock rule as the resume
 * gate). Per-group by design: a dead coordinator's failed confirm blocks
 * only its own group's queue, never the other groups' drains.
 */
export async function confirmChatGroupDelivery(groupId: string): Promise<boolean> {
	try {
		const account = requireActiveAccount('You must be logged in to confirm message delivery');
		const group = requireChatGroup(groupId);
		assertChatGroupIsActive(group);
		const gid = getChatGroupGid(group);
		const result = await withCoordinatorClient(account, group.coordinatorKey, (client) =>
			client.FetchManyGroupMessages(
				{
					groups: [{ gid, after: group.fetchCursor > 0 ? group.fetchCursor : undefined }],
					limit: DEFAULT_COORDINATOR_PAGE_LIMIT
				},
				// Fail closed and FAST (same 8s as PostGroupMessage): an answer slower
				// than this just fails the confirm and the head retries next pass —
				// never an unauthorized re-post. The 20s default would hang the
				// outbox lane for the full timeout on every dead-coordinator tick.
				{ timeout: 8_000 }
			)
		);
		if (result.messages.length > 0) {
			await ingestIncomingChatGroupMessages(
				groupId,
				result.messages.map((message) => ({
					cursor: message.cursor,
					createdAt: message.at,
					opaqueMessageBase64: message.msg_64
				}))
			);
		}
		return true;
	} catch {
		return false;
	}
}

/**
 * Assert that a group can perform outbound operations.
 * Performs catch-up with the coordinator and validates the group is healthy.
 * Must be called from within a runGroupOperation context.
 */
async function assertGroupCanPerformOutboundOperation(
	groupId: string,
	kind: 'send' | 'commit'
): Promise<StoredChatGroup> {
	const group = requireChatGroup(groupId);
	assertChatGroupIsActive(group);

	const state = decodeStoredGroupState(group);
	const gid = groupIdDecoder.decode(state.groupContext.groupId);

	const refreshed = await catchUpGroupBeforeOutboundOperation(group, gid, kind);
	assertChatGroupIsActive(refreshed);
	assertGroupNotBehind(refreshed, kind);

	if (kind === 'commit') {
		// One own Commit in flight at a time: settle the previous one (echo
		// consumed above, or the confirm fetch proves it never landed) before
		// staging another on its epoch.
		const account = requireActiveAccount('You must be logged in');
		await settleUnconfirmedOwnCommit(account, refreshed);
	}
	const settled = kind === 'commit' ? requireChatGroup(groupId) : refreshed;

	if (isChatGroupPoisoned(settled)) {
		throw new Error(
			'This group is unhealthy and is read-only until recovered. Contact an admin for assistance.'
		);
	}

	return settled;
}

/**
 * Resolve the group state to use when sending an application message.
 *
 * Application messages (kind 9 / 7 / 1111 / 1010 / 5) never change the MLS
 * epoch, so for a single-device group with an active live subscription the
 * pre-send catch-up fetch is redundant: the subscription keeps local state
 * current up to the last delivered message, and this runs inside the
 * serialized group operation chain so it always sees the post-ingestion
 * state. (Single-device has no generation risk at all: the own leaf ratchet
 * advances only on this device's own sends, so missed inbound traffic cannot
 * make an outbound app message fail.)
 *
 * Multi-device groups take the same skip but only under PROOF the feed is
 * alive-and-delivering (`isGroupFeedLive`: a chunk within the last 5s AND no
 * failed backlog fetch outstanding), not merely watched — in the shared-leaf
 * model "watched" is not "current" (spec multi-device §10.6: "behind" has a
 * generation dimension — a shared-leaf send from a behind ratchet reuses
 * generations a sibling already consumed and is lost as "Desired gen in the
 * past"). The proof rests on the single-active-device usage model plus
 * backlog completeness: while this device is in use, siblings are passive,
 * so a current-epoch ratchet cannot drift behind; and a failed watch-start
 * backlog fetch clears feed liveness until some fetch succeeds (watch
 * restart or the 60s heartbeat catch-up), so a hole from a suspended
 * sibling's messages can never hide behind a live-looking stream. Residual
 * risk: a sibling message posted inside the 5s window after silent stream
 * death — concurrent-device use, outside the model, and the same in-flight
 * race the per-send fetch already fails to prevent (a post landing at the
 * coordinator during encrypt+post collides regardless). Quiet groups and
 * zombie streams deliver no chunks, never skip, and keep the fetch exactly
 * as before.
 */
async function prepareGroupForApplicationMessage(groupId: string): Promise<StoredChatGroup> {
	const account = requireActiveAccount('You must be logged in to send a message');
	const mdActive = isMultiDeviceActive(normalizePubKey(account.pubkey));
	const watched = requireChatGroup(groupId);
	assertChatGroupIsActive(watched);
	// Missed-update evidence doubts the feed the fast path trusts — with a
	// staleMark the full catch-up runs instead, so a held send gets its
	// convergence proof (see catchUpGroupBeforeOutboundOperation) instead of
	// throwing on the mark forever while the group is quiet.
	if (
		!watched.staleMark &&
		isGroupActivelyWatched(groupId) &&
		(!mdActive || isGroupFeedLive(groupId))
	) {
		assertGroupNotBehind(watched, 'send');
		return watched;
	}
	return assertGroupCanPerformOutboundOperation(groupId, 'send');
}

export function listChatGroups(): StoredChatGroup[] {
	return [...chatGroupsStore.groups].sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * Drop local key package records whose private bytes are spent: consumed to
 * join an existing group and not published anywhere. Safe to call any time —
 * published and still-pending KPs are never touched.
 */
export async function pruneConsumedKeyPackagesForActiveGroups(): Promise<void> {
	const consumedRefs = listChatGroups()
		.map((group) => group.joinedWithKeyPackageRef)
		.filter((ref): ref is string => Boolean(ref));
	await pruneZombieKeyPackages(consumedRefs);
}

export function areChatGroupsLoaded(): boolean {
	return groupsLoaded;
}

export function getChatGroup(groupId: string): StoredChatGroup | undefined {
	return chatGroupsStore.groups.find((group) => group.id === groupId);
}

function requireChatGroup(groupId: string): StoredChatGroup {
	const group = getChatGroup(groupId);
	if (!group) {
		throw new Error('Group not found');
	}

	return group;
}

/**
 * Upsert a group into the reactive store by id (add-or-replace) and persist it.
 * Matches IDB's keyed `putGroup`: idempotent, so a concurrent seed of the same
 * gid (multi-device publish lane ⊕ live subscription) replaces instead of
 * leaving a duplicate record. Callers pass genuinely-new groups; the replace
 * branch only fires under a race, where replace is the lesser evil.
 */
export function persistGroup(group: StoredChatGroup) {
	const stored = asStoredGroup(group);
	const exists = chatGroupsStore.groups.some((g) => g.id === stored.id);
	chatGroupsStore.groups = exists
		? chatGroupsStore.groups.map((g) => (g.id === stored.id ? stored : g))
		: [...chatGroupsStore.groups, stored];
	void persistSingleGroup(stored);
}

export function replaceGroup(
	groupId: string,
	nextGroup: StoredChatGroup,
	opts?: { rebaseStateCursor?: boolean }
) {
	const stored = asStoredGroup(nextGroup);
	chatGroupsStore.groups = chatGroupsStore.groups.map((group) =>
		group.id === groupId ? stored : group
	);
	return persistSingleGroup(stored, opts);
}

/**
 * Durable-epoch invariant: persist the post-Commit state (pending op already
 * enqueued) BEFORE the Commit goes on the wire. An ambiguous PostGroupMessage
 * failure plus a reload must never strand the device at the pre-Commit epoch
 * with its pending op lost — that is the deaf-device bug (ownCommitRegression
 * "bug 1"). Post-commit refinement (evidence, tentative snapshot) still
 * happens in the callers after the post.
 */
async function persistCommitIntent(group: StoredChatGroup, newState: ClientState): Promise<void> {
	const workingGroup = createWorkingChatGroupSession(group, newState);
	// An own Commit moves the epoch; a line proved at the old epoch is not proof
	// at the new one, and the pending echo skips ingestion's clear.
	workingGroup.lineCursor = undefined;
	// The epoch this Commit leaves is one a lagging sender may still seal under
	// (report-05 disappearing messages): keep its payload key.
	workingGroup.formerPayloadKeys = await noteFormerPayloadKey(
		group.formerPayloadKeys,
		decodeStoredGroupState(group)
	);
	await replaceGroup(
		group.id,
		buildPersistedChatGroup({
			group,
			workingGroup,
			encodeState,
			metadata: toPersistedGroupMetadata(getCordnGroupMetadataExtension(newState)) ?? group.metadata
		})
	);
}

/**
 * Post our own Commit with rollback-on-rejection. A definitively rejected post
 * (coordinator error result) means the Commit never landed: the pre-post intent
 * must roll back or the group runs ahead of the stream and every future Commit
 * breaks. Ambiguous failures (timeout, transport) KEEP the intent — the
 * self-echo confirms the landing (ownCommitRegression "bug 1" / "bug 6").
 */
async function postOwnGroupCommit<T>(params: {
	group: StoredChatGroup;
	commitMessageBase64: string;
	post: () => Promise<T>;
}): Promise<T> {
	try {
		const result = await params.post();
		// Stamp the Commit's cursor on its op: the settlement probe and the
		// rollback need to know where the change landed (add-member already
		// stamps its Welcome `after` hint — same value, idempotent).
		const cursor = (result as { cursor?: number }).cursor;
		if (typeof cursor === 'number') {
			stampOperationPosted(
				pendingEpochOperations,
				params.group.id,
				params.commitMessageBase64,
				cursor
			);
		}
		return result;
	} catch (error) {
		if (error instanceof CoordinatorRejectedError) {
			rejectPendingEpochOperations(pendingEpochOperations, params.group.id, [
				params.commitMessageBase64
			]);
			replaceGroup(params.group.id, {
				...params.group,
				// Cumulative retained keys live on the post-intent record.
				formerPayloadKeys:
					getChatGroup(params.group.id)?.formerPayloadKeys ?? params.group.formerPayloadKeys
			});
		}
		throw error;
	}
}

/**
 * Settle an own Commit as LOST (staircase RaceTest "the chat says the edit did
 * not happen"): the pre-Commit view is restored, the rows of the change that
 * did not happen are dropped, and a `commit-lost` system message takes their
 * place. The op is kept but marked `lost`, so a late echo of the Commit is
 * still recognised as ours (it must never look like a sibling Commit) while
 * its Welcomes never go out ("no Welcome into a branch nobody is on").
 */
function markOwnCommitLost(
	group: StoredChatGroup,
	commitMessageBase64: string,
	detail: string
): void {
	const operation = findOperation(pendingEpochOperations, group.id, commitMessageBase64);
	const cursor = operation?.postedCursor ?? group.fetchCursor;
	const preState = operation?.preStateBase64
		? clientStateDecoder(base64ToBytes(operation.preStateBase64), 0)?.[0]
		: undefined;
	const restored: StoredChatGroup = {
		...group,
		stateBase64: operation?.preStateBase64 ?? group.stateBase64,
		stateFacts: preState ? deriveGroupStateFacts(preState) : undefined,
		// Cumulative (see adoptOwnCommitEvidence): the post-intent record holds
		// the retained payload keys this rollback must not drop.
		formerPayloadKeys: getChatGroup(group.id)?.formerPayloadKeys ?? group.formerPayloadKeys,
		metadata: preState
			? toPersistedGroupMetadata(getCordnGroupMetadataExtension(preState))
			: group.metadata,
		// No row for the change that did not happen (staircase RaceTest).
		messages: group.messages.filter((message) => message.cursor !== cursor),
		snapshots: preState
			? group.snapshots.filter((snapshot) => BigInt(snapshot.epoch) <= preState.groupContext.epoch)
			: group.snapshots,
		branch: undefined,
		commitPoint: undefined
	};
	restored.messages = [
		...restored.messages,
		buildInboundSystemMessage(cursor, Math.floor(Date.now() / 1000), undefined, 'commit-lost', {
			detail
		})
	];
	markOperationLost(pendingEpochOperations, group.id, commitMessageBase64);
	replaceGroup(group.id, restored);
}

/**
 * Own-Commit settlement at the commit gate (staircase `epochOperation`'s
 * one-in-flight rule + expiry, but evidence beats the clock): the pre-gate
 * catch-up already ingested any echo the stream had, so an op still standing
 * is settled by ONE confirm fetch. Its bytes in the stream → the echo is on
 * its way (wait); bytes absent after a fetch that SUCCEEDED → the post never
 * landed for good: settle lost and let the caller proceed; fetch failed →
 * nothing was learned (wait). Never stages a second Commit on a first one's
 * unconfirmed epoch.
 */
async function settleUnconfirmedOwnCommit(
	account: ReturnType<typeof requireActiveAccount>,
	group: StoredChatGroup
): Promise<void> {
	const outstanding = outstandingOperations(pendingEpochOperations, group.id);
	if (outstanding.length === 0) return;
	const state = decodeStoredGroupState(group);
	const gid = groupIdDecoder.decode(state.groupContext.groupId);
	let messages: Array<{ opaqueMessageBase64: string }>;
	try {
		messages = await withCoordinatorClientRetry(account, group.coordinatorKey, (client) =>
			fetchGroupMessagesPages(client, {
				groups: [{ gid, after: group.fetchCursor || undefined }]
			})
		);
	} catch {
		throw new CommitUnconfirmedError(group.id);
	}
	for (const operation of outstanding) {
		if (messages.some((message) => message.opaqueMessageBase64 === operation.commitMessageBase64)) {
			throw new CommitUnconfirmedError(group.id);
		}
		markOwnCommitLost(
			group,
			operation.commitMessageBase64,
			'A change did not go through (the coordinator never stored it)'
		);
	}
}

export async function runGroupOperation<T>(
	groupId: string,
	operation: () => Promise<T>
): Promise<T> {
	const previous = groupOperationChains.get(groupId) ?? Promise.resolve();
	let release!: () => void;
	const current = new Promise<void>((resolve) => {
		release = resolve;
	});
	groupOperationChains.set(
		groupId,
		previous.then(() => current)
	);

	await previous;
	try {
		return await operation();
	} finally {
		release();
		if (groupOperationChains.get(groupId) === current) {
			groupOperationChains.delete(groupId);
		}
	}
}

/**
 * Run an epoch-advancing outbound operation (invite / remove / metadata /
 * self-update repair).
 * Reconciles the multi-device tip FIRST (§10 mitigation #1), then takes the
 * per-group lock. The order is load-bearing: `reconcileTipForOutbound` may
 * fast-forward THIS group, and `fastForwardGroup` re-enters `runGroupOperation`
 * — reconciling from inside the lock would deadlock the chain mutex on the same
 * group (the inner acquire awaits the outer's `release()`, which only fires
 * after the outer op completes). Reconciling before the lock lets the
 * fast-forward acquire + release cleanly; the guard then re-reads fresh state.
 * Application messages advance no epoch and bypass this via
 * `prepareGroupForApplicationMessage`.
 */
async function runOutboundGroupOperation<T>(
	groupId: string,
	operation: () => Promise<T>,
	opts?: { requireReconciled?: boolean }
): Promise<T> {
	const reconciled = await reconcileTipForOutbound();
	// Spec §10.1 repair discipline: an epoch-advancing repair MUST NOT be
	// authored from stale state — a failed pre-commit reconcile defers it (the
	// next detection retries), where a commit would risk forking the fleet from
	// a behind epoch. User ops (invite/remove/metadata) keep the §10 mitigation
	// #1 trade: self-heal instead of refuse.
	if (opts?.requireReconciled && !reconciled) {
		throw new Error('Tip reconcile failed; deferring the epoch-advancing commit');
	}
	const result = await runGroupOperation(groupId, operation);
	// Multi-device re-publish (spec §10): an epoch-advancing outbound Commit
	// (invite / remove / metadata / self-update) just completed and persisted new local state
	// (`replaceGroup` is the last step of each op, so by here the store holds the
	// post-Commit state). Siblings cannot ingest the Commit from the stream
	// (shared-leaf UpdatePath) and need a fresh group document to fast-forward.
	// Fired here — the single chokepoint all three ops route through —
	// UNCONDITIONALLY on success, not contingent on self-echo confirmation, so a
	// missed self-echo (watch not running, tab closed mid-op, in-memory
	// `pendingEpochOperations` lost on reload) can't strand the new epoch locally.
	// Fire-and-forget; a no-op when MD is disabled. The read-path divergence diff
	// (§10.5 "local ahead of tip", in handleTipEvent) is the correctness backstop
	// that catches any trigger this eager hook misses.
	onGroupStateAdvance(groupId);
	// Keep the key-less background worker's nativeCursor in lockstep with the
	// app's processed watermark. Without this, a foreground-service poll landing
	// between our outbound Commit and the next background seed re-stages our own
	// message and pushes "$1 new message" for an action we just performed. The
	// seed clamps nativeCursor to this same watermark on background transitions;
	// this closes the foreground window. MAX-clamped + no-op off-native.
	const persistedGroup = getChatGroup(groupId);
	if (persistedGroup) void advanceNativeCursor(groupId, groupFetchWatermark(persistedGroup));
	return result;
}

/**
 * Multi-device ratchet-divergence repair (spec multi-device §10). A "Desired
 * gen in the past" ingestion failure on a shared-leaf group means a sibling's
 * ratchet replica is behind ours (it skipped messages this device sent), and
 * every message it sends fails here until repaired. Same-epoch group
 * documents cannot fix within-epoch drift (§8 forward-only), so the
 * converging move is an epoch-advancing self-update Commit by the DETECTING
 * device — the one holding the advanced ratchet — followed by the §10
 * document re-publish (fired unconditionally by runOutboundGroupOperation):
 * siblings skip the Commit on the stream and fast-forward from the new
 * document, resyncing their ratchets at the new epoch. Messages the sibling
 * already sent stay lost (send-consumed generations are never retained);
 * the repair bounds divergence from silent-permanent to transient.
 *
 * Rate-limited to one repair per group per detection epoch: the signal
 * repeats per failed message until the sibling converges.
 */
const ratchetRepairEpochByGroup = new Map<string, string>();

/**
 * Fork evidence for one of our own Commits (spec §10). Step 1 (coordinator
 * order) is gathered while it still can be: right after posting and BEFORE the
 * new state is adopted, replay what the coordinator stored before our post
 * against the pre-Commit state. A Commit from our own shared leaf in there — a
 * sibling's, which the replay skips — or anything that moves the epoch means
 * the group applied that Commit first and ours is on a `dead` branch; nothing
 * before ours means the group applied ours (`live`). Once the state advances,
 * the competing Commit is sealed under a key this device no longer holds, so
 * the question cannot be asked later. A fetch failure leaves the mark unchanged
 * (the fallback rank still converges). Also captures the epoch's commit point —
 * the new state at the Commit's cursor — for spec §8.5 catch-up and the §10.3
 * rank.
 */
async function adoptOwnCommitEvidence(params: {
	account: ReturnType<typeof requireActiveAccount>;
	group: StoredChatGroup;
	preState: ClientState;
	newState: ClientState;
	/** The gen-0 state's stored encoding — the commit-point document's body. */
	newStateBase64: string;
	posted: { cursor: number; msg64: string };
	/** Post-window messages the caller already fetched (the invite's sync pass
	 *  covers the identical window) — reused instead of a duplicate fetch. */
	fetchedMessages?: Array<{ cursor: number; opaqueMessageBase64: string }>;
}): Promise<{
	epochFingerprints: Record<string, string>;
	branch?: { kind: 'live' | 'dead'; sinceEpoch: string };
	formerPayloadKeys?: Record<string, string>;
	commitPoint: NonNullable<StoredChatGroup['commitPoint']>;
}> {
	const baseEpoch = params.preState.groupContext.epoch;
	const sinceEpoch = (baseEpoch + 1n).toString();
	const held = noteStateFingerprint(params.group.epochFingerprints, params.preState);
	let lost: boolean | undefined;
	let lostBy: 'sibling' | 'member' | undefined;
	if (params.group.skippedSiblingCommit?.epoch === baseEpoch.toString()) {
		lost = true;
		lostBy = 'sibling';
	} else {
		try {
			const windowMessages =
				params.fetchedMessages ??
				(await withCoordinatorClientRetry(params.account, params.group.coordinatorKey, (client) =>
					fetchGroupMessagesPages(
						client,
						{
							groups: [
								{
									gid: groupIdDecoder.decode(params.preState.groupContext.groupId),
									after: params.group.fetchCursor || undefined
								}
							]
						},
						{ maxCursor: params.posted.cursor }
					)
				));
			const earlier = windowMessages
				.filter(
					(m) => m.cursor < params.posted.cursor && m.opaqueMessageBase64 !== params.posted.msg64
				)
				.sort((a, b) => a.cursor - b.cursor);
			if (earlier.length === 0) {
				lost = false;
			} else {
				let probeState = params.preState;
				let epochMoved = false;
				let siblingSkipped = false;
				for (const message of earlier) {
					const probed = await probeSealedMessage({
						state: probeState,
						sealedMsg64: message.opaqueMessageBase64,
						localStablePubkey: normalizePubKey(params.account.pubkey)
					});
					probeState = probed.state;
					epochMoved ||= probed.epochMoved;
					siblingSkipped ||= probed.siblingSkipped;
				}
				lost = epochMoved || siblingSkipped;
				lostBy = epochMoved ? 'member' : siblingSkipped ? 'sibling' : undefined;
			}
		} catch {
			lost = undefined;
		}
	}
	// A lost Commit is not adopted at all when ANOTHER MEMBER's Commit won the
	// race (fork-MR revision note): no group document ever carries that state
	// (the members applied it from the stream and publish nothing), so a dead
	// branch here would strand the device for good — multi-device or not. The
	// op settles as lost, the pre-Commit view is restored, and the operation
	// fails so the caller can retry on the winner's state (staircase RaceTest
	// "a lost commit race rolls back and applies the winner"). A SIBLING's
	// winning Commit keeps the dead-branch wait: its document will carry it.
	if (lost && lostBy === 'member') {
		markOwnCommitLost(
			params.group,
			params.posted.msg64,
			'Someone changed this group at the same moment and their change was stored first — this one did not go through'
		);
		// What the coordinator stored before our post is applied in stream order
		// (the winner's Commit lands on the restored state). Best-effort: the
		// next fetch applies it just the same.
		try {
			await catchUpGroupBeforeOutboundOperation(
				requireChatGroup(params.group.id),
				groupIdDecoder.decode(params.preState.groupContext.groupId),
				'commit'
			);
		} catch {
			/* the next fetch applies it */
		}
		throw new CommitRaceLostError(params.group.id);
	}
	const branch =
		lost === undefined
			? params.group.branch
			: lost
				? ({ kind: 'dead', sinceEpoch } as const)
				: params.group.branch?.kind === 'dead'
					? params.group.branch
					: ({ kind: 'live', sinceEpoch } as const);
	return {
		epochFingerprints: noteStateFingerprint(held, params.newState),
		branch,
		// The flows rebuild the record from the PRE-Commit group, but the
		// retained payload keys are cumulative and live on the post-intent record
		// (persistCommitIntent kept the epoch this Commit left). Carry them over.
		formerPayloadKeys:
			getChatGroup(params.group.id)?.formerPayloadKeys ?? params.group.formerPayloadKeys,
		commitPoint: {
			epoch: params.newState.groupContext.epoch.toString(),
			cursor: params.posted.cursor,
			clientState: params.newStateBase64
		}
	};
}

async function runSelfUpdateCommitLocked(params: {
	group: StoredChatGroup;
	state: ClientState;
	account: ReturnType<typeof requireActiveAccount>;
	leafNodePatch?: LeafNodeProofPatch;
}): Promise<void> {
	const { group, state, account } = params;
	const commitResult = await createSelfUpdateCommit({
		state,
		leafNodePatch:
			params.leafNodePatch ?? cachedOwnLeafProofPatch(state, normalizePubKey(account.pubkey))
	});
	const sealedCommit = await sealForPosting({
		state,
		opaqueMessageBase64: commitResult.commitMessageBase64
	});

	enqueuePendingEpochOperation(pendingEpochOperations, {
		kind: 'self-update',
		groupId: group.id,
		commitMessageBase64: sealedCommit.msg_64,
		preStateBase64: group.stateBase64
	});
	await persistCommitIntent(group, commitResult.newState);

	const posted = await postOwnGroupCommit({
		group,
		commitMessageBase64: sealedCommit.msg_64,
		post: () =>
			withCoordinatorClientRetry(account, group.coordinatorKey, (client) =>
				client.PostGroupMessage(sealedCommit)
			)
	});

	// A self-update changes no membership or metadata, but the epoch
	// advance must still land as a system message at the Commit's cursor:
	// that record is what dedupes a re-delivered self-echo via seenCursors
	// instead of failing decryption (ownCommitRegression "bug 2").
	// Post-intent record: persistCommitIntent already cleared the old line.
	const workingGroup = createWorkingChatGroupSession(
		requireChatGroup(group.id),
		commitResult.newState
	);
	for (const systemMessage of createSystemMessagesFromStateChange({
		cursor: posted.cursor,
		createdAt: posted.at,
		oldState: state,
		newState: commitResult.newState,
		oldMetadata: toPersistedGroupMetadata(getCordnGroupMetadataExtension(state)),
		newMetadata: toPersistedGroupMetadata(getCordnGroupMetadataExtension(commitResult.newState)),
		committerPubkey: normalizePubKey(account.pubkey)
	})) {
		workingGroup.messages.push(systemMessage);
	}
	const nextGroup = buildPersistedChatGroup({
		group,
		workingGroup,
		encodeState,
		metadata: toPersistedGroupMetadata(getCordnGroupMetadataExtension(commitResult.newState))
	});
	Object.assign(
		nextGroup,
		await adoptOwnCommitEvidence({
			account,
			group,
			preState: state,
			newState: commitResult.newState,
			newStateBase64: nextGroup.stateBase64,
			posted: { cursor: posted.cursor, msg64: sealedCommit.msg_64 }
		})
	);

	const tentativeSnapshot = createOutboundTentativeSnapshot({
		groupId: group.id,
		stateBase64: nextGroup.stateBase64,
		fetchCursor: nextGroup.fetchCursor,
		newEpoch: commitResult.newState.groupContext.epoch,
		triggerCursor: posted.cursor
	});
	nextGroup.snapshots = replaceTentativeSnapshot(nextGroup.snapshots, tentativeSnapshot);

	replaceGroup(group.id, nextGroup);
}

export async function repairSharedLeafRatchetDivergence(
	groupId: string,
	detectedAtEpoch: string
): Promise<void> {
	await runOutboundGroupOperation(
		groupId,
		async () => {
			if (ratchetRepairEpochByGroup.get(groupId) === detectedAtEpoch) return;
			ratchetRepairEpochByGroup.set(groupId, detectedAtEpoch);
			try {
				const account = requireActiveAccount('You must be logged in to repair group state');
				const group = await assertGroupCanPerformOutboundOperation(groupId, 'commit');
				const state = decodeStoredGroupState(group);
				// Spec §10.1 re-verify at the CURRENT epoch: a fresh epoch is itself a
				// repair (the fast-forward resynced the ratchet), so a self-update on a
				// stale detection would be pure churn — and churn forks.
				if (state.groupContext.epoch.toString() !== detectedAtEpoch) return;

				await runSelfUpdateCommitLocked({ group, state, account });
			} catch (error) {
				// Transient failure (e.g. coordinator unreachable): release the
				// rate-limit key so the next detection retries the repair.
				if (ratchetRepairEpochByGroup.get(groupId) === detectedAtEpoch) {
					ratchetRepairEpochByGroup.delete(groupId);
				}
				throw error;
			}
		},
		{ requireReconciled: true }
	);
}

function ownLeafProofTarget(
	group: StoredChatGroup,
	accountHex: string,
	proof: Uint8Array
): { state: ClientState; leafNodePatch: LeafNodeProofPatch } | null {
	try {
		if (group.status === 'removed' || group.status === 'poisoned') return null;
		const state = decodeStoredGroupState(group);
		const ownLeaf = ownUnprovedLeaf(state, accountHex);
		if (
			!ownLeaf ||
			!verifyAccountIdentityProofBytes(accountHex, ownLeaf.signaturePublicKey, proof)
		) {
			return null;
		}
		return { state, leafNodePatch: proofLeafNodePatch(proof, ownLeaf) };
	} catch {
		return null;
	}
}

/** Attach a pre-signed account identity proof to our own current group leaf via
 *  one self-update Commit. Re-checks everything inside the group lock. */
export async function postOwnLeafAccountProofCommit(
	groupId: string,
	proof: Uint8Array
): Promise<'posted' | 'skipped'> {
	const accountHex = normalizePubKey(requireActiveAccount('You must be logged in').pubkey);
	// Cheap pre-check so already-proved / ineligible groups never run the outbound
	// wrapper (which republishes multi-device group state on any success).
	const preGroup = getChatGroup(groupId);
	if (!preGroup || (pendingEpochOperations.get(groupId)?.length ?? 0) > 0) return 'skipped';
	if (!ownLeafProofTarget(preGroup, accountHex, proof)) return 'skipped';

	return runOutboundGroupOperation(
		groupId,
		async () => {
			if ((pendingEpochOperations.get(groupId)?.length ?? 0) > 0) return 'skipped';
			const account = requireActiveAccount('You must be logged in');
			const group = await assertGroupCanPerformOutboundOperation(groupId, 'commit');
			if ((pendingEpochOperations.get(group.id)?.length ?? 0) > 0) return 'skipped';
			const target = ownLeafProofTarget(group, accountHex, proof);
			if (!target) return 'skipped';

			await runSelfUpdateCommitLocked({
				group,
				state: target.state,
				account,
				leafNodePatch: target.leafNodePatch
			});
			return 'posted';
		},
		{ requireReconciled: true }
	);
}

function scheduleSharedLeafRatchetRepair(groupId: string, detectedAtEpoch: string): void {
	// Deferred off the current stack: the detection site can be running inside
	// runGroupOperation (e.g. the pre-send catch-up), and the repair re-enters
	// it via runOutboundGroupOperation — serialized through the group lock, but
	// only safe to START after the current operation unwinds.
	setTimeout(
		() => {
			void repairSharedLeafRatchetDivergence(groupId, detectedAtEpoch).catch((error) => {
				console.warn('[multi-device] ratchet-divergence repair failed', {
					groupId,
					error: errorMessage(error)
				});
			});
			// Siblings can detect the same divergence. A random defer lets one repair
			// land before the others re-verify the epoch, avoiding a repair-made fork.
		},
		2_000 + Math.floor(Math.random() * 8_000)
	);
}

function toPersistedGroupMetadata(metadata?: CordnGroupMetadata): GroupMetadataInput | undefined {
	if (!metadata) return undefined;
	return {
		name: metadata.name,
		description: metadata.description,
		icon: metadata.icon,
		imageUrl: metadata.imageUrl,
		adminPubkeys: metadata.adminPubkeys
	};
}

export async function createChatGroup(input: {
	name?: string;
	description?: string;
	icon?: string;
	imageUrl?: string;
	adminPubkeys?: string[];
	coordinatorKey: string;
	keyPackageRef?: string;
	keyPackageLabel?: string;
	keyPackageIsLastResort?: boolean;
}) {
	const account = requireActiveAccount('You must be logged in to create a group');
	const metadata: GroupMetadataInput = {
		name: input.name?.trim() ?? '',
		description: input.description,
		icon: input.icon,
		imageUrl: input.imageUrl,
		adminPubkeys: input.adminPubkeys
	};
	const memberArtifacts = await createMemberArtifacts({
		selectedKeyPackageRef: input.keyPackageRef,
		createKeyPackage: async () =>
			createChatKeyPackage({
				label: input.keyPackageLabel,
				isLastResort: input.keyPackageIsLastResort,
				publishCoordinatorKey: undefined,
				asked: true
			})
	});
	const state = await createInitialGroupState({
		metadata,
		memberArtifacts,
		ownerPubkey: normalizePubKey(account.pubkey)
	});

	const normalizedCoordinatorKey = normalizePubKey(input.coordinatorKey);
	markCoordinatorUsed(normalizedCoordinatorKey);

	const group = buildStoredChatGroup({
		id: getProtocolGroupId(state),
		ownerPubkey: normalizePubKey(account.pubkey),
		coordinatorKey: normalizedCoordinatorKey,
		stateBase64: encodeState(state),
		metadata,
		stateFacts: deriveGroupStateFacts(state),
		joinedWithKeyPackageRef: memberArtifacts.keyPackageRef
	});

	// Create initial healthy snapshot for recovery baseline
	const initialSnapshot: ChatGroupStateSnapshot = {
		groupId: group.id,
		status: 'healthy',
		epoch: state.groupContext.epoch.toString(),
		cursor: 0,
		createdAt: Date.now(),
		stateBase64: group.stateBase64
	};
	group.snapshots = [initialSnapshot];

	persistGroup(group);
	void pruneConsumedKeyPackagesForActiveGroups();
	// spec multi-device §10: a new group must reach siblings so they can seed it.
	// Fire-and-forget; a no-op when multi-device is disabled.
	onGroupStateAdvance(group.id);
	return group;
}

export async function acceptChatWelcome(input: { welcomeId: string }): Promise<StoredChatGroup> {
	const account = requireActiveAccount('You must be logged in to accept a welcome');
	const welcome = getWelcomeNotification(input.welcomeId);
	if (!welcome) {
		throw new Error('Stored welcome not found');
	}

	let group: StoredChatGroup;
	try {
		group = await acceptWelcomeToGroup({ welcome, encodeState });
	} catch (error) {
		// A linked device may receive a welcome for the identity's last-resort
		// before that material has replicated here. Pull the meta document once
		// (which loads the last-resort private key package) and retry.
		if (
			isMultiDeviceActive(normalizePubKey(account.pubkey)) &&
			error instanceof Error &&
			error.message.startsWith('Missing local key package for welcome')
		) {
			await reconcileMultiDeviceNow();
			group = await acceptWelcomeToGroup({ welcome, encodeState });
		} else {
			throw error;
		}
	}
	group.coordinatorKey = normalizePubKey(group.coordinatorKey);
	group.ownerPubkey = normalizePubKey(account.pubkey);
	group.metadata = toPersistedGroupMetadata(group.metadata);

	// Create initial healthy snapshot for recovery baseline
	const state = decodeStoredGroupState(group);
	const initialSnapshot: ChatGroupStateSnapshot = {
		groupId: group.id,
		status: 'healthy',
		epoch: state.groupContext.epoch.toString(),
		cursor: 0,
		createdAt: Date.now(),
		stateBase64: group.stateBase64
	};
	group.snapshots = [initialSnapshot];

	const welcomeAfter = group.fetchCursor;
	const existingGroup = getChatGroup(group.id);
	if (existingGroup) {
		const outcome = await runGroupOperation(existingGroup.id, async () => {
			const current = getChatGroup(existingGroup.id);
			if (!current) {
				persistGroup(group);
				markWelcomeAccepted(welcome.id, group.id);
				removeSentJoinRequest(group.id);
				markCoordinatorUsed(group.coordinatorKey);
				return { group, adopted: true };
			}

			markWelcomeAccepted(welcome.id, current.id);
			removeSentJoinRequest(current.id);
			markCoordinatorUsed(current.coordinatorKey);

			// Staircase supersededBy: a duplicate/stale Welcome must never roll back a
			// healthy, current group. Removed, poisoned or stuck copies always take
			// the Welcome's fresh state.
			const currentState = decodeStoredGroupState(current);
			const currentEpoch = currentState.groupContext.epoch;
			const healthyCurrent =
				!isChatGroupRemoved(current) &&
				!isChatGroupPoisoned(current) &&
				!current.staleMark &&
				current.firstUnopenedCursor === undefined &&
				!current.skippedSiblingCommit &&
				current.branch?.kind !== 'dead';
			// Keep local on strictly older Welcomes or an identical lineage at the same
			// epoch. An equal-epoch Welcome on a diverged branch is a bridge, not a duplicate.
			const superseded =
				state.groupContext.epoch < currentEpoch ||
				(state.groupContext.epoch === currentEpoch &&
					stateFingerprint(state) === stateFingerprint(currentState));
			if (healthyCurrent && superseded) {
				return { group: current, adopted: false };
			}

			const next: StoredChatGroup = {
				...group,
				createdAt: current.createdAt,
				messages: current.messages,
				syncIssues: current.syncIssues,
				joinEpoch: current.joinEpoch > 0n ? current.joinEpoch : group.joinEpoch,
				lastCursor: welcomeAfter,
				fetchCursor: welcomeAfter,
				status: 'active',
				removedAtCursor: undefined,
				poisonedAtCursor: undefined,
				staleMark: undefined,
				lineCursor: undefined,
				firstUnopenedCursor: undefined,
				healedCursor: undefined,
				skippedSiblingCommit: undefined,
				branch: undefined,
				commitPoint: undefined,
				forkDecision: undefined,
				appliedDocument: undefined,
				// Retire old-branch snapshots: a later catch-up must not replay them
				// over the branch the Welcome just joined (same rule as repairChatGroup).
				snapshots: [initialSnapshot]
			};
			// Persist stateBytes and fetchCursor together: putGroup's normal max-clamp
			// would otherwise keep an old higher fetchCursor with new state bytes.
			await replaceGroup(current.id, next, { rebaseStateCursor: true });
			return { group: next, adopted: true };
		});

		void pruneConsumedKeyPackagesForActiveGroups();
		if (outcome.adopted) {
			// Publish the healed state to multi-device siblings so they can revive
			// without each accepting the same Welcome (fastForwardGroup rejoins).
			onGroupStateAdvance(outcome.group.id);
			void advanceNativeCursor(outcome.group.id, groupFetchWatermark(outcome.group));
			void recoverWelcomeMessageGap(
				outcome.group.id,
				outcome.group.coordinatorKey,
				welcomeAfter
			).catch(() => {});
		}
		return getChatGroup(group.id) ?? outcome.group;
	}

	persistGroup(group);
	markCoordinatorUsed(group.coordinatorKey);
	markWelcomeAccepted(welcome.id, group.id);
	removeSentJoinRequest(group.id);
	void pruneConsumedKeyPackagesForActiveGroups();

	// spec multi-device §10: a freshly-joined group (via Welcome) must reach
	// siblings so they can seed the shared leaf. Fire-and-forget; a no-op when
	// multi-device is disabled. (Group creation fires the same hook itself.)
	onGroupStateAdvance(group.id);

	return group;
}

/** Re-offer messages from just before the Welcome's Commit after a re-invite
 *  mend. Messages skipped while this copy was stuck are not durable, so ingest's
 *  persisted-cursor dedupe reprocesses them on the adopted state. Runs outside
 *  the group lock (ingestIncomingChatGroupMessages takes it itself). */
async function recoverWelcomeMessageGap(
	groupId: string,
	coordinatorKey: string,
	after: number
): Promise<void> {
	const account = requireActiveAccount('You must be logged in to catch up group messages');
	const current = getChatGroup(groupId);
	if (!current || isChatGroupRemoved(current) || isChatGroupPoisoned(current)) return;
	const gid = getChatGroupGid(current);
	const messages = await withCoordinatorClient(account, coordinatorKey, (client) =>
		fetchGroupMessagesPages(client, {
			groups: [{ gid, after: after > 0 ? after : undefined }]
		})
	);
	if (messages.length === 0) return;
	await ingestIncomingChatGroupMessages(groupId, messages);
}

export interface ChatGroupInviteFailure {
	identifier: string;
	error: string;
}

export interface ChatGroupInviteResult {
	group: StoredChatGroup;
	failures: ChatGroupInviteFailure[];
	/** Normalized target pubkeys filtered out by `stillWanted` (already answered
	 *  since the request was sent) — no commit or key consumption was made for them. */
	skipped?: string[];
}

export interface ChatGroupInviteTarget {
	/** What kp_take consumes: a key package ref or a stable pubkey. */
	identifier: string;
	/** The identity the consumed package MUST belong to (fork-MR scenario K).
	 *  Callers know it — it is the owner shown alongside the ref in the listing
	 *  or join request they picked it from. */
	expectedStablePubkey: string;
	/** Tried when consuming `identifier` returns no key package (e.g. a request's
	 *  last-resort ref was rotated away by a newer publication). */
	fallbackIdentifier?: string;
}

/**
 * Key packages one invite consumes at a time. One Commit still covers the whole
 * batch, but a large backlog must not open hundreds of coordinator requests at once.
 */
const KEY_PACKAGE_CONSUME_CONCURRENCY = 8;

/** Held public key packages from consumed join requests (Staircase holdKeyPackage):
 *  a retry after a rolled-back/lost-race Commit reuses the package its first attempt
 *  took instead of burning another and rotating the target's leaf keys again.
 *  Public material only — admin devices never hold the private half. */
const HELD_INVITE_KEY_PACKAGE_TTL_MS = 5 * 60 * 1000;
const HELD_INVITE_KEY_PACKAGE_MAX = 64;
const heldInviteKeyPackages = new Map<
	string,
	{ expiresAt: number; keyPackage: KeyPackage; keyPackageReference: string }
>();

function getHeldInviteKeyPackage(cacheKey: string) {
	const entry = heldInviteKeyPackages.get(cacheKey);
	if (!entry) return undefined;
	if (entry.expiresAt <= Date.now()) {
		heldInviteKeyPackages.delete(cacheKey);
		return undefined;
	}
	return entry;
}

function putHeldInviteKeyPackage(
	cacheKey: string,
	value: { keyPackage: KeyPackage; keyPackageReference: string }
): void {
	heldInviteKeyPackages.delete(cacheKey);
	heldInviteKeyPackages.set(cacheKey, {
		...value,
		expiresAt: Date.now() + HELD_INVITE_KEY_PACKAGE_TTL_MS
	});
	while (heldInviteKeyPackages.size > HELD_INVITE_KEY_PACKAGE_MAX) {
		const oldest = heldInviteKeyPackages.keys().next().value;
		if (oldest === undefined) break;
		heldInviteKeyPackages.delete(oldest);
	}
}

export async function inviteChatGroupMembers(input: {
	groupId: string;
	targets: ChatGroupInviteTarget[];
	/** Re-add existing members in the same Commit (Remove + Add) instead of refusing them. */
	replaceExisting?: boolean;
	/** A repair re-add of an existing member: never greeted as a newcomer. */
	skipGreeting?: boolean;
	/** Re-checked AFTER catch-up under the group lock, before any key package is
	 *  consumed (Staircase epochOperation stillWanted). Returning false skips the
	 *  target (e.g. another admin or device already let them in since request.at). */
	stillWanted?: (targetStablePubkey: string) => boolean | Promise<boolean>;
}): Promise<ChatGroupInviteResult> {
	return runOutboundGroupOperation(input.groupId, async () => {
		const account = requireActiveAccount('You must be logged in to invite a member');
		const group = await assertGroupCanPerformOutboundOperation(input.groupId, 'commit');
		assertCanAdministerGroup({
			groupId: group.id,
			metadata: group.metadata,
			stablePubkey: account.pubkey
		});

		const state = decodeStoredGroupState(group);
		const failures: ChatGroupInviteFailure[] = [];
		const skippedTargets: string[] = [];
		const seenSkipped = new Set<string>();
		const wantedTargets: ChatGroupInviteTarget[] = [];
		const seenWanted = new Set<string>();
		for (const target of input.targets) {
			const expected = normalizePubKey(target.expectedStablePubkey);
			if (seenWanted.has(expected)) continue;
			if (input.stillWanted && !(await input.stillWanted(expected))) {
				if (!seenSkipped.has(expected)) {
					seenSkipped.add(expected);
					skippedTargets.push(expected);
				}
				continue;
			}
			seenWanted.add(expected);
			wantedTargets.push(target);
		}
		const withSkipped = (result: ChatGroupInviteResult): ChatGroupInviteResult =>
			skippedTargets.length > 0 ? { ...result, skipped: skippedTargets } : result;

		const targets: Array<{
			targetStablePubkey: string;
			keyPackageReference: string;
			keyPackage: KeyPackage;
			replaceLeafIndex?: number;
		}> = [];

		// Consume in bounded batches: each call targets a distinct identity, so there
		// is no contention, and failures are collected per identifier so one
		// unreachable member can't abort the batch.
		const consumeTarget = async (target: ChatGroupInviteTarget) => {
			const identifier = target.identifier.trim();
			if (!identifier) {
				failures.push({
					identifier: target.identifier,
					error:
						'This person has no reachable key package on this coordinator. Ask them to publish one and try again.'
				});
				return;
			}
			const expectedPk = normalizePubKey(target.expectedStablePubkey);
			const cacheKey = `${group.id}:${group.coordinatorKey}:${expectedPk}:${identifier}`;
			try {
				let resolved: { keyPackage: KeyPackage; keyPackageReference: string } | undefined =
					target.fallbackIdentifier ? getHeldInviteKeyPackage(cacheKey) : undefined;
				if (!resolved) {
					let consumeResult = await withCoordinatorClient(account, group.coordinatorKey, (client) =>
						client.ConsumeKeyPackage({ id: identifier })
					);
					if (!consumeResult.keyPackage && target.fallbackIdentifier) {
						consumeResult = await withCoordinatorClient(account, group.coordinatorKey, (client) =>
							client.ConsumeKeyPackage({ id: target.fallbackIdentifier! })
						);
					}
					if (!consumeResult.keyPackage) {
						throw new Error(
							'This person has no reachable key package on this coordinator. Ask them to publish one and try again.'
						);
					}
					// Fork-MR scenario K: the coordinator may hand out another DEVICE's
					// package for this slot (fine — same identity, the welcome is per
					// identity) but never another IDENTITY's. Cross-checked strictly.
					const consumedPk = normalizePubKey(consumeResult.keyPackage.pk);
					if (consumedPk !== expectedPk) {
						throw new Error(
							'The coordinator returned a key package for a different identity. Refresh their packages and try again.'
						);
					}
					const memberKeyPackage = await parseConsumedPublishedKeyPackage({
						stablePubkey: consumedPk,
						publicationEvent: consumeResult.keyPackage.event
					});
					resolved = {
						keyPackage: memberKeyPackage,
						keyPackageReference: consumeResult.keyPackage.kp_ref
					};
					if (target.fallbackIdentifier) putHeldInviteKeyPackage(cacheKey, resolved);
				}

				const targetStablePubkey = expectedPk;
				const existingLeafIndex = findMemberLeafIndexByStablePubkey(state, targetStablePubkey);
				if (existingLeafIndex >= 0) {
					if (!input.replaceExisting) {
						throw new Error(
							'This identity is already a group member. Reinvites are not supported.'
						);
					}
					if (targetStablePubkey === normalizePubKey(account.pubkey)) {
						throw new SelfRemovalNotSupportedError(group.id);
					}
				}
				targets.push({
					targetStablePubkey,
					keyPackageReference: resolved.keyPackageReference,
					keyPackage: resolved.keyPackage,
					...(existingLeafIndex >= 0 ? { replaceLeafIndex: existingLeafIndex } : {})
				});
			} catch (error) {
				failures.push({
					identifier: target.identifier,
					error: error instanceof Error ? error.message : 'Failed to invite member'
				});
			}
		};
		for (let index = 0; index < wantedTargets.length; index += KEY_PACKAGE_CONSUME_CONCURRENCY) {
			await Promise.all(
				wantedTargets.slice(index, index + KEY_PACKAGE_CONSUME_CONCURRENCY).map(consumeTarget)
			);
		}

		void queryClient.invalidateQueries({
			queryKey: chatQueryKeys.availableKeyPackages(account.pubkey, group.coordinatorKey)
		});

		// Dedupe by stable pubkey: a duplicated key package would make the
		// proposal list invalid (RFC 9420 §12.2). First occurrence wins.
		const seenStablePubkeys = new Set<string>();
		const uniqueTargets = targets.filter((target) => {
			if (seenStablePubkeys.has(target.targetStablePubkey)) return false;
			seenStablePubkeys.add(target.targetStablePubkey);
			return true;
		});

		if (uniqueTargets.length === 0) {
			return withSkipped({ group, failures });
		}

		const removedLeafIndices = uniqueTargets
			.map((target) => target.replaceLeafIndex)
			.filter((leaf): leaf is number => leaf !== undefined);
		const commitResult =
			removedLeafIndices.length > 0
				? await replaceMembersInGroup({
						state,
						removedLeafIndices,
						memberKeyPackages: uniqueTargets.map((target) => target.keyPackage),
						leafNodePatch: cachedOwnLeafProofPatch(state, normalizePubKey(account.pubkey))
					})
				: await addMembersToGroup({
						state,
						memberKeyPackages: uniqueTargets.map((target) => target.keyPackage),
						leafNodePatch: cachedOwnLeafProofPatch(state, normalizePubKey(account.pubkey))
					});

		const sealedAddCommit = await sealForPosting({
			state,
			opaqueMessageBase64: commitResult.commitMessageBase64
		});

		// One Commit + one Welcome covers every added member (RFC 9420
		// §12.4.1); each pending op shares them and finalizes per target via
		// StoreWelcome (finalizePendingEpochOperations matches ops by
		// commitMessageBase64). enqueuePendingEpochOperation pushes the same
		// reference (no clone), so mutating the entries below stamps the stored
		// ops — same trick the single-invite path used to avoid a
		// fragile re-find by commitMessageBase64 (the stored key is the
		// sealed form, not the plaintext commit).
		const welcomeBase64 = encodeWelcomeBase64(commitResult.welcome);
		const addMemberOps: Extract<PendingEpochOperation, { kind: 'add-member' }>[] =
			uniqueTargets.map((target) => {
				const addMemberOp: Extract<PendingEpochOperation, { kind: 'add-member' }> = {
					kind: 'add-member',
					groupId: group.id,
					commitMessageBase64: sealedAddCommit.msg_64,
					targetStablePubkey: target.targetStablePubkey,
					keyPackageReference: target.keyPackageReference,
					welcomeBase64,
					preStateBase64: group.stateBase64
				};
				enqueuePendingEpochOperation(pendingEpochOperations, addMemberOp);
				return addMemberOp;
			});
		await persistCommitIntent(group, commitResult.newState);

		const posted = await postOwnGroupCommit({
			group,
			commitMessageBase64: sealedAddCommit.msg_64,
			post: () =>
				withCoordinatorClientRetry(account, group.coordinatorKey, (client) =>
					client.PostGroupMessage(sealedAddCommit)
				)
		});

		// Stamp the Commit cursor on every pending op so each stored Welcome
		// carries an `after` hint; invitees use it to skip pre-join traffic.
		for (const addMemberOp of addMemberOps) {
			addMemberOp.postedCursor = posted.cursor;
		}

		// The post-intent record carries the payload key for the epoch this Commit
		// left; without it, traffic sequenced just before our add fails to open at
		// the new epoch and marks the group stale.
		const syncBaseGroup = requireChatGroup(group.id);
		const hasCursor = group.fetchCursor > 0;
		const messages = await withCoordinatorClient(account, group.coordinatorKey, (client) =>
			fetchGroupMessagesPages(client, {
				groups: [
					{
						gid: groupIdDecoder.decode(state.groupContext.groupId),
						after: hasCursor ? group.fetchCursor : undefined
					}
				]
			})
		);

		const workingGroup = createWorkingChatGroupSession(syncBaseGroup, commitResult.newState);
		const sync = await syncChatGroupMessages({
			group,
			workingGroup,
			messages,
			pendingEpochOperations,
			coordinatorClient: getCoordinatorClient(account, group.coordinatorKey),
			localStablePubkey: normalizePubKey(account.pubkey),
			mdActive: isMultiDeviceActive(normalizePubKey(account.pubkey))
		});

		const inviteSystemMessages = createSystemMessagesFromStateChange({
			cursor: posted.cursor,
			createdAt: posted.at,
			oldState: state,
			newState: commitResult.newState,
			oldMetadata: toPersistedGroupMetadata(getCordnGroupMetadataExtension(state)),
			newMetadata: getCordnGroupMetadataExtension(commitResult.newState),
			committerPubkey: normalizePubKey(account.pubkey),
			readdedTargets: uniqueTargets
				.filter((target) => target.replaceLeafIndex !== undefined)
				.map((target) => target.targetStablePubkey)
		});
		for (const systemMessage of inviteSystemMessages) {
			sync.workingGroup.messages.push(systemMessage);
		}

		const nextGroup = buildPersistedChatGroup({
			group: syncBaseGroup,
			workingGroup: sync.workingGroup,
			encodeState,
			metadata: toPersistedGroupMetadata(sync.workingGroup.metadata)
		});
		Object.assign(
			nextGroup,
			await adoptOwnCommitEvidence({
				account,
				group,
				preState: state,
				newState: commitResult.newState,
				newStateBase64: syncBaseGroup.stateBase64,
				posted: { cursor: posted.cursor, msg64: sealedAddCommit.msg_64 },
				// The sync pass above already fetched this exact post window.
				fetchedMessages: messages
			})
		);

		// Create tentative snapshot for the new epoch
		const tentativeSnapshot = createOutboundTentativeSnapshot({
			groupId: group.id,
			stateBase64: nextGroup.stateBase64,
			fetchCursor: nextGroup.fetchCursor,
			newEpoch: commitResult.newState.groupContext.epoch,
			triggerCursor: posted.cursor
		});
		nextGroup.snapshots = replaceTentativeSnapshot(nextGroup.snapshots, tentativeSnapshot);

		replaceGroup(group.id, nextGroup);
		if (
			!input.skipGreeting &&
			uniqueTargets.some((target) => target.replaceLeafIndex === undefined)
		) {
			// Fire-and-forget: a greeting that cannot be queued must not fail the invite.
			void greetNewMembers(nextGroup.id, nextGroup.metadata?.name ?? '').catch(() => {});
		}
		return withSkipped({
			group: nextGroup,
			failures
		});
	});
}

export async function inviteChatGroupMember(input: {
	groupId: string;
	identifier: string;
	expectedStablePubkey: string;
	replaceExisting?: boolean;
	skipGreeting?: boolean;
}): Promise<StoredChatGroup> {
	const result = await inviteChatGroupMembers({
		groupId: input.groupId,
		targets: [{ identifier: input.identifier, expectedStablePubkey: input.expectedStablePubkey }],
		replaceExisting: input.replaceExisting,
		skipGreeting: input.skipGreeting
	});
	if (result.failures.length > 0) {
		throw new Error(result.failures[0].error);
	}
	return result.group;
}

/** Normalized member pubkeys without per-member isAdmin/isSelf objects — for
 *  list rows and profile-hint lists that only need the roster. */
export function listChatGroupMemberPubkeys(groupId: string): string[] {
	const group = getChatGroup(groupId);
	if (!group) return [];
	return groupFacts(group)
		.members.map((member) => normalizePubKey(member.stablePubkey))
		.filter((pubkey): pubkey is string => Boolean(pubkey));
}

export function listChatGroupMembers(
	groupId: string,
	activePubkey?: string
): Array<{
	leafIndex: number;
	stablePubkey: string;
	isAdmin: boolean;
	isSelf: boolean;
}> {
	const group = requireChatGroup(groupId);
	const normalizedActivePubkey = activePubkey ? normalizePubKey(activePubkey) : '';
	const adminPubkeys = group.metadata?.adminPubkeys;
	// No admin list (or empty) means everyone is an admin. Build the normalized
	// set once instead of re-normalizing the whole list per member.
	const adminSet = adminPubkeys?.length
		? new SvelteSet(adminPubkeys.map(safeNormalizePubKey).filter(Boolean))
		: null;
	// The roster is state-pure and cached per state (groupFacts); isAdmin/isSelf
	// depend on mutable metadata and the caller, so they map per call.
	return groupFacts(group).members.map((member) => {
		const normalizedMember = normalizePubKey(member.stablePubkey);
		return {
			...member,
			isAdmin: !adminSet || adminSet.has(normalizedMember),
			isSelf: normalizedActivePubkey ? normalizedMember === normalizedActivePubkey : false
		};
	});
}

export async function removeChatGroupMember(input: {
	groupId: string;
	targetStablePubkey: string;
}): Promise<StoredChatGroup> {
	return runOutboundGroupOperation(input.groupId, async () => {
		const account = requireActiveAccount('You must be logged in to remove a member');
		const group = await assertGroupCanPerformOutboundOperation(input.groupId, 'commit');
		assertCanAdministerGroup({
			groupId: group.id,
			metadata: group.metadata,
			stablePubkey: account.pubkey
		});

		const targetPubkey = normalizePubKey(input.targetStablePubkey);
		if (targetPubkey === normalizePubKey(account.pubkey)) {
			throw new SelfRemovalNotSupportedError(group.id);
		}

		const state = decodeStoredGroupState(group);
		const removedLeafIndex = findMemberLeafIndexByStablePubkey(state, targetPubkey);
		if (removedLeafIndex < 0) {
			throw new Error('Member not found in group');
		}

		// Removing an admin drops their admin role in the same Commit (never on a
		// repair re-add). Empty adminPubkeys means egalitarian in isGroupAdmin, so
		// never commit an empty list here.
		const currentMetadata = getCordnGroupMetadataExtension(state);
		let nextMetadata: CordnGroupMetadata | undefined;
		if (currentMetadata?.adminPubkeys?.some((pk) => normalizePubKey(pk) === targetPubkey)) {
			const remainingAdmins = [
				...new Set(currentMetadata.adminPubkeys.map((pk) => normalizePubKey(pk)))
			].filter((pk) => pk !== targetPubkey);
			if (remainingAdmins.length === 0) {
				throw new Error('Cannot remove the last admin of the group');
			}
			nextMetadata = { ...currentMetadata, adminPubkeys: remainingAdmins };
		}

		const commitResult = await removeMemberFromGroup({
			state,
			removedLeafIndex,
			nextMetadata,
			leafNodePatch: cachedOwnLeafProofPatch(state, normalizePubKey(account.pubkey))
		});

		const sealedRemoveCommit = await sealForPosting({
			state,
			opaqueMessageBase64: commitResult.commitMessageBase64
		});

		enqueuePendingEpochOperation(pendingEpochOperations, {
			kind: 'remove-member',
			groupId: group.id,
			commitMessageBase64: sealedRemoveCommit.msg_64,
			targetStablePubkey: normalizePubKey(input.targetStablePubkey),
			preStateBase64: group.stateBase64
		});
		// Prevent a stranded pre-reload Welcome for this target firing post-removal.
		dropPendingAddMemberForTarget(
			pendingEpochOperations,
			group.id,
			normalizePubKey(input.targetStablePubkey)
		);
		await persistCommitIntent(group, commitResult.newState);

		const posted = await postOwnGroupCommit({
			group,
			commitMessageBase64: sealedRemoveCommit.msg_64,
			post: () =>
				withCoordinatorClientRetry(account, group.coordinatorKey, (client) =>
					client.PostGroupMessage(sealedRemoveCommit)
				)
		});

		const removeWorkingGroup = createWorkingChatGroupSession(
			{
				...requireChatGroup(group.id),
				metadata:
					toPersistedGroupMetadata(getCordnGroupMetadataExtension(commitResult.newState)) ??
					group.metadata
			},
			commitResult.newState
		);

		const removeSystemMessages = createSystemMessagesFromStateChange({
			cursor: posted.cursor,
			createdAt: posted.at,
			oldState: state,
			newState: commitResult.newState,
			oldMetadata: toPersistedGroupMetadata(getCordnGroupMetadataExtension(state)),
			newMetadata: getCordnGroupMetadataExtension(commitResult.newState),
			committerPubkey: normalizePubKey(account.pubkey)
		});
		for (const systemMessage of removeSystemMessages) {
			removeWorkingGroup.messages.push(systemMessage);
		}

		const nextGroup = buildPersistedChatGroup({
			group,
			workingGroup: removeWorkingGroup,
			encodeState,
			metadata:
				toPersistedGroupMetadata(getCordnGroupMetadataExtension(commitResult.newState)) ??
				group.metadata
		});
		Object.assign(
			nextGroup,
			await adoptOwnCommitEvidence({
				account,
				group,
				preState: state,
				newState: commitResult.newState,
				newStateBase64: nextGroup.stateBase64,
				posted: { cursor: posted.cursor, msg64: sealedRemoveCommit.msg_64 }
			})
		);

		// Create tentative snapshot for the new epoch
		const tentativeSnapshot = createOutboundTentativeSnapshot({
			groupId: group.id,
			stateBase64: nextGroup.stateBase64,
			fetchCursor: nextGroup.fetchCursor,
			newEpoch: commitResult.newState.groupContext.epoch,
			triggerCursor: posted.cursor
		});
		nextGroup.snapshots = replaceTentativeSnapshot(nextGroup.snapshots, tentativeSnapshot);

		replaceGroup(group.id, nextGroup);
		return nextGroup;
	});
}

export async function updateChatGroupMetadata(input: {
	groupId: string;
	name: string;
	description?: string;
	icon?: string;
	imageUrl?: string;
	adminPubkeys?: string[];
}): Promise<StoredChatGroup> {
	return runOutboundGroupOperation(input.groupId, async () => {
		const account = requireActiveAccount('You must be logged in to update group metadata');
		const group = await assertGroupCanPerformOutboundOperation(input.groupId, 'commit');
		assertCanAdministerGroup({
			groupId: group.id,
			metadata: group.metadata,
			stablePubkey: account.pubkey
		});

		const metadata: GroupMetadataInput = {
			name: input.name.trim(),
			description: input.description,
			icon: input.icon,
			imageUrl: input.imageUrl,
			adminPubkeys: input.adminPubkeys
		};
		const state = decodeStoredGroupState(group);
		const commitResult = await updateGroupMetadataExtension({
			state,
			metadata,
			leafNodePatch: cachedOwnLeafProofPatch(state, normalizePubKey(account.pubkey))
		});

		const sealedMetadataCommit = await sealForPosting({
			state,
			opaqueMessageBase64: commitResult.commitMessageBase64
		});

		enqueuePendingEpochOperation(pendingEpochOperations, {
			kind: 'update-group-metadata',
			groupId: group.id,
			commitMessageBase64: sealedMetadataCommit.msg_64,
			preStateBase64: group.stateBase64
		});
		await persistCommitIntent(group, commitResult.newState);

		const posted = await postOwnGroupCommit({
			group,
			commitMessageBase64: sealedMetadataCommit.msg_64,
			post: () =>
				withCoordinatorClientRetry(account, group.coordinatorKey, (client) =>
					client.PostGroupMessage(sealedMetadataCommit)
				)
		});

		const metadataWorkingGroup = createWorkingChatGroupSession(
			{
				...requireChatGroup(group.id),
				metadata:
					toPersistedGroupMetadata(getCordnGroupMetadataExtension(commitResult.newState)) ??
					metadata
			},
			commitResult.newState
		);

		const metadataSystemMessages = createSystemMessagesFromStateChange({
			cursor: posted.cursor,
			createdAt: posted.at,
			oldState: state,
			newState: commitResult.newState,
			oldMetadata: toPersistedGroupMetadata(getCordnGroupMetadataExtension(state)),
			newMetadata: getCordnGroupMetadataExtension(commitResult.newState),
			committerPubkey: normalizePubKey(account.pubkey)
		});
		for (const systemMessage of metadataSystemMessages) {
			metadataWorkingGroup.messages.push(systemMessage);
		}

		const nextGroup = buildPersistedChatGroup({
			group,
			workingGroup: metadataWorkingGroup,
			encodeState,
			metadata:
				toPersistedGroupMetadata(getCordnGroupMetadataExtension(commitResult.newState)) ?? metadata
		});
		Object.assign(
			nextGroup,
			await adoptOwnCommitEvidence({
				account,
				group,
				preState: state,
				newState: commitResult.newState,
				newStateBase64: nextGroup.stateBase64,
				posted: { cursor: posted.cursor, msg64: sealedMetadataCommit.msg_64 }
			})
		);

		// Create tentative snapshot for the new epoch
		const tentativeSnapshot = createOutboundTentativeSnapshot({
			groupId: group.id,
			stateBase64: nextGroup.stateBase64,
			fetchCursor: nextGroup.fetchCursor,
			newEpoch: commitResult.newState.groupContext.epoch,
			triggerCursor: posted.cursor
		});
		nextGroup.snapshots = replaceTentativeSnapshot(nextGroup.snapshots, tentativeSnapshot);

		replaceGroup(group.id, nextGroup);
		return nextGroup;
	});
}

export function listChatGroupMessages(groupId: string): StoredChatMessage[] {
	// Stable, unsorted view of the store array (ingest pushes in cursor order).
	// No per-call copy+sort: this sits in hot deriveds and is called per outbox
	// entry per drain, and every consumer is order-independent (display re-sorts
	// by createdAt+id, scans are folds/maxes).
	return getChatGroup(groupId)?.messages ?? [];
}

export function listChatGroupSyncIssues(groupId: string): StoredChatSyncIssue[] {
	// Deduped by cursor: duplicate cursor keys crash the info page's keyed {#each}.
	const group = getChatGroup(groupId);
	return group ? dedupeSyncIssues(group.syncIssues) : [];
}

export function clearChatGroupSyncIssues(groupId: string): void {
	const group = getChatGroup(groupId);
	if (!group || group.syncIssues.length === 0) return;
	replaceGroup(groupId, { ...group, syncIssues: [] });
}

/** What this device could not open, and what that evidence means — the single
 *  source for the header, the info page and the heal gate. */
export function getChatGroupUnopened(groupId: string): {
	cursor: number | undefined;
	verdict: ChatGroupUnopenedVerdict | undefined;
} {
	const group = getChatGroup(groupId);
	if (!group) return { cursor: undefined, verdict: undefined };
	const cursor = chatGroupUnopenedCursor({
		firstUnopenedCursor: group.firstUnopenedCursor,
		dropHorizon: unrecoveredDropHorizon(group),
		staleMarkCursor: group.staleMark?.cursor
	});
	return {
		cursor,
		verdict: classifyChatGroupUnopened({
			poisoned: isChatGroupPoisoned(group),
			firstUnopenedCursor: cursor,
			durableFrontier: group.firstUnopenedCursor,
			adoptedCursor: group.appliedDocument?.cursor,
			stateBehind: group.staleMark !== undefined || group.skippedSiblingCommit !== undefined,
			lineCursor: group.lineCursor
		})
	};
}

/** Actionable list-level attention from the same verdict ChatHeader warns on, never raw syncIssues. */
export function getChatGroupAttention(group: StoredChatGroup): ChatGroupAttentionKind | undefined {
	const unopened = getChatGroupUnopened(group.id);
	return classifyChatGroupAttention({
		removed: isChatGroupRemoved(group),
		verdict: unopened.verdict,
		skippedSiblingCommit: group.skippedSiblingCommit
	});
}

/**
 * Heal stranded history: move the mark to the current cursor and retire the
 * evidence for good, so a failure that happens again from here on re-raises it
 * on its own.
 *
 * Only for `foreign-keys` — another member's message opened at this epoch, so
 * the group moved on and only the old payloads are stranded. Healing clears the
 * evidence the send and document-publish gates read, so a device that may be
 * behind (`behind`, `catch-up`, `poisoned`, or one still waiting on a sibling
 * Commit) must repair, never heal.
 */
export function healChatGroupUnopened(groupId: string): boolean {
	const group = getChatGroup(groupId);
	if (
		!group ||
		group.skippedSiblingCommit !== undefined ||
		getChatGroupUnopened(groupId).verdict !== 'foreign-keys'
	) {
		return false;
	}
	replaceGroup(groupId, {
		...group,
		// fetchCursor, never lastCursor: fetchCursor is clamped below a payload
		// still held for retry after a group-document fast-forward, lastCursor is not.
		healedCursor: Math.max(group.healedCursor ?? 0, group.fetchCursor),
		syncIssues: [],
		staleMark: undefined,
		firstUnopenedCursor: undefined
	});
	return true;
}

async function applyIncomingChatGroupMessages(
	group: StoredChatGroup,
	messages: Array<{
		cursor: number;
		createdAt: number;
		opaqueMessageBase64: string;
	}>
): Promise<{
	group: StoredChatGroup;
	received: StoredChatMessage[];
	issues: StoredChatSyncIssue[];
	poisoned: boolean;
}> {
	const account = requireActiveAccount('You must be logged in to process group messages');
	assertChatGroupIsActive(group);
	const state = decodeStoredGroupState(group);
	const coordinatorClient = getCoordinatorClient(account, group.coordinatorKey);
	const workingGroup = createWorkingChatGroupSession(group, state);
	const mdActive = isMultiDeviceActive(normalizePubKey(account.pubkey));

	// Dropped-message recovery (the "disappearing messages" class): the pre-fix
	// pipeline advanced the fetch cursor past messages it could not open — the
	// coordinator never resends past a cursor, so they were gone. The drop
	// records carry the lost cursors and the former-epoch keys open most of
	// them now: fetch once from the oldest such cursor and fold into this pass
	// (seen-cursor dedupe makes the overlap free). ponytail: the fetch is
	// unbounded between horizon and now — the issues are capped at 50 recent,
	// so the window is bounded in practice.
	let ingestMessages = messages;
	const recoveryAfter = unrecoveredDropHorizon(group);
	let recoveryFetched = false;
	if (recoveryAfter !== undefined) {
		const gid = groupIdDecoder.decode(state.groupContext.groupId);
		try {
			const recoveredPages = await withCoordinatorClientRetry(
				account,
				group.coordinatorKey,
				(client) => fetchGroupMessagesPages(client, { groups: [{ gid, after: recoveryAfter - 1 }] })
			);
			const cursors = new Set(ingestMessages.map((message) => message.cursor));
			ingestMessages = [
				...ingestMessages,
				...recoveredPages.filter((message) => message.gid === gid && !cursors.has(message.cursor))
			].sort((a, b) => a.cursor - b.cursor);
			recoveryFetched = true;
		} catch {
			// Best-effort: the issues stay unrecovered and the next pass retries.
		}
	}

	const statusBeforeIngest = group.status;
	const sync = await syncChatGroupMessages({
		group,
		workingGroup,
		messages: ingestMessages,
		pendingEpochOperations,
		coordinatorClient,
		localStablePubkey: normalizePubKey(account.pubkey),
		mdActive
	});
	assertCoordinatorOperationActive(account);
	if (recoveryFetched) {
		// The pass ran over the window: the messages arrived and either opened or
		// were proven unopenable — record it so the fetch never repeats. Only on
		// a SUCCESSFUL fetch: an unreachable coordinator must retry next pass.
		workingGroup.syncIssues = markDropIssuesRecovered(workingGroup.syncIssues);
	}

	// The ingest awaited network/decrypt work; a delete (or a different group
	// reusing the id after delete+rejoin) that won the race must not be undone by
	// writing this group back, nor record issues/repairs for it.
	const liveGroup = getChatGroup(group.id);
	if (!liveGroup || liveGroup !== group) {
		return { group, received: [], issues: [], poisoned: false };
	}

	const nextGroup = buildPersistedChatGroup({
		group,
		workingGroup,
		encodeState,
		metadata: toPersistedGroupMetadata(workingGroup.metadata)
	});

	// Track snapshots for MLS state health
	const oldEpoch = state.groupContext.epoch;
	const newEpoch = workingGroup.state.groupContext.epoch;
	const epochChanged = oldEpoch !== newEpoch;

	let updatedSnapshots = nextGroup.snapshots;

	if (epochChanged) {
		// Epoch changed - create tentative snapshot
		const newSnapshot: ChatGroupStateSnapshot = {
			groupId: group.id,
			status: 'tentative',
			epoch: newEpoch.toString(),
			cursor: workingGroup.fetchCursor,
			createdAt: Date.now(),
			stateBase64: nextGroup.stateBase64,
			triggerCursor: ingestMessages[ingestMessages.length - 1]?.cursor
		};
		updatedSnapshots = replaceTentativeSnapshot(updatedSnapshots, newSnapshot);
	} else if (sync.received.length > 0) {
		// Successfully decrypted messages in same epoch - promote tentative if present
		const hasTentative = updatedSnapshots.some((s) => s.status === 'tentative');
		if (hasTentative) {
			updatedSnapshots = promoteTentativeSnapshot(updatedSnapshots);
		}
	}

	nextGroup.snapshots = updatedSnapshots;

	replaceGroup(group.id, nextGroup);
	if (mdActive && statusBeforeIngest !== 'removed' && nextGroup.status === 'removed') {
		noteMultiDeviceSelfRemoval(group.id);
	}

	// Multi-device ratchet-divergence detection (spec §10): a stale-generation
	// failure on the live delivery path means a sibling's ratchet is behind
	// ours — its messages will keep failing here until it resyncs. Repair from
	// THIS device (it holds the advanced ratchet) via an epoch-advancing
	// self-update Commit. Only OUR OWN leaf's collision qualifies (fork-MR
	// scenario I): another account's devices colliding is theirs to settle, and
	// a repair from here would only add a commit for everyone. An unattributed
	// failure is not evidence of our own leaf. The §8.5 chained catch-up replay
	// bypasses this function (it calls ingestChatGroupMessages directly on a
	// working group), so expected catch-up noise never triggers repairs.
	const ownLeafIndex = state.privatePath?.leafIndex;
	if (
		mdActive &&
		ownLeafIndex !== undefined &&
		sync.issues.some((issue) => staleGenerationLeafIndex(issue.detail) === ownLeafIndex)
	) {
		scheduleSharedLeafRatchetRepair(group.id, state.groupContext.epoch.toString());
	}

	// Multi-device re-publish is NOT fired on ingestion. Own-Commit republish
	// fires unconditionally at the end of `runOutboundGroupOperation` (the
	// invite/remove/metadata chokepoint), before the self-echo reaches ingestion
	// — see `runOutboundGroupOperation` above. The read-path divergence diff is
	// the backstop.

	// If ingestion poisoned the group, throw so the caller aborts
	if (sync.ingestion.poisoned) {
		throw new Error('Group became poisoned during message ingestion');
	}

	return {
		group: nextGroup,
		received: sync.received,
		issues: sync.issues,
		poisoned: sync.ingestion.poisoned
	};
}

export async function ingestIncomingChatGroupMessages(
	groupId: string,
	messages: Array<{
		cursor: number;
		createdAt: number;
		opaqueMessageBase64: string;
	}>
): Promise<{
	group: StoredChatGroup;
	received: StoredChatMessage[];
	issues: StoredChatSyncIssue[];
}> {
	// The background-sidecar drain (cold start from a notification tap) can reach
	// here before the groups store has hydrated from storage — requireChatGroup
	// would throw and the drained rows are already consumed natively (silent
	// loss, recovered only via a coordinator backlog fetch). Every other entry
	// gates on this idempotent load; awaiting it is free once hydrated.
	await ensureGroupsLoaded();
	if (messages.length === 0) {
		const group = requireChatGroup(groupId);
		return { group, received: [], issues: [] };
	}

	const account = requireActiveAccount('You must be logged in to process group messages');
	return runGroupOperation(groupId, async () => {
		assertCoordinatorOperationActive(account);
		const group = requireChatGroup(groupId);
		return applyIncomingChatGroupMessages(group, messages);
	});
}

export async function sendChatGroupMessage(input: {
	groupId: string;
	content: string;
	tags?: string[][];
	replyTo?: ChatMessageReplyTarget;
	reactionTo?: MessageTarget;
	editTo?: MessageTarget;
	deleteTo?: MessageTarget;
	pinTo?: MessageTarget;
	pinOp?: PinOp;
	/** Kind-1068 poll send (question in `content`; tags built from the draft). */
	poll?: PollDraft;
	/** Kind-1018 poll response: complete option-id selection for the poll. */
	voteTo?: { target: MessageTarget; optionIds: string[] };
	/** Explicit kind for outbox replays of an already-resolved intent. */
	kind?: number;
	/** Outbox entries stamp their `client` tag at enqueue time so a queued message
	 *  keeps the client version and preference it was queued with. */
	clientTagApplied?: boolean;
	/** Pre-derived media key (base64) for messages carrying an imeta tag.
	 *  sendChatMediaMessage derives once at the encryption epoch and threads it
	 *  through so the stashed key matches the ciphertext even if the group state
	 *  moved on. Other callers omit it and the key is derived here as before. */
	mediaKeyBase64?: string;
	/** Frozen event timestamp (unix seconds) so retries of the same intent
	 *  derive the SAME event id: each attempt still seals against the group's
	 *  current MLS state (epoch changes stay a no-op), but the id no longer
	 *  rotates per attempt — whichever attempt lands is confirmed by id
	 *  everywhere (ingestion's seenMessageIds, the outbox's confirmation, the
	 *  optimistic-bubble hide). Omitted by direct callers → minted at send
	 *  time, exactly as before. */
	eventCreatedAt?: number;
	/** Awaited after the intent is MLS-sealed (event id known) and BEFORE the
	 *  coordinator post. The offline outbox persists the event id here so an
	 *  ambiguous outcome (timeout / app closed mid-post) can be resolved by
	 *  checking the backlog before any retry — msg_post has no server dedup. */
	onSealed?: (eventId: string) => Promise<void>;
}): Promise<StoredChatMessage> {
	return runGroupOperation(input.groupId, async () => {
		const account = requireActiveAccount('You must be logged in to send a message');
		const group = await prepareGroupForApplicationMessage(input.groupId);

		const outboundShape = resolveOutboundMessage(input);
		// A media attachment (NIP-92 imeta) makes text optional: a media-only
		// message is a valid sealed payload carrying the encrypted-media reference
		// and no body, so don't reject it as "content required".
		const hasMediaAttachment = outboundShape.tags.some((tag) => tag[0] === 'imeta');
		if (
			!outboundShape.content &&
			!hasMediaAttachment &&
			!input.deleteTo &&
			!input.pinTo &&
			!input.voteTo &&
			// Calendar descriptions and NIP-53 call announcements may be empty.
			!isCalendarSendKind(outboundShape.kind) &&
			outboundShape.kind !== ChatKinds.Call
		) {
			throw new Error('Message content is required');
		}

		const state = decodeStoredGroupState(group);
		// A custom emoji blob is sealed under the epoch it was prepared at. If a
		// catch-up moved the epoch between preparation and this seal, the picture
		// can never be opened. Refuse what stands alone instead of posting the
		// shortcode as text: the outbox retries and re-seals under the new epoch.
		// An attachment (imeta) is the message there, so its caption emoji still
		// drop out — sendChatMediaMessage reports those.
		let tags = input.clientTagApplied
			? outboundShape.tags
			: stampClientTag(outboundShape.tags, currentClientTag());
		if (input.mediaKeyBase64 && tags.some((tag) => tag[0] === EMOJI_MEDIA_TAG)) {
			const currentKey = bytesToBase64(await deriveMediaKey(state));
			if (input.mediaKeyBase64 !== currentKey && !tags.some((tag) => tag[0] === 'imeta')) {
				throw new Error('The group key changed while the custom emoji was prepared');
			}
			tags = dropStaleEmojiMediaTags(tags, input.mediaKeyBase64, currentKey);
		}
		const outbound = await createApplicationMessageBase64({
			state,
			event: createUnsignedCordnMessageEvent({
				pubkey: normalizePubKey(account.pubkey),
				content: outboundShape.content,
				kind: outboundShape.kind,
				tags,
				createdAt: input.eventCreatedAt
			}),
			authenticatedData: encodeAuthenticatedSender(normalizePubKey(account.pubkey))
		});

		const sealedOutbound = await sealForPosting({
			state,
			opaqueMessageBase64: outbound.opaqueMessageBase64
		});

		// Attempt marker: durable record of "this event id is (about to be) posted"
		// before the RPC leaves. See the offline outbox (chatOutboxQueue.ts).
		if (input.onSealed) {
			await input.onSealed(outbound.event.id);
		}

		const posted = await withCoordinatorClientRetry(account, group.coordinatorKey, (client) =>
			client.PostGroupMessage(sealedOutbound)
		);

		// The server put our message at `posted.cursor`; anything between the
		// pre-send cursor and it was posted by others but never delivered to us
		// (e.g. a keepalive-green zombie subscription). The successful send
		// proves the coordinator is alive, so demand a catch-up sweep right
		// away — ingestion dedups by cursor, so an over-eager trigger is
		// harmless. Dynamic import: chatGroupWatch pulls the browser/Capacitor
		// graph, which must not land in this module's unit tests.
		if (group.fetchCursor > 0 && posted.cursor > group.fetchCursor + 1) {
			void import('./chatGroupWatch.svelte').then((watch) => watch.refreshWatchedGroups());
		}

		const stored: StoredChatMessage = {
			cursor: posted.cursor,
			createdAt: posted.at,
			eventCreatedAt: outbound.event.created_at,
			direction: 'outbound',
			sender: normalizePubKey(account.pubkey),
			id: outbound.event.id,
			kind: outbound.event.kind,
			tags: outbound.event.tags,
			content: outbound.event.content,
			// Use the caller-provided key when present (media sends pin it to the
			// encryption epoch); otherwise derive from the current send state.
			mediaKeyBase64: hasEncryptedMediaTag(outbound.event.tags)
				? (input.mediaKeyBase64 ?? bytesToBase64(await deriveMediaKey(state)))
				: undefined
		};

		const workingGroup = createWorkingChatGroupSession(group, outbound.newState);
		workingGroup.lastCursor = Math.max(workingGroup.lastCursor, posted.cursor);
		workingGroup.messages.push(stored);

		const nextGroup = buildPersistedChatGroup({
			group,
			workingGroup,
			encodeState
		});

		replaceGroup(group.id, nextGroup);
		// Same foreground-window fix as runOutboundGroupOperation: our own just-sent
		// application message sits above the worker's nativeCursor until the next
		// background seed, so a foreground poll would re-stage + push it. Advance
		// to the persisted watermark now. MAX-clamped + no-op off-native.
		void advanceNativeCursor(group.id, groupFetchWatermark(nextGroup));
		return stored;
	});
}

export interface ChatGroupCatchUpResult {
	/** Messages fetched and replayed from the oldest retained state. */
	checked: number;
	/** Cursors that opened in a replay and were not already durable here. */
	recovered: number;
	/** Retained states a replay was attempted from. */
	snapshots: number;
	/** Retained states whose replay threw and could not be checked. */
	failedSnapshots: number;
	fromCursor: number;
}

/**
 * Non-destructive full catch-up (staircase `AccountRuntime.fullCatchUp`):
 * refetch this group from its oldest retained state and replay every retained
 * state, oldest first, on a throwaway working copy. Messages that open in a
 * replay and are not durable here are merged in; the live MLS state, cursors
 * and snapshots are never replaced. This answers "is anything missing that a
 * saved state can open?" without risking a working group, and is the honest
 * tool when the outer seal fails (an `invalid tag` hides the sender's epoch,
 * so a rollback cannot be shown to help beforehand).
 */
export async function runChatGroupCatchUpCheck(groupId: string): Promise<ChatGroupCatchUpResult> {
	return runGroupOperation(groupId, async () => {
		const account = requireActiveAccount('You must be logged in to check this group');
		const group = requireChatGroup(groupId);
		assertChatGroupIsActive(group);
		const snapshots = [...group.snapshots].sort((a, b) => a.cursor - b.cursor);
		if (snapshots.length === 0) {
			return {
				checked: 0,
				recovered: 0,
				snapshots: 0,
				failedSnapshots: 0,
				fromCursor: group.fetchCursor
			};
		}

		const fromCursor = snapshots[0].cursor;
		const gid = groupIdDecoder.decode(decodeStoredGroupState(group).groupContext.groupId);
		const messages = (
			await withCoordinatorClient(account, group.coordinatorKey, (client) =>
				fetchGroupMessagesPages(client, {
					// The contract requires a positive cursor; a snapshot at 0 means
					// "from the start", which is an absent `after`.
					groups: [{ gid, after: fromCursor > 0 ? fromCursor : undefined }]
				})
			)
		)
			.filter((message) => message.gid === gid)
			.map((message) => ({
				cursor: message.cursor,
				createdAt: message.createdAt,
				opaqueMessageBase64: message.opaqueMessageBase64
			}))
			.sort((a, b) => a.cursor - b.cursor);

		const liveCursors = new Set(group.messages.map((message) => message.cursor));
		const opened = new Map<number, StoredChatMessage>();
		let replayed = 0;
		let failedSnapshots = 0;
		for (const snapshot of snapshots) {
			try {
				const state = decodeStoredGroupState({ ...group, stateBase64: snapshot.stateBase64 });
				const working = createWorkingChatGroupSession(group, state);
				// A replay must not inherit the live window's dedupe: only what this
				// state itself can open counts. Persistence is filtered afterwards. A
				// scoped id keeps ingest's hold/rescue globals off the live group.
				working.id = `catch-up:${groupId}:${snapshot.cursor}`;
				working.messages = [];
				working.syncIssues = [];
				working.fetchCursor = snapshot.cursor;
				working.lastCursor = snapshot.cursor;
				working.status = 'active';
				working.staleMark = undefined;
				working.skippedSiblingCommit = undefined;
				const sync = await ingestChatGroupMessages({
					group: working,
					// A snapshot already contains everything through its own cursor.
					messages: messages.filter((message) => message.cursor > snapshot.cursor),
					localStablePubkey: normalizePubKey(account.pubkey),
					mdActive: true,
					previewOnly: true
				});
				for (const message of sync.received) {
					if (!liveCursors.has(message.cursor) && !opened.has(message.cursor)) {
						opened.set(message.cursor, message);
					}
				}
				replayed++;
			} catch (error) {
				// Keep the other snapshots' results; a broken state is itself a finding.
				failedSnapshots++;
				console.warn('[chat-catch-up] snapshot replay failed', {
					groupId,
					snapshotEpoch: snapshot.epoch,
					snapshotCursor: snapshot.cursor,
					error: errorMessage(error)
				});
			}
		}

		let recoveredMessages = [...opened.values()];
		let durableCursors = new Set<number>();
		if (
			recoveredMessages.length > 0 ||
			group.firstUnopenedCursor !== undefined ||
			group.syncIssues.some(isUnrecoveredDropIssue)
		) {
			const storage = await getChatStorage();
			durableCursors = await storage.getPersistedMessageCursors(groupId, [
				...recoveredMessages.map((message) => message.cursor),
				...(group.firstUnopenedCursor !== undefined ? [group.firstUnopenedCursor] : []),
				// Later issue cursors: the frontier move must not point at a row
				// that already opened.
				...group.syncIssues.map((issue) => issue.cursor)
			]);
			recoveredMessages = recoveredMessages.filter(
				(message) => !durableCursors.has(message.cursor)
			);
		}
		// The replay ran across awaits: never write an old account's group into
		// the store after a switch (replaceGroup matches by id only).
		assertCoordinatorOperationActive(account);

		// Rows a replay opened are real whatever the other snapshots did; only
		// issue recovery needs the whole window checked.
		const fullReplay = replayed === snapshots.length;
		// A drop issue whose row is ALREADY durable (it opened later, or sits
		// outside the loaded window) is not missing evidence and must clear on
		// any pass — even a partial replay. On a full pass every snapshot also
		// ran, so remaining drop issues were either just replayed above
		// fromCursor or sit below the oldest snapshot where no replay can reach
		// them; marking the pass settles them so Recover never loops forever.
		const syncIssues = fullReplay
			? markDropIssuesRecovered(group.syncIssues)
			: group.syncIssues.map((issue) =>
					isUnrecoveredDropIssue(issue) && durableCursors.has(issue.cursor)
						? { ...issue, recovered: true }
						: issue
				);
		const openedCursors = new Set([
			...liveCursors,
			...durableCursors,
			...recoveredMessages.map((message) => message.cursor)
		]);
		let firstUnopenedCursor = group.firstUnopenedCursor;
		if (firstUnopenedCursor !== undefined && openedCursors.has(firstUnopenedCursor)) {
			firstUnopenedCursor = nextUnopenedCursor(syncIssues, openedCursors, firstUnopenedCursor);
		}
		const frontierChanged = firstUnopenedCursor !== group.firstUnopenedCursor;
		const issuesChanged = syncIssues.some((issue, index) => issue !== group.syncIssues[index]);
		if (recoveredMessages.length > 0 || issuesChanged || frontierChanged) {
			const next: StoredChatGroup = { ...group, syncIssues, firstUnopenedCursor };
			if (recoveredMessages.length > 0) {
				// Recovered rows can sit below the live tail; cap from the history
				// side so the row this pass recovered survives to be persisted.
				next.messages = capWindowRows(
					mergeWindowMessages(group.messages, recoveredMessages),
					'high'
				);
			}
			replaceGroup(groupId, next);
		}

		return {
			checked: messages.length,
			recovered: recoveredMessages.length,
			snapshots: snapshots.length,
			failedSnapshots,
			fromCursor
		};
	});
}

export interface ChatGroupRepairResult {
	/** True only when the replay advanced the epoch with no unresolved row. */
	repaired: boolean;
	/** True when the state came from a linked device's group document instead. */
	viaDocument?: boolean;
	/** The replay discovered that this account was removed from the group. */
	removed: boolean;
	/** Cursors fetched for the replay (from the beginning of retained history). */
	checked: number;
	/** Rows the replay opened that were not already durable here. */
	recovered: number;
	oldEpoch: string;
	newEpoch: string;
}

/**
 * State-adopting replay (the guided "Repair this chat" action).
 *
 * The non-destructive catch-up above can prove that saved states open messages,
 * but it cannot heal a device whose live state is stuck before a Commit: every
 * snapshot may be on the same stale branch, and the live cursors already cover
 * the missed window. This function instead replays the coordinator history on a
 * throwaway copy of the LIVE state, applies the Commits the device skipped, and
 * adopts that state only when the epoch actually advances.
 *
 * Fetching from the beginning is deliberate: the durable frontier may be after
 * the first missed Commit (the incident had `firstUnopenedCursor` 338 while the
 * first applicable message was 205), so no cursor field gives a safe start.
 * Old/pre-join messages simply fail to open and are skipped; the first message
 * the state can process is where the replay becomes meaningful.
 *
 * Safety:
 * - Nothing is written unless the replay advances the epoch, is not poisoned,
 *   and leaves no unresolved row at or after the evidence that prompted repair.
 *   A partial replay must not replace the state: its snapshots are the only
 *   source that can still open the unresolved history, and the native cursor
 *   is MAX-clamped and cannot follow a rewound web cursor.
 * - Local history is merged, never replaced; stale branch snapshots are retired.
 * - The replayed state is recorded as a healthy snapshot and published as the
 *   group's multi-device document (the publish guard skips behind groups).
 */
export async function repairChatGroup(groupId: string): Promise<ChatGroupRepairResult> {
	const activeAccount = requireActiveAccount('You must be logged in to repair this group');
	const initial = requireChatGroup(groupId);
	const initialEpoch = decodeStoredGroupState(initial).groupContext.epoch;

	// Multi-device: a skipped shared-leaf Commit can never be replayed from the
	// stream (its UpdatePath private keys exist only in the committer's state).
	// Converge from the sibling's group document FIRST — before taking the group
	// lock, because fastForwardGroup takes that lock itself.
	if (isMultiDeviceActive(normalizePubKey(activeAccount.pubkey))) {
		const outcome = await reconcileMultiDeviceGroupDocument(groupId).catch(() => 'no-tip' as const);
		if (outcome === 'fast-forwarded' || outcome === 'fork-resolved') {
			const adopted = getChatGroup(groupId);
			if (
				adopted &&
				!adopted.skippedSiblingCommit &&
				decodeStoredGroupState(adopted).groupContext.epoch >= initialEpoch
			) {
				return {
					repaired: true,
					viaDocument: true,
					removed: adopted.status === 'removed',
					checked: 0,
					recovered: 0,
					oldEpoch: initialEpoch.toString(),
					newEpoch: decodeStoredGroupState(adopted).groupContext.epoch.toString()
				};
			}
		}
	}

	return runGroupOperation(groupId, async () => {
		const account = activeAccount;
		const group = requireChatGroup(groupId);
		if (isChatGroupRemoved(group)) {
			// Still removed after document convergence: never replay an old state
			// over a removal — surface that a re-invite is needed.
			return {
				repaired: false,
				removed: true,
				checked: 0,
				recovered: 0,
				oldEpoch: initialEpoch.toString(),
				newEpoch: initialEpoch.toString()
			};
		}
		assertChatGroupIsActive(group);

		const state = decodeStoredGroupState(group);
		const oldEpoch = state.groupContext.epoch;
		const gid = groupIdDecoder.decode(state.groupContext.groupId);
		const messages = (
			await withCoordinatorClient(account, group.coordinatorKey, (client) =>
				fetchGroupMessagesPages(client, { groups: [{ gid }] })
			)
		)
			.filter((message) => message.gid === gid)
			.map((message) => ({
				cursor: message.cursor,
				createdAt: message.createdAt,
				opaqueMessageBase64: message.opaqueMessageBase64
			}))
			.sort((a, b) => a.cursor - b.cursor);

		const working = createWorkingChatGroupSession(group, state);
		// A replay must not inherit the live window's dedupe: only what this state
		// itself can open counts. The scoped id keeps ingest's hold/rescue globals
		// off the live group.
		working.id = `repair:${groupId}`;
		working.messages = [];
		working.syncIssues = [];
		working.fetchCursor = 0;
		working.lastCursor = 0;
		working.status = 'active';
		working.staleMark = undefined;
		working.lineCursor = undefined;
		working.firstUnopenedCursor = undefined;
		working.skippedSiblingCommit = undefined;

		const sync = await ingestChatGroupMessages({
			group: working,
			messages,
			localStablePubkey: normalizePubKey(account.pubkey),
			// No document rescue here: a sibling Commit this state cannot apply is a
			// genuine failure for this replay, not something to wait for.
			mdActive: false,
			previewOnly: true
		});

		const newEpoch = working.state.groupContext.epoch;
		const failedCursors = new Set(sync.issues.map((issue) => issue.cursor));
		let lastAppliedCursor = 0;
		for (const message of messages) {
			if (!failedCursors.has(message.cursor)) lastAppliedCursor = message.cursor;
		}
		if (newEpoch <= oldEpoch || lastAppliedCursor === 0 || sync.poisoned) {
			return {
				repaired: false,
				removed: false,
				checked: messages.length,
				recovered: 0,
				oldEpoch: oldEpoch.toString(),
				newEpoch: newEpoch.toString()
			};
		}

		const storage = await getChatStorage();
		const durableCursors = await storage.getPersistedMessageCursors(groupId, [
			...sync.received.map((message) => message.cursor),
			...sync.issues.map((issue) => issue.cursor)
		]);
		const openedCursors = new Set(sync.received.map((message) => message.cursor));
		const localCursors = new Set([
			...group.messages.map((message) => message.cursor),
			...durableCursors
		]);
		// Pre-join traffic is expected to fail during a full replay. Only failures
		// at or after the evidence that prompted repair count against completion.
		const repairFloor =
			chatGroupUnopenedCursor({
				firstUnopenedCursor: group.firstUnopenedCursor,
				dropHorizon: unrecoveredDropHorizon(group),
				staleMarkCursor: group.staleMark?.cursor
			}) ?? 0;
		const unresolvedIssues = sync.issues.filter(
			(issue) =>
				issue.cursor >= repairFloor &&
				!localCursors.has(issue.cursor) &&
				!openedCursors.has(issue.cursor)
		);
		if (unresolvedIssues.length > 0 || lastAppliedCursor < group.fetchCursor) {
			// Adopting a partial state would delete the only snapshots that can still
			// open this history and leave the native cursor past the rewound range.
			return {
				repaired: false,
				removed: false,
				checked: messages.length,
				recovered: 0,
				oldEpoch: oldEpoch.toString(),
				newEpoch: newEpoch.toString()
			};
		}
		const recovered = sync.received.filter((message) => !durableCursors.has(message.cursor));
		// The replay ran across awaits: never write an old account's group into the
		// store after a switch (replaceGroup matches by id only).
		assertCoordinatorOperationActive(account);

		const nextStateBase64 = encodeState(working.state);
		const nextSnapshot: ChatGroupStateSnapshot = {
			groupId,
			status: 'healthy',
			epoch: newEpoch.toString(),
			cursor: lastAppliedCursor,
			createdAt: Date.now(),
			stateBase64: nextStateBase64
		};
		const next: StoredChatGroup = {
			...group,
			stateBase64: nextStateBase64,
			stateFacts: deriveGroupStateFacts(working.state),
			metadata:
				toPersistedGroupMetadata(getCordnGroupMetadataExtension(working.state)) ?? group.metadata,
			fetchCursor: lastAppliedCursor,
			// A complete replay reaches the old fetch frontier, so both cursors can
			// follow the state without claiming messages it did not apply.
			lastCursor: lastAppliedCursor,
			messages: capWindowRows(mergeWindowMessages(group.messages, sync.received), 'high'),
			// The replay proved which failures were old-branch noise: they are not a
			// missed-update hold anymore.
			syncIssues: [],
			status: sync.removedLocalMember ? 'removed' : 'active',
			removedAtCursor: sync.removedLocalMember ? working.removedAtCursor : undefined,
			poisonedAtCursor: undefined,
			staleMark: undefined,
			lineCursor: undefined,
			firstUnopenedCursor: undefined,
			skippedSiblingCommit: undefined,
			branch: undefined,
			commitPoint: undefined,
			forkDecision: undefined,
			// The old document describes the branch this replay just left.
			appliedDocument: undefined,
			epochFingerprints: noteStateFingerprint(group.epochFingerprints, working.state),
			// Retire stale-branch snapshots: a later catch-up must not pick one and
			// replay the losing branch over the repaired state.
			snapshots: [nextSnapshot],
			formerPayloadKeys: working.formerPayloadKeys ?? group.formerPayloadKeys
		};
		replaceGroup(groupId, next);
		void advanceNativeCursor(groupId, groupFetchWatermark(next));
		// Publish the repaired state so siblings converge on it. The publish guard
		// now sees no missed-update evidence and permits the reseal.
		onGroupStateAdvance(groupId);

		return {
			repaired: true,
			removed: sync.removedLocalMember === true,
			checked: messages.length,
			recovered: recovered.length,
			oldEpoch: oldEpoch.toString(),
			newEpoch: newEpoch.toString()
		};
	});
}

/**
 * Attempt to recover a poisoned group by replaying from the newest healthy snapshot.
 *
 * Algorithm:
 * 1. Find newest healthy snapshot
 * 2. Restore state from snapshot
 * 3. Fetch messages from snapshot cursor
 * 4. Replay through ingestion pipeline
 * 5. Clear poisoned status if successful, keep it if failed
 *
 * Returns true if recovery succeeded, false otherwise.
 */
export async function recoverPoisonedChatGroup(groupId: string): Promise<boolean> {
	return runGroupOperation(groupId, async () => {
		const account = requireActiveAccount('You must be logged in to recover a group');
		const group = requireChatGroup(groupId);

		if (!isChatGroupPoisoned(group)) {
			// Group is not poisoned, nothing to recover
			return true;
		}

		const snapshots = group.snapshots;
		const healthySnapshot = getNewestHealthySnapshot(snapshots);

		if (!healthySnapshot) {
			console.warn('[recovery] no healthy snapshot available for group', { groupId });
			return false;
		}

		console.info('[recovery] attempting recovery from healthy snapshot', {
			groupId,
			snapshotEpoch: healthySnapshot.epoch,
			snapshotCursor: healthySnapshot.cursor
		});

		// Restore state from snapshot, clearing poisoned status for replay
		const restoredGroup: StoredChatGroup = {
			...group,
			stateBase64: healthySnapshot.stateBase64,
			stateFacts: undefined,
			fetchCursor: healthySnapshot.cursor,
			status: 'active',
			poisonedAtCursor: undefined,
			syncIssues: [],
			lineCursor: undefined,
			firstUnopenedCursor: undefined
		};

		// Fetch messages from snapshot epoch
		const state = decodeStoredGroupState(restoredGroup);
		restoredGroup.stateFacts = deriveGroupStateFacts(state);
		const gid = groupIdDecoder.decode(state.groupContext.groupId);

		try {
			const replayMessages = await withCoordinatorClient(account, group.coordinatorKey, (client) =>
				fetchGroupMessagesPages(client, {
					groups: [{ gid, after: healthySnapshot.cursor }]
				})
			);

			// Replay through ingestion pipeline
			const sync = await applyIncomingChatGroupMessages(restoredGroup, replayMessages);

			// If replay poisoned the group again, it is unrecoverable
			if (isChatGroupPoisoned(sync.group)) {
				console.warn('[recovery] replay re-poisoned the group', {
					groupId,
					issueCount: sync.issues.length
				});
				return false;
			}

			console.info('[recovery] successful recovery from snapshot', {
				groupId,
				recoveredEpoch: healthySnapshot.epoch,
				messagesReplayed: replayMessages.length
			});

			return true;
		} catch (error) {
			console.warn('[recovery] replay failed with error', {
				groupId,
				error: errorMessage(error)
			});
			// Re-persist poisoned status on failure
			const currentGroup = requireChatGroup(groupId);
			replaceGroup(groupId, {
				...currentGroup,
				status: 'poisoned',
				poisonedAtCursor: group.poisonedAtCursor
			});
			return false;
		}
	});
}

/** Drop a queued persist for a deleted group (resurrect guard in the delete
 *  paths below). Resolves the entry's waiters so flows awaiting their persist
 *  — persistCommitIntent before a wire send — don't hang forever on a write
 *  that must not happen. */
function dropPendingGroupPersist(groupId: string): void {
	const entry = pendingGroupPersists.get(groupId);
	pendingGroupPersists.delete(groupId);
	failedGroupPersists.delete(groupId);
	noteChatGroupPersistSuccess(groupId);
	for (const resolve of entry?.waiters ?? []) resolve();
}

export function deleteChatGroup(groupId: string): void {
	chatGroupsStore.groups = chatGroupsStore.groups.filter((group) => group.id !== groupId);
	pendingEpochOperations.delete(groupId);
	removeSentJoinRequest(groupId);
	// Drop any coalesced persist and serialize the delete after pending writes:
	// a queued drain landing after the delete would resurrect the record.
	// shortcut: a persist enqueued AFTER this point for the deleted group still
	// resurrects it (replaceGroup on a missing id no-ops the store but persists);
	// add a drain-time tombstone if a stale in-flight ingest is ever observed.
	dropPendingGroupPersist(groupId);
	groupStateEntries.delete(groupId);
	void persistGroupsPromise
		.then(async () => {
			await (await getChatStorage()).deleteGroup(groupId);
		})
		.catch(() => undefined);
}

export async function deleteChatGroupsForCoordinator(coordinatorKey: string): Promise<void> {
	const normalizedCoordinator = normalizePubKey(coordinatorKey);
	const groupIds = chatGroupsStore.groups
		.filter((group) => group.coordinatorKey === normalizedCoordinator)
		.map((group) => group.id);
	chatGroupsStore.groups = chatGroupsStore.groups.filter(
		(group) => group.coordinatorKey !== normalizedCoordinator
	);
	for (const id of groupIds) {
		dropPendingGroupPersist(id);
		groupStateEntries.delete(id);
	}
	// After pending writes (same resurrect guard as deleteChatGroup).
	await persistGroupsPromise;
	const storage = await getChatStorage();
	await Promise.all(groupIds.map((id) => storage.deleteGroup(id)));
}

export async function deleteChatGroupsForOwner(ownerPubkey: string): Promise<void> {
	const normalizedOwner = normalizePubKey(ownerPubkey);
	const removedIds = chatGroupsStore.groups
		.filter((group) => group.ownerPubkey === normalizedOwner)
		.map((group) => group.id);
	chatGroupsStore.groups = chatGroupsStore.groups.filter(
		(group) => group.ownerPubkey !== normalizedOwner
	);
	for (const id of removedIds) {
		dropPendingGroupPersist(id);
		groupStateEntries.delete(id);
	}
	// After pending writes (same resurrect guard as deleteChatGroup).
	await persistGroupsPromise;
	const storage = await getChatStorage();
	await storage.deleteGroupsByOwner(normalizedOwner);
}
