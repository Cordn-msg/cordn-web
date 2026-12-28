import { browser } from '$app/environment';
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
	fetchJoinRequestsForAdminGroups,
	hasJoinRequestBeenAnsweredSince,
	isJoinRequestSubmitting,
	listJoinRequests,
	markJoinRequestAccepted,
	setJoinRequestSubmitting,
	type JoinRequestEntry
} from '$lib/services/chatJoinRequests.svelte';
import {
	AUTO_APPROVE_CAP_WINDOW_MS,
	AUTO_REPAIR_WINDOW_MS,
	DEFAULT_AUTO_APPROVE_HOURLY_CAP,
	MAX_AUTO_APPROVE_ATTEMPTS,
	MAX_AUTO_APPROVE_BATCH_SIZE,
	normalizeAutoApproveCap,
	selectAutoApproveTargets,
	type AutoApproveCandidate
} from '$lib/services/chatAutoApprovePolicy';
import { manager } from '$lib/services/accountManager.svelte';
import { isMultiDeviceActive } from '$lib/services/multiDevice.svelte';
import { canRunBackgroundWork, isNativePlatform } from '$lib/services/nativeBridge';
import { normalizePubKey, safeNormalizePubKey } from '$lib/utils';
import {
	deleteFolderDocForOwner,
	editFolderDoc,
	getFolderDoc,
	loadFolderDocForOwner
} from '$lib/services/chatFolderDoc.svelte';
import {
	admitCapOf,
	autoAdmitOf,
	setAdmitCap as setDocAdmitCap,
	setAutoAdmit
} from '$lib/services/folderDoc';

/**
 * Per-group "auto-approve join requests" switches and hourly caps, carried in
 * the synced folder document. A group is either on or off: turning it on
 * applies to whatever is already waiting as well as to what arrives next.
 *
 * The pass runs wherever join requests are fetched (web tab, Android app), and
 * drains each group in serial batches of up to 15 requests — one Commit + one
 * Welcome per batch, the same batching a manual multi-select invite uses. It
 * uses one atomic replace commit for a member asking to be repaired, never a
 * remove-then-re-add churn, and does that at most once per person per day.
 *
 * A pass is scoped to ONE coordinator's requests: a slow or offline coordinator
 * must never delay the approval of another's, so the single-flight is per
 * coordinator rather than one global pass.
 */
const STORAGE_KEY = 'cordn-chat-auto-approve';
const LIMITS_STORAGE_KEY = 'cordn-chat-auto-approve-limits';

let activeLimitsStorageKey = getLimitsStorageKey();

/** This device's auto-admitted newcomers per chat (ms timestamps, last hour only). */
let admittedByGroup: Record<string, number[]> = {};
/** Last time the admin was told a chat's cap was reached, per chat. */
let capSaidByGroup: Record<string, number> = {};
/** Last automatic repair re-add per chat and requester (this device's clock). */
let repairedByGroup: Record<string, Record<string, number>> = {};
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
	try {
		localStorage.setItem(
			activeLimitsStorageKey,
			JSON.stringify({
				admitted: admittedByGroup,
				capSaid: capSaidByGroup,
				repaired: repairedByGroup
			})
		);
	} catch {
		// Limits are a guard, not the history: a full quota must not break approval.
	}
}

function loadLimits(ownerPubkey?: string) {
	admittedByGroup = {};
	capSaidByGroup = {};
	repairedByGroup = {};
	try {
		const raw = localStorage.getItem(getLimitsStorageKey(ownerPubkey));
		const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
		if (parsed && typeof parsed === 'object') {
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
			if (parsed.repaired && typeof parsed.repaired === 'object') {
				for (const [groupId, value] of Object.entries(parsed.repaired as Record<string, unknown>)) {
					if (!value || typeof value !== 'object') continue;
					const byRequester: Record<string, number> = {};
					for (const [requester, at] of Object.entries(value as Record<string, unknown>)) {
						if (typeof at === 'number') byRequester[requester] = at;
					}
					repairedByGroup[groupId] = byRequester;
				}
			}
		}
	} catch {
		// Malformed limits fall back to no admissions and the default cap.
	}
}

function recentAdmissions(groupId: string, now: number): number[] {
	const cutoff = now - AUTO_APPROVE_CAP_WINDOW_MS;
	const kept = (admittedByGroup[groupId] ?? []).filter((at) => at > cutoff);
	admittedByGroup[groupId] = kept;
	return kept;
}

export function getAutoApproveCap(groupId: string): number {
	return normalizeAutoApproveCap(admitCapOf(getFolderDoc(), groupId) || undefined);
}

export function setAutoApproveCap(groupId: string, cap: number): void {
	const normalized = normalizeAutoApproveCap(cap);
	const wireCap = normalized === DEFAULT_AUTO_APPROVE_HOURLY_CAP ? 0 : normalized;
	editFolderDoc((doc, nowSeconds, by) => setDocAdmitCap(doc, groupId, wireCap, nowSeconds, by));
}

/** Notices from cap-hit passes since the last call (each chat at most once an hour). */
export function drainAutoApproveCapNotices(): AutoApproveCapNotice[] {
	return capNotices.splice(0);
}

export function loadChatAutoApproveForOwner(ownerPubkey?: string) {
	if (!browser) return;
	loadFolderDocForOwner(ownerPubkey);
	activeLimitsStorageKey = getLimitsStorageKey(ownerPubkey);
	loadLimits(ownerPubkey);
}

export function deleteChatAutoApproveForOwner(ownerPubkey: string) {
	if (!browser) return;
	localStorage.removeItem(getStorageKey(ownerPubkey));
	localStorage.removeItem(getLimitsStorageKey(ownerPubkey));
	deleteFolderDocForOwner(ownerPubkey);
	if (activeLimitsStorageKey === getLimitsStorageKey(ownerPubkey)) {
		activeLimitsStorageKey = getLimitsStorageKey(undefined);
		admittedByGroup = {};
		capSaidByGroup = {};
		repairedByGroup = {};
	}
}

export function isAutoApproveEnabled(groupId: string): boolean {
	return autoAdmitOf(getFolderDoc(), groupId);
}

/** Turning it on applies to whatever is already waiting as well as what is not yet synced. */
export function setAutoApproveEnabled(groupId: string, enabled: boolean) {
	editFolderDoc((doc, nowSeconds, by) => setAutoAdmit(doc, groupId, enabled, nowSeconds, by));
}

/** Session attempts per request, so a persistently failing request is left for a human. */
const attempts = new Map<string, number>();

/**
 * Pubkeys the durable history currently holds as turned away: removed by
 * someone else and not let back in since. Read from storage, not the live
 * window: a removal older than the window would otherwise let the next request
 * undo it; a later member-added clears it again (matching Staircase's
 * TurnedAwayRecord, so a removed-and-legitimately-re-added member can still be
 * repaired). A self-leave is not a removal.
 */
async function listTurnedAwayPubkeys(groupId: string, activePubkey: string): Promise<string[]> {
	const storage = await getChatStorage();
	const rows = await storage.getGroupMessagesByKinds(groupId, [SYSTEM_MESSAGE_KIND]);
	const own = normalizePubKey(activePubkey);
	const held = new Set<string>();
	for (const message of [...rows].sort((a, b) => (a.cursor ?? 0) - (b.cursor ?? 0))) {
		if (message.kind !== SYSTEM_MESSAGE_KIND) continue;
		try {
			const data = JSON.parse(message.content) as {
				systemKind?: string;
				target?: string;
				committer?: string;
			};
			const target = data.target ? normalizePubKey(data.target) : '';
			if (!target || target === own) continue;
			if (data.systemKind === 'member-removed') {
				const committer = data.committer
					? normalizePubKey(data.committer)
					: message.sender
						? normalizePubKey(message.sender)
						: '';
				if (committer && committer === target) continue;
				held.add(target);
			} else if (data.systemKind === 'member-added' || data.systemKind === 'member-readded') {
				held.delete(target);
			}
		} catch {
			// A malformed system row is presentation noise, never a reason to throw.
		}
	}
	return [...held];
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
	/** True when an existing member's place was replaced (a repair request). */
	repair?: boolean;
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

/**
 * Staircase's collisionWait: linked admin devices share one MLS leaf with no
 * leader election, so two devices auto-approving at the same moment would
 * author same-epoch Commits. A random 2–10 s pause before committing lets one
 * device go first and the other's post-pause catch-up/settled pass see it.
 */
async function collisionPause(multiDevice: boolean): Promise<void> {
	if (!multiDevice) return;
	const delayMs = 2_000 + Math.floor(Math.random() * 8_000);
	await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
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
		if (!autoAdmitOf(getFolderDoc(), entry.groupId)) continue;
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
		while (remainingEntries.length > 0 && autoAdmitOf(getFolderDoc(), groupId)) {
			// Staircase settled(): pause on linked accounts to avoid same-leaf races,
			// re-check the synced switch, refresh coordinator requests and re-read
			// the live list so dismissed/acked requests are never approved here.
			await collisionPause(isMultiDeviceActive(activePubkey));
			if (!autoAdmitOf(getFolderDoc(), groupId)) break;
			await Promise.resolve()
				.then(() => fetchJoinRequestsForAdminGroups(coordinatorKey, { force: true }))
				.catch(() => {});
			if (!autoAdmitOf(getFolderDoc(), groupId)) break;
			const pending = new Map(listJoinRequests().map((entry) => [entry.id, entry]));
			remainingEntries = remainingEntries
				.map((entry) => pending.get(entry.id))
				.filter((entry): entry is JoinRequestEntry => Boolean(entry));
			if (remainingEntries.length === 0) break;

			let removed: string[];
			try {
				// Re-read every batch too: a removal made during the previous Commit must be
				// honoured by the next one. Without the history the guard cannot be honoured:
				// leave the group for a human.
				removed = await listTurnedAwayPubkeys(groupId, activePubkey);
			} catch {
				break;
			}
			const turnedAway = new Set(removed.map(normalizePubKey));

			const members = new Set(memberPubkeys(groupId).map(normalizePubKey));
			// A requester who is already a member is asking for a repair: their own
			// copy of the group stopped working. Replace their place in ONE Commit
			// (never close the request as "already handled") and guard against
			// looping a re-add more than once per person per day.
			const memberEntries = remainingEntries.filter((entry) =>
				members.has(normalizePubKey(entry.requesterStablePubkey))
			);
			remainingEntries = remainingEntries.filter(
				(entry) => !members.has(normalizePubKey(entry.requesterStablePubkey))
			);
			const now = Date.now();
			const repairTargets: JoinRequestEntry[] = [];
			const seenRepairers = new Set<string>();
			for (const entry of [...memberEntries].sort((a, b) => a.at - b.at)) {
				const requester = normalizePubKey(entry.requesterStablePubkey);
				if (!requester || seenRepairers.has(requester)) continue;
				if (turnedAway.has(requester)) continue;
				if (isJoinRequestSubmitting(entry.id)) continue;
				if ((attempts.get(entry.id) ?? 0) >= MAX_AUTO_APPROVE_ATTEMPTS) continue;
				const lastRepair = repairedByGroup[groupId]?.[requester];
				if (lastRepair !== undefined && now - lastRepair < AUTO_REPAIR_WINDOW_MS) continue;
				seenRepairers.add(requester);
				repairTargets.push(entry);
				if (repairTargets.length >= MAX_AUTO_APPROVE_BATCH_SIZE) break;
			}
			if (repairTargets.length > 0) {
				for (const target of repairTargets) setJoinRequestSubmitting(target.id);
				try {
					const repairInviteTargets = repairTargets.map((target) => ({
						// Consume the request's named key package (repair uses the shared
						// last-resort key so linked devices can open the Welcome), falling
						// back to identity consume if that ref was rotated away.
						identifier: target.kpRef || normalizePubKey(target.requesterStablePubkey),
						fallbackIdentifier: normalizePubKey(target.requesterStablePubkey),
						expectedStablePubkey: normalizePubKey(target.requesterStablePubkey)
					}));
					const requesterByIdentifier = new Map(
						repairInviteTargets.map((t) => [t.identifier, t.expectedStablePubkey])
					);
					const requestAtByRequester = new Map(
						repairTargets.map((t) => [normalizePubKey(t.requesterStablePubkey), t.at])
					);
					const result = await inviteChatGroupMembers({
						groupId,
						targets: repairInviteTargets,
						replaceExisting: true,
						skipGreeting: true,
						// Staircase letInSince re-checked after pre-commit catch-up: skip a
						// target another admin/device already let in since the request.
						stillWanted: async (targetStablePubkey) => {
							const at = requestAtByRequester.get(targetStablePubkey);
							if (at === undefined) return true;
							return !(await hasJoinRequestBeenAnsweredSince(groupId, targetStablePubkey, at));
						}
					});
					const failed = new Set(
						result.failures.map((failure) =>
							normalizePubKey(requesterByIdentifier.get(failure.identifier) ?? failure.identifier)
						)
					);
					const skipped = new Set((result.skipped ?? []).map(normalizePubKey));
					for (const target of repairTargets) {
						const requester = normalizePubKey(target.requesterStablePubkey);
						if (failed.has(requester)) {
							attempts.set(target.id, (attempts.get(target.id) ?? 0) + 1);
							continue;
						}
						markJoinRequestAccepted(target.id, groupId);
						// Already let in by someone else: retire without re-publishing or
						// counting against this device's own repair window.
						if (!skipped.has(requester)) {
							approved.push({ groupId, requester, repair: true });
							repairedByGroup[groupId] = {
								...(repairedByGroup[groupId] ?? {}),
								[requester]: Date.now()
							};
						}
						// Duplicate pending requests from the same person are settled too.
						for (const duplicate of memberEntries) {
							if (
								normalizePubKey(duplicate.requesterStablePubkey) === requester &&
								duplicate.id !== target.id
							)
								markJoinRequestAccepted(duplicate.id, groupId);
						}
					}
					saveLimits();
				} catch (error) {
					for (const target of repairTargets)
						attempts.set(target.id, (attempts.get(target.id) ?? 0) + 1);
					console.warn(
						'Auto-approve repair failed',
						error instanceof Error ? error.message : error
					);
				} finally {
					for (const target of repairTargets) clearJoinRequestSubmitting(target.id);
				}
			}
			if (remainingEntries.length === 0) break;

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
				const entryById = new Map(remainingEntries.map((entry) => [entry.id, entry]));
				const newcomerInviteTargets = targets.map((target) => ({
					// Consume the key package the request names (falling back to identity
					// consume if rotated away), same as manual acceptJoinRequest.
					identifier: entryById.get(target.id)?.kpRef || target.requester,
					fallbackIdentifier: target.requester,
					expectedStablePubkey: target.requester
				}));
				const requesterByIdentifier = new Map(
					newcomerInviteTargets.map((t) => [t.identifier, t.expectedStablePubkey])
				);
				const result = await inviteChatGroupMembers({
					groupId,
					targets: newcomerInviteTargets,
					stillWanted: async (target) => {
						if (memberPubkeys(groupId).some((pk) => normalizePubKey(pk) === target)) return false;
						const candidate = targets.find((t) => t.requester === target);
						if (!candidate) return true;
						return !(await hasJoinRequestBeenAnsweredSince(groupId, target, candidate.at));
					}
				});
				const failed = new Set(
					result.failures.map((failure) =>
						normalizePubKey(requesterByIdentifier.get(failure.identifier) ?? failure.identifier)
					)
				);
				const skipped = new Set((result.skipped ?? []).map(normalizePubKey));
				const nowMembers = new Set(memberPubkeys(groupId).map(normalizePubKey));
				for (const target of targets) {
					if (skipped.has(target.requester) && !failed.has(target.requester)) {
						// Already let in by someone else: close the request without spending
						// hourly cap or sending a second approval notice.
						markJoinRequestAccepted(target.id, groupId);
						continue;
					}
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
