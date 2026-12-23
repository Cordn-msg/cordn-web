import { browser } from '$app/environment';
import { SvelteSet } from 'svelte/reactivity';
import { SYSTEM_MESSAGE_KIND } from '$lib/chat/kinds';
import { isGroupAdmin } from '$lib/services/chatAdminPolicy';
import {
	ensureGroupsLoaded,
	getChatGroup,
	inviteChatGroupMembers,
	listChatGroupMembers
} from '$lib/services/chatGroups.svelte';
import { getChatStorage } from '$lib/storage/chatStorage';
import {
	clearJoinRequestSubmitting,
	isJoinRequestSubmitting,
	listJoinRequests,
	markJoinRequestAccepted,
	setJoinRequestSubmitting,
	type JoinRequestEntry
} from '$lib/services/chatJoinRequests.svelte';
import {
	AUTO_APPROVE_CAP_WINDOW_MS,
	normalizeAutoApproveCap,
	selectAutoApproveTargets,
	type AutoApproveCandidate
} from '$lib/services/chatAutoApprovePolicy';
import { manager } from '$lib/services/accountManager.svelte';
import { isMultiDeviceActive } from '$lib/services/multiDevice.svelte';
import { canRunBackgroundWork, isNativePlatform } from '$lib/services/nativeBridge';
import { normalizePubKey, safeNormalizePubKey } from '$lib/utils';

/**
 * Per-group "auto-approve join requests" switches, device-local and never synced
 * (same model as chatGroupMutes). A group is either on or off: turning it on
 * applies to whatever is already waiting as well as to what arrives next.
 *
 * The pass runs wherever join requests are fetched (web tab, Android app), and
 * drains each group in serial batches of up to 15 requests — one Commit + one
 * Welcome per batch, the same batching a manual multi-select invite uses. It
 * never takes the manual accept's remove-then-re-add path, so an existing member
 * is never churned.
 *
 * A pass is scoped to ONE coordinator's requests: a slow or offline coordinator
 * must never delay the approval of another's, so the single-flight is per
 * coordinator rather than one global pass.
 */
const STORAGE_KEY = 'cordn-chat-auto-approve';
const LIMITS_STORAGE_KEY = 'cordn-chat-auto-approve-limits';

const chatAutoApproveStore = $state({ enabled: new SvelteSet<string>() });
/** Per-chat hourly cap, device-local (same model as the switch). */
const autoApproveCapsStore = $state<{ caps: Record<string, number> }>({ caps: {} });

let activeStorageKey = getStorageKey();
let activeLimitsStorageKey = getLimitsStorageKey();

/** This device's auto-admitted newcomers per chat (ms timestamps, last hour only). */
let admittedByGroup: Record<string, number[]> = {};
/** Last time the admin was told a chat's cap was reached, per chat. */
let capSaidByGroup: Record<string, number> = {};
/** One-shot notices for the current pass, drained by the notification poll. */
const capNotices: AutoApproveCapNotice[] = [];

export interface AutoApproveCapNotice {
	groupId: string;
	/** How many people an hour the chat allows. */
	cap: number;
	/** Eligible requests still waiting for a person. */
	waiting: number;
}

function getStorageKey(ownerPubkey?: string) {
	return ownerPubkey ? `${STORAGE_KEY}:${ownerPubkey}` : STORAGE_KEY;
}

function getLimitsStorageKey(ownerPubkey?: string) {
	return ownerPubkey ? `${LIMITS_STORAGE_KEY}:${ownerPubkey}` : LIMITS_STORAGE_KEY;
}

function saveLimits() {
	if (!browser) return;
	const caps: Record<string, number> = {};
	for (const [groupId, cap] of Object.entries(autoApproveCapsStore.caps)) {
		const normalized = normalizeAutoApproveCap(cap);
		if (normalized !== normalizeAutoApproveCap(undefined)) caps[groupId] = normalized;
	}
	try {
		localStorage.setItem(
			activeLimitsStorageKey,
			JSON.stringify({ caps, admitted: admittedByGroup, capSaid: capSaidByGroup })
		);
	} catch {
		// Limits are a guard, not the history: a full quota must not break approval.
	}
}

function loadLimits(ownerPubkey?: string) {
	const caps: Record<string, number> = {};
	admittedByGroup = {};
	capSaidByGroup = {};
	try {
		const raw = localStorage.getItem(getLimitsStorageKey(ownerPubkey));
		const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
		if (parsed && typeof parsed === 'object') {
			if (parsed.caps && typeof parsed.caps === 'object') {
				for (const [groupId, value] of Object.entries(parsed.caps as Record<string, unknown>)) {
					caps[groupId] = normalizeAutoApproveCap(value);
				}
			}
			if (parsed.admitted && typeof parsed.admitted === 'object') {
				for (const [groupId, value] of Object.entries(parsed.admitted as Record<string, unknown>)) {
					if (Array.isArray(value)) {
						admittedByGroup[groupId] = value.filter((at): at is number => typeof at === 'number');
					}
				}
			}
			if (parsed.capSaid && typeof parsed.capSaid === 'object') {
				for (const [groupId, value] of Object.entries(parsed.capSaid as Record<string, unknown>)) {
					if (typeof value === 'number') capSaidByGroup[groupId] = value;
				}
			}
		}
	} catch {
		// Malformed limits fall back to the default cap and no admissions.
	}
	autoApproveCapsStore.caps = caps;
}

function recentAdmissions(groupId: string, now: number): number[] {
	const cutoff = now - AUTO_APPROVE_CAP_WINDOW_MS;
	const kept = (admittedByGroup[groupId] ?? []).filter((at) => at > cutoff);
	admittedByGroup[groupId] = kept;
	return kept;
}

export function getAutoApproveCap(groupId: string): number {
	return normalizeAutoApproveCap(autoApproveCapsStore.caps[groupId]);
}

export function setAutoApproveCap(groupId: string, cap: number): void {
	const normalized = normalizeAutoApproveCap(cap);
	const caps = { ...autoApproveCapsStore.caps };
	if (normalized === normalizeAutoApproveCap(undefined)) delete caps[groupId];
	else caps[groupId] = normalized;
	autoApproveCapsStore.caps = caps;
	saveLimits();
}

/** Notices from cap-hit passes since the last call (each chat at most once an hour). */
export function drainAutoApproveCapNotices(): AutoApproveCapNotice[] {
	return capNotices.splice(0);
}

function saveEnabled() {
	if (!browser) return;
	localStorage.setItem(activeStorageKey, JSON.stringify([...chatAutoApproveStore.enabled]));
}

export function loadChatAutoApproveForOwner(ownerPubkey?: string) {
	if (!browser) return;
	activeStorageKey = getStorageKey(ownerPubkey);
	activeLimitsStorageKey = getLimitsStorageKey(ownerPubkey);
	loadLimits(ownerPubkey);
	try {
		const raw = localStorage.getItem(activeStorageKey);
		const parsed = raw ? (JSON.parse(raw) as unknown) : [];
		const enabled = new SvelteSet<string>();
		// Legacy shape was `{ gid: enabledAt }`; a gid present there means on.
		if (Array.isArray(parsed)) {
			for (const groupId of parsed) if (typeof groupId === 'string') enabled.add(groupId);
		} else if (parsed && typeof parsed === 'object') {
			for (const groupId of Object.keys(parsed)) enabled.add(groupId);
		}
		chatAutoApproveStore.enabled = enabled;
	} catch {
		chatAutoApproveStore.enabled = new SvelteSet();
	}
}

export function deleteChatAutoApproveForOwner(ownerPubkey: string) {
	if (!browser) return;
	const storageKey = getStorageKey(ownerPubkey);
	localStorage.removeItem(storageKey);
	localStorage.removeItem(getLimitsStorageKey(ownerPubkey));
	if (activeStorageKey === storageKey) {
		activeStorageKey = getStorageKey();
		activeLimitsStorageKey = getLimitsStorageKey();
		chatAutoApproveStore.enabled = new SvelteSet();
		autoApproveCapsStore.caps = {};
		admittedByGroup = {};
		capSaidByGroup = {};
	}
}

export function isAutoApproveEnabled(groupId: string): boolean {
	return chatAutoApproveStore.enabled.has(groupId);
}

/** Turning it on applies to whatever is already waiting as well as what arrives next. */
export function setAutoApproveEnabled(groupId: string, enabled: boolean) {
	const next = new SvelteSet(chatAutoApproveStore.enabled);
	if (enabled) next.add(groupId);
	else next.delete(groupId);
	chatAutoApproveStore.enabled = next;
	saveEnabled();
}

/** Session attempts per request, so a persistently failing request is left for a human. */
const attempts = new Map<string, number>();

/**
 * Pubkeys the durable history shows as removed — a kicked member stays manual.
 * Read from storage, not the live window: a removal older than the window would
 * otherwise let the next request undo it.
 */
async function listRemovedPubkeys(groupId: string): Promise<string[]> {
	const storage = await getChatStorage();
	const rows = await storage.getGroupMessagesByKinds(groupId, [SYSTEM_MESSAGE_KIND]);
	const removed: string[] = [];
	for (const message of rows) {
		if (message.kind !== SYSTEM_MESSAGE_KIND) continue;
		try {
			const data = JSON.parse(message.content) as { systemKind?: string; target?: string };
			if (data.systemKind === 'member-removed' && data.target) removed.push(data.target);
		} catch {
			// A malformed system row is presentation noise, never a reason to throw.
		}
	}
	return removed;
}

function memberPubkeys(groupId: string): string[] {
	return listChatGroupMembers(groupId).map((member) => member.stablePubkey);
}

function toCandidate(entry: JoinRequestEntry): AutoApproveCandidate {
	// Normalized here: the coordinator's stored pk casing is not guaranteed, and
	// the selector plus the failure/membership checks all compare normalized keys.
	return { id: entry.id, requester: normalizePubKey(entry.requesterStablePubkey), at: entry.at };
}

/** A request this pass actually approved — the caller announces it. */
export interface AutoApprovedJoinRequest {
	groupId: string;
	/** Normalized requester pubkey. */
	requester: string;
}

const inFlight = new Map<string, Promise<AutoApprovedJoinRequest[]>>();

/**
 * Approve the join requests one coordinator's enabled groups may approve right
 * now. Fire and forget from the join-request fetch; awaiting the same promise is
 * safe (the pass is single-flight per coordinator) and lets a caller order
 * notifications after it. A group lives on exactly one coordinator, so scoping
 * the pass there is what keeps a slow coordinator from delaying another's.
 */
export function autoApproveJoinRequests(
	coordinatorKey: string
): Promise<AutoApprovedJoinRequest[]> {
	const key = safeNormalizePubKey(coordinatorKey);
	return key ? runCoordinatorPass(key) : Promise.resolve([]);
}

function runCoordinatorPass(coordinatorKey: string): Promise<AutoApprovedJoinRequest[]> {
	const running = inFlight.get(coordinatorKey);
	if (running) return running;
	const pass = runAutoApprove(coordinatorKey).finally(() => {
		if (inFlight.get(coordinatorKey) === pass) inFlight.delete(coordinatorKey);
	});
	inFlight.set(coordinatorKey, pass);
	return pass;
}

async function runAutoApprove(coordinatorKey: string): Promise<AutoApprovedJoinRequest[]> {
	const approved: AutoApprovedJoinRequest[] = [];
	if (!browser) return approved;
	const account = manager.getActive();
	if (!account) return approved;
	const activePubkey = normalizePubKey(account.pubkey);
	// A backgrounded Commit with multi-device sync on would need a UI-bound signer
	// to re-publish the group document; leave those requests for the next
	// foreground pass instead of committing into a half-updated state.
	if (!canRunBackgroundWork()) return approved;
	if (
		isNativePlatform() &&
		document.visibilityState === 'hidden' &&
		isMultiDeviceActive(activePubkey)
	)
		return approved;
	await ensureGroupsLoaded();

	const byGroup = new Map<string, JoinRequestEntry[]>();
	for (const entry of listJoinRequests()) {
		if (entry.coordinatorKey !== coordinatorKey) continue;
		if (!chatAutoApproveStore.enabled.has(entry.groupId)) continue;
		const list = byGroup.get(entry.groupId) ?? [];
		list.push(entry);
		byGroup.set(entry.groupId, list);
	}

	for (const [groupId, entries] of byGroup) {
		const group = getChatGroup(groupId);
		if (!group) continue;
		// Admin-ness is re-checked here even though the switch is admin-only: a
		// local admin list can change between the toggle and this pass.
		if (!isGroupAdmin({ metadata: group.metadata, stablePubkey: activePubkey })) continue;

		let remainingEntries = entries;
		while (remainingEntries.length > 0 && chatAutoApproveStore.enabled.has(groupId)) {
			// Re-read the live list every batch: a request the admin dismissed or accepted
			// during the previous Commit must not be approved by the next one.
			const pending = new Set(listJoinRequests().map((entry) => entry.id));
			remainingEntries = remainingEntries.filter((entry) => pending.has(entry.id));
			if (remainingEntries.length === 0) break;

			let removed: string[];
			try {
				// Re-read every batch too: a removal made during the previous Commit must be
				// honoured by the next one. Without the history the guard cannot be honoured:
				// leave the group for a human.
				removed = await listRemovedPubkeys(groupId);
			} catch {
				break;
			}

			const members = new Set(memberPubkeys(groupId).map(normalizePubKey));
			// Already a member: the request is satisfied, so close it without inviting.
			// The manual accept's remove-then-re-add would churn the member for nothing.
			for (const entry of remainingEntries) {
				if (isJoinRequestSubmitting(entry.id)) continue;
				if (members.has(normalizePubKey(entry.requesterStablePubkey)))
					markJoinRequestAccepted(entry.id, groupId);
			}

			const selectionContext = {
				isAdmin: true,
				members: [...members],
				removed,
				attempts: Object.fromEntries(
					remainingEntries
						.filter((entry) => attempts.has(entry.id))
						.map((entry) => [entry.id, attempts.get(entry.id) ?? 0])
				),
				submitting: remainingEntries
					.filter((entry) => isJoinRequestSubmitting(entry.id))
					.map((entry) => entry.id)
			};
			const now = Date.now();
			const cap = getAutoApproveCap(groupId);
			const roomLeft = Math.max(0, cap - recentAdmissions(groupId, now).length);
			const targets = selectAutoApproveTargets(remainingEntries.map(toCandidate), {
				...selectionContext,
				capRemaining: roomLeft
			});
			if (targets.length === 0) {
				// Over the hourly cap: eligible requests wait for a person, and the
				// admin is told once an hour rather than on every pass.
				if (roomLeft === 0) {
					const eligible = selectAutoApproveTargets(remainingEntries.map(toCandidate), {
						...selectionContext,
						capRemaining: Number.MAX_SAFE_INTEGER
					});
					if (eligible.length > 0) {
						const said = capSaidByGroup[groupId];
						if (said === undefined || now - said >= AUTO_APPROVE_CAP_WINDOW_MS) {
							capSaidByGroup[groupId] = now;
							saveLimits();
							capNotices.push({ groupId, cap, waiting: eligible.length });
						}
					}
				}
				break;
			}

			// Mark the batch as being handled so the request cards disable themselves and
			// a manual accept cannot race this Commit into a remove-then-re-add.
			for (const target of targets) setJoinRequestSubmitting(target.id);
			try {
				const result = await inviteChatGroupMembers({
					groupId,
					targets: targets.map((target) => ({
						identifier: target.requester,
						expectedStablePubkey: target.requester
					}))
				});
				const failed = new Set(
					result.failures.map((failure) => normalizePubKey(failure.identifier))
				);
				const nowMembers = new Set(memberPubkeys(groupId).map(normalizePubKey));
				for (const target of targets) {
					// A failure means "not added by this Commit": either they are already a
					// member (nothing to do, mark the request handled) or the attempt is
					// counted and retried on the next pass.
					if (failed.has(target.requester)) {
						if (nowMembers.has(target.requester)) markJoinRequestAccepted(target.id, groupId);
						else attempts.set(target.id, (attempts.get(target.id) ?? 0) + 1);
						continue;
					}
					markJoinRequestAccepted(target.id, groupId);
					approved.push({ groupId, requester: target.requester });
					// Counted per device from its own commits, as Staircase's cap does.
					const admitted = admittedByGroup[groupId] ?? [];
					admitted.push(Date.now());
					admittedByGroup[groupId] = admitted;
				}
				saveLimits();
				// A duplicate request from someone just approved would stay pending and be
				// announced as "wants to join" right after the approval: close every request
				// whose requester is a member now.
				const handled = new Set(targets.map((target) => target.id));
				for (const entry of remainingEntries) {
					if (handled.has(entry.id)) continue;
					if (nowMembers.has(normalizePubKey(entry.requesterStablePubkey)))
						markJoinRequestAccepted(entry.id, groupId);
				}
			} catch (error) {
				// The whole batch failed to commit: count an attempt for every target so a
				// persistently broken group cannot retry forever. One unhealthy group must
				// not stop the others; the next pass retries.
				for (const target of targets) attempts.set(target.id, (attempts.get(target.id) ?? 0) + 1);
				console.warn('Auto-approve failed', error instanceof Error ? error.message : error);
			} finally {
				for (const target of targets) clearJoinRequestSubmitting(target.id);
			}
			// Attempt each request at most once per drain. Failed requests stay pending
			// for the next pass; later batches continue without waiting for them.
			const processed = new Set(targets.map((target) => target.id));
			const currentMembers = new Set(memberPubkeys(groupId).map(normalizePubKey));
			remainingEntries = remainingEntries.filter(
				(entry) =>
					!processed.has(entry.id) &&
					!currentMembers.has(normalizePubKey(entry.requesterStablePubkey))
			);
		}
	}
	return approved;
}
