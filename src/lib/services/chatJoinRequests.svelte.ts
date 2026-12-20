import { browser } from '$app/environment';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import type {
	FetchManyPendingJoinRequestsInput,
	FetchManyPendingJoinRequestsOutput,
	JoinRequest,
	JoinRequestWithGroup
} from '$lib/contracts';
import {
	ensureGroupsLoaded,
	inviteChatGroupMember,
	listChatGroupMembers,
	listChatGroups,
	removeChatGroupMember
} from '$lib/services/chatGroups.svelte';
import { isGroupAdmin } from '$lib/services/chatAdminPolicy';
import {
	assertCoordinatorOperationActive,
	requireActiveAccount,
	withCoordinatorClientRetry
} from '$lib/services/chatRuntime';
import { throwIfCoordinatorInReadBackoff } from '$lib/services/coordinatorHealth.svelte';
import { manager } from '$lib/services/accountManager.svelte';
import {
	chunkCoordinatorAcks,
	chunkCoordinatorGroups,
	collectCoordinatorPages
} from '$lib/services/coordinatorPagination';
import { normalizePubKey, safeNormalizePubKey } from '$lib/utils';
import type { IAccount } from 'applesauce-accounts';

const STORAGE_KEY = 'cordn-chat-join-requests';
const SENT_STORAGE_KEY = 'cordn-chat-sent-join-requests';

export interface JoinRequestEntry {
	id: string;
	coordinatorKey: string;
	groupId: string;
	requesterStablePubkey: string;
	kpRef: string;
	at: number;
	readAt?: number;
	fetchedAt: number;
	acceptedAt?: number;
	acceptedGroupId?: string;
	dismissedAt?: number;
	status?: 'pending' | 'accepted' | 'dismissed';
}

type PersistedJoinRequests = {
	entries: JoinRequestEntry[];
	lastFetchedAtByGroup: Record<string, number>;
};

export const chatJoinRequestsStore = $state<{
	entries: JoinRequestEntry[];
	lastFetchedAtByGroup: Record<string, number>;
	submittingIds: Record<string, boolean>;
	error: string;
}>({
	entries: [],
	lastFetchedAtByGroup: {},
	submittingIds: {},
	error: ''
});

let activeNotificationsStorageKey = getJoinRequestsStorageKey();

function makeNotificationId(coordinatorKey: string, groupId: string, request: JoinRequest): string {
	return `${coordinatorKey}:${groupId}:${request.pk}:${request.at}`;
}

function saveJoinRequests() {
	if (!browser) return;
	const payload: PersistedJoinRequests = {
		entries: chatJoinRequestsStore.entries,
		lastFetchedAtByGroup: chatJoinRequestsStore.lastFetchedAtByGroup
	};
	localStorage.setItem(activeNotificationsStorageKey, JSON.stringify(payload));
}

function getJoinRequestsStorageKey(ownerPubkey?: string) {
	return ownerPubkey ? `${STORAGE_KEY}:${ownerPubkey}` : STORAGE_KEY;
}

export function loadJoinRequestsForOwner(ownerPubkey?: string) {
	if (!browser) return;
	// The requester's own sent requests ride the same account-change hook.
	loadSentJoinRequestsForOwner(ownerPubkey);
	activeNotificationsStorageKey = getJoinRequestsStorageKey(ownerPubkey);
	try {
		const raw =
			localStorage.getItem(activeNotificationsStorageKey) ??
			(ownerPubkey ? localStorage.getItem(STORAGE_KEY) : null);
		if (!raw) {
			chatJoinRequestsStore.entries = [];
			chatJoinRequestsStore.lastFetchedAtByGroup = {};
			return;
		}
		const parsed = JSON.parse(raw) as PersistedJoinRequests;
		chatJoinRequestsStore.entries = parsed.entries ?? [];
		chatJoinRequestsStore.lastFetchedAtByGroup = parsed.lastFetchedAtByGroup ?? {};
	} catch {
		chatJoinRequestsStore.entries = [];
		chatJoinRequestsStore.lastFetchedAtByGroup = {};
	}
}

export function deleteJoinRequestsForOwner(ownerPubkey: string) {
	if (!browser) return;
	const storageKey = getJoinRequestsStorageKey(ownerPubkey);
	localStorage.removeItem(storageKey);
	if (activeNotificationsStorageKey === storageKey) {
		activeNotificationsStorageKey = getJoinRequestsStorageKey();
	}
	chatJoinRequestsStore.entries = [];
	chatJoinRequestsStore.lastFetchedAtByGroup = {};
}

function mergeFetchedJoinRequests(
	coordinatorKey: string,
	groupId: string,
	requests: JoinRequest[]
) {
	const normalizedCoordinatorKey = normalizePubKey(coordinatorKey);
	const existingById = new SvelteMap(
		chatJoinRequestsStore.entries.map((entry) => [entry.id, entry])
	);
	const fetchedAt = Date.now();
	const responseIds = new SvelteSet<string>();

	for (const request of requests) {
		const id = makeNotificationId(normalizedCoordinatorKey, groupId, request);
		responseIds.add(id);
		const previous = existingById.get(id);
		const status = previous?.status ?? 'pending';
		existingById.set(id, {
			id,
			coordinatorKey: normalizedCoordinatorKey,
			groupId,
			requesterStablePubkey: request.pk,
			kpRef: request.kp_ref,
			at: request.at,
			fetchedAt,
			readAt: previous?.readAt,
			acceptedAt: previous?.acceptedAt,
			acceptedGroupId: previous?.acceptedGroupId,
			dismissedAt: previous?.dismissedAt,
			status
		});
	}

	const seenIds = new SvelteSet<string>();
	chatJoinRequestsStore.entries = [...existingById.values()]
		.filter((entry) => {
			if (
				entry.coordinatorKey === normalizedCoordinatorKey &&
				entry.groupId === groupId &&
				!responseIds.has(entry.id)
			) {
				return false;
			}
			if (seenIds.has(entry.id)) return false;
			seenIds.add(entry.id);
			return true;
		})
		.sort((a, b) => b.at - a.at);
	chatJoinRequestsStore.lastFetchedAtByGroup = {
		...chatJoinRequestsStore.lastFetchedAtByGroup,
		[`${normalizedCoordinatorKey}:${groupId}`]: fetchedAt
	};
	saveJoinRequests();
}

/**
 * Fetch + merge pending join requests for one coordinator's admin groups.
 * The merge happens inside the leg so results land in the store as each
 * coordinator responds — one slow/dead coordinator never gates the others.
 * Merges are synchronous, so concurrent legs cannot interleave.
 */
async function fetchAndMergeCoordinatorJoinRequests(
	account: IAccount,
	pubkey: string,
	coordinatorKey: string,
	groups: { gid: string }[],
	options: { signal?: AbortSignal; force?: boolean }
): Promise<void> {
	if (!options.force) throwIfCoordinatorInReadBackoff(coordinatorKey);
	// Consumed acknowledgements are idempotent; failed reads retain local rows.
	const consumed = chatJoinRequestsStore.entries
		.filter(
			(entry) =>
				normalizePubKey(entry.coordinatorKey) === normalizePubKey(coordinatorKey) &&
				(entry.status === 'accepted' || entry.status === 'dismissed')
		)
		.map((entry) => ({ gid: entry.groupId, pk: entry.requesterStablePubkey, at: entry.at }));
	const requests = await withCoordinatorClientRetry(
		account,
		coordinatorKey,
		async (client) => {
			// Multi-group requests reject more than MAX_COORDINATOR_GROUPS_PER_REQUEST,
			// and an ack is only valid for a group in its own request.
			const requests: JoinRequestWithGroup[] = [];
			for (const groupBatch of chunkCoordinatorGroups(groups)) {
				const batchGids = new Set(groupBatch.map((group) => group.gid));
				const ackBatches = chunkCoordinatorAcks(consumed.filter((ack) => batchGids.has(ack.gid)));
				for (const batch of ackBatches.slice(0, -1)) {
					await client.FetchManyPendingJoinRequests({
						groups: groupBatch,
						consumed: batch,
						limit: 1
					});
				}
				const firstAcks = ackBatches.at(-1);
				requests.push(
					...(await collectCoordinatorPages<
						FetchManyPendingJoinRequestsInput,
						FetchManyPendingJoinRequestsOutput,
						JoinRequestWithGroup
					>(
						firstAcks ? { groups: groupBatch, consumed: firstAcks } : { groups: groupBatch },
						(input) => client.FetchManyPendingJoinRequests(input),
						(result) => result.requests,
						'join_request_take_many'
					))
				);
			}
			return requests;
		},
		{ signal: options.signal }
	);
	assertCoordinatorOperationActive(account, options.signal);
	const requestsByGroup = new SvelteMap<string, JoinRequest[]>();
	for (const request of requests) {
		const list = requestsByGroup.get(request.gid) ?? [];
		list.push({ pk: request.pk, kp_ref: request.kp_ref, at: request.at });
		requestsByGroup.set(request.gid, list);
	}
	for (const group of groups) {
		// Egalitarian groups can include the requester among their own admins.
		const requests = (requestsByGroup.get(group.gid) ?? []).filter(
			(request) => normalizePubKey(request.pk) !== pubkey
		);
		mergeFetchedJoinRequests(coordinatorKey, group.gid, requests);
	}
}

/**
 * Sync join requests for the active account's admin groups. With no
 * `coordinatorKey`, every coordinator's legs run concurrently and merge as
 * they land; with one, only that coordinator is fetched (its observer must
 * not sweep the others).
 */
export async function fetchJoinRequestsForAdminGroups(
	coordinatorKey?: string,
	options: { signal?: AbortSignal; force?: boolean } = {}
) {
	const account = requireActiveAccount('You must be logged in to fetch join requests');
	await ensureGroupsLoaded();
	assertCoordinatorOperationActive(account, options.signal);
	const pubkey = normalizePubKey(account.pubkey);

	const adminGroups = listChatGroups().filter((group) =>
		isGroupAdmin({ metadata: group.metadata, stablePubkey: pubkey })
	);

	// Self-heal entries for groups the user no longer admins (lost admin status,
	// left the group, group removed locally). These groups are never in the
	// fetch set, so merge's drop logic can't reach them — without this they'd
	// linger in localStorage forever. Welcomes have no analog: they're
	// per-target and fetched only by the recipient, so ownership never shifts.
	const adminGroupIds = new SvelteSet(adminGroups.map((group) => group.id));
	if (chatJoinRequestsStore.entries.some((entry) => !adminGroupIds.has(entry.groupId))) {
		chatJoinRequestsStore.entries = chatJoinRequestsStore.entries.filter((entry) =>
			adminGroupIds.has(entry.groupId)
		);
		saveJoinRequests();
	}

	if (adminGroups.length === 0) {
		chatJoinRequestsStore.error = '';
		return;
	}

	const groupsByCoordinator = new SvelteMap<string, { gid: string }[]>();
	for (const group of adminGroups) {
		const list = groupsByCoordinator.get(group.coordinatorKey);
		if (list) {
			list.push({ gid: group.id });
		} else {
			groupsByCoordinator.set(group.coordinatorKey, [{ gid: group.id }]);
		}
	}
	const normalizedFilter = coordinatorKey?.trim() ? normalizePubKey(coordinatorKey) : undefined;
	const targets = [...groupsByCoordinator].filter(
		([key]) => !normalizedFilter || normalizePubKey(key) === normalizedFilter
	);

	await Promise.all(
		targets.map(([key, groups]) =>
			fetchAndMergeCoordinatorJoinRequests(account, pubkey, key, groups, options)
		)
	);
}

export async function storeJoinRequest(
	coordinatorKey: string,
	groupId: string,
	keyPackageRef: string
) {
	const account = requireActiveAccount('You must be logged in to request to join a group');

	// Retry on cold-signer: StoreJoinRequest is often the first stable-transport
	// call of a session (stable transport is lazy-constructed on first use, and
	// the extension/NIP-46 signer may not be ready yet). Without retry the first
	// join request after login throws, never reaches the coordinator, and admins
	// see nothing until the user re-sends — by which point the signer is warm.
	// The fetch sibling uses Retry for the same reason.
	return withCoordinatorClientRetry(account, coordinatorKey, (client) =>
		client.StoreJoinRequest({
			gid: groupId,
			kp_ref: keyPackageRef
		})
	);
}

export async function acceptJoinRequest(entry: JoinRequestEntry): Promise<string | undefined> {
	requireActiveAccount('You must be logged in to accept join requests');

	setJoinRequestSubmitting(entry.id);

	try {
		// Reinvite path: a requester can already occupy a leaf in the ratchet
		// tree (joined another way, or lost local state) without an admin ever
		// seeing this request. inviteChatGroupMember refuses existing members,
		// so blank their stale leaf first, then re-add from their published key
		// package. ts-mls recycles the blanked leaf (addLeafNodeMutable ->
		// findBlankLeafNodeIndex) and runGroupOperation serializes the two ops
		// per group, so this is the same remove-then-readd flow used elsewhere.
		// If the re-add fails after the remove, the member is cleanly removed
		// (recoverable) rather than left in a broken state.
		const requesterPubkey = normalizePubKey(entry.requesterStablePubkey);
		const isExistingMember = listChatGroupMembers(entry.groupId).some(
			(member) => normalizePubKey(member.stablePubkey) === requesterPubkey
		);
		if (isExistingMember) {
			await removeChatGroupMember({
				groupId: entry.groupId,
				targetStablePubkey: requesterPubkey
			});
		}

		// Consume by the requester's identity, not the stored kp_ref: a last-resort
		// ref can be evicted if the requester rotates/publishes from another device
		// (coordinator quota = 1 last-resort per identity), which would make a
		// by-ref consume return null. By-identity resolves to their currently-
		// published key package, so acceptance survives a rotation. kpRef stays on
		// the entry for display only.
		const group = await inviteChatGroupMember({
			groupId: entry.groupId,
			identifier: requesterPubkey,
			expectedStablePubkey: requesterPubkey,
			// A re-added member is not a newcomer: never greeted.
			skipGreeting: isExistingMember
		});

		markJoinRequestAccepted(entry.id, group.id);
		return group.id;
	} finally {
		clearJoinRequestSubmitting(entry.id);
	}
}

export function markAllJoinRequestsRead() {
	const readAt = Date.now();
	chatJoinRequestsStore.entries = chatJoinRequestsStore.entries.map((entry) =>
		entry.readAt ? entry : { ...entry, readAt }
	);
	saveJoinRequests();
}

export function getJoinRequest(id: string): JoinRequestEntry | undefined {
	return chatJoinRequestsStore.entries.find((entry) => entry.id === id);
}

export function markJoinRequestAccepted(id: string, groupId: string) {
	chatJoinRequestsStore.entries = chatJoinRequestsStore.entries.map((entry) =>
		entry.id === id
			? { ...entry, status: 'accepted', acceptedAt: Date.now(), acceptedGroupId: groupId }
			: entry
	);
	saveJoinRequests();
}

export function markJoinRequestDismissed(id: string) {
	chatJoinRequestsStore.entries = chatJoinRequestsStore.entries.map((entry) =>
		entry.id === id ? { ...entry, status: 'dismissed', dismissedAt: Date.now() } : entry
	);
	saveJoinRequests();
}

export function setJoinRequestSubmitting(id: string) {
	chatJoinRequestsStore.submittingIds = {
		...chatJoinRequestsStore.submittingIds,
		[id]: true
	};
}

export function clearJoinRequestSubmitting(id: string) {
	chatJoinRequestsStore.submittingIds = {
		...chatJoinRequestsStore.submittingIds,
		[id]: false
	};
}

export function isJoinRequestSubmitting(id: string): boolean {
	return chatJoinRequestsStore.submittingIds[id] === true;
}

export function listJoinRequests(): JoinRequestEntry[] {
	return [...chatJoinRequestsStore.entries]
		.filter((entry) => entry.status !== 'accepted' && entry.status !== 'dismissed')
		.sort((a, b) => b.at - a.at);
}

export function listJoinRequestsForCoordinator(coordinatorKey: string): JoinRequestEntry[] {
	const normalizedCoordinatorKey = normalizePubKey(coordinatorKey);
	return listJoinRequests().filter((entry) => entry.coordinatorKey === normalizedCoordinatorKey);
}

export function getUnreadJoinRequestCount(): number {
	return chatJoinRequestsStore.entries.filter(
		(entry) => !entry.readAt && entry.status !== 'accepted' && entry.status !== 'dismissed'
	).length;
}

function getSentStorageKey(ownerPubkey?: string): string {
	return ownerPubkey ? `${SENT_STORAGE_KEY}:${ownerPubkey}` : SENT_STORAGE_KEY;
}

/**
 * A join request this account sent and still waits on. `coordinatorKey` is '' for
 * a record written before records carried one (the old `string[]` of gids); such
 * a request still matches its Welcome by gid, it just cannot be polled for.
 */
export interface SentJoinRequestEntry {
	gid: string;
	coordinatorKey: string;
	name?: string;
	icon?: string;
	at: number;
}

export const sentJoinRequestsStore = $state<{ entries: SentJoinRequestEntry[] }>({ entries: [] });

let activeSentStorageKey = getSentStorageKey();

/** Tolerant, and upgrades the old gid array: a malformed row is dropped, never thrown. */
export function parseSentJoinRequests(raw: string | null): SentJoinRequestEntry[] {
	if (!raw) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	const entries: SentJoinRequestEntry[] = [];
	for (const item of parsed) {
		if (typeof item === 'string') {
			if (item) entries.push({ gid: item, coordinatorKey: '', at: 0 });
			continue;
		}
		if (!item || typeof item !== 'object') continue;
		const row = item as Partial<SentJoinRequestEntry>;
		if (typeof row.gid !== 'string' || !row.gid) continue;
		entries.push({
			gid: row.gid,
			// Normalized here so a hand-edited/corrupted record can never reach the
			// share-link encoder (which throws on a non-hex key) during render.
			coordinatorKey:
				typeof row.coordinatorKey === 'string' ? safeNormalizePubKey(row.coordinatorKey) : '',
			...(typeof row.name === 'string' && row.name ? { name: row.name } : {}),
			...(typeof row.icon === 'string' && row.icon ? { icon: row.icon } : {}),
			at: typeof row.at === 'number' && Number.isFinite(row.at) ? row.at : 0
		});
	}
	return entries;
}

function saveSentJoinRequests() {
	if (!browser) return;
	localStorage.setItem(activeSentStorageKey, JSON.stringify(sentJoinRequestsStore.entries));
}

/** Loaded with the admin-side requests (same account-change hook). */
export function loadSentJoinRequestsForOwner(ownerPubkey?: string) {
	if (!browser) return;
	activeSentStorageKey = getSentStorageKey(ownerPubkey);
	sentJoinRequestsStore.entries = parseSentJoinRequests(localStorage.getItem(activeSentStorageKey));
}

export function hasJoinRequestBeenSent(groupId: string): boolean {
	return sentJoinRequestsStore.entries.some((entry) => entry.gid === groupId);
}

export function markJoinRequestSent(input: {
	gid: string;
	coordinatorKey: string;
	name?: string;
	icon?: string;
}): void {
	if (!browser) return;
	const ownerPubkey = manager.getActive()?.pubkey;
	if (!ownerPubkey) return;
	const entry: SentJoinRequestEntry = {
		gid: input.gid,
		coordinatorKey: safeNormalizePubKey(input.coordinatorKey),
		...(input.name ? { name: input.name } : {}),
		...(input.icon ? { icon: input.icon } : {}),
		at: Date.now()
	};
	sentJoinRequestsStore.entries = [
		...sentJoinRequestsStore.entries.filter((existing) => existing.gid !== input.gid),
		entry
	];
	saveSentJoinRequests();
}

/** The account's requests that are still waiting: newest first, minus any group already joined. */
export function listPendingJoinRequests(): SentJoinRequestEntry[] {
	const joinedGroupIds = new SvelteSet(listChatGroups().map((group) => group.id));
	return [...sentJoinRequestsStore.entries]
		.filter((entry) => !joinedGroupIds.has(entry.gid))
		.sort((a, b) => b.at - a.at);
}

// Mirror of markJoinRequestSent: clears the advisory "sent" marker so the
// user can re-request if a welcome never arrives or they leave the group.
export function removeSentJoinRequest(groupId: string): void {
	const next = sentJoinRequestsStore.entries.filter((entry) => entry.gid !== groupId);
	if (next.length === sentJoinRequestsStore.entries.length) return;
	sentJoinRequestsStore.entries = next;
	saveSentJoinRequests();
}

export function deleteSentJoinRequestsForOwner(ownerPubkey: string): void {
	if (!browser) return;
	const storageKey = getSentStorageKey(ownerPubkey);
	localStorage.removeItem(storageKey);
	if (activeSentStorageKey === storageKey) {
		activeSentStorageKey = getSentStorageKey();
		sentJoinRequestsStore.entries = [];
	}
}
