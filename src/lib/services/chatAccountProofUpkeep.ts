import {
	decodeStoredGroupState,
	getChatGroup,
	postOwnLeafAccountProofCommit
} from '$lib/services/chatGroups.svelte';
import { requireActiveAccount } from '$lib/services/chatRuntime';
import {
	cacheOwnProof,
	getCachedOwnProof,
	ownUnprovedLeaf,
	requestAccountIdentityProof
} from '$lib/services/chatAccountIdentityProof';
import { normalizePubKey } from '$lib/utils';

const IDLE_DELAY_MS = 10_000;

const pendingGroupIds = new Set<string>();
let timer: ReturnType<typeof setTimeout> | undefined;
let sessionAccount: string | null = null;
let signerDisabled = false;

function userIsWriting(): boolean {
	if (typeof document === 'undefined') return false;
	if (document.visibilityState !== 'visible') return true;
	const el = document.activeElement as HTMLElement | null;
	return Boolean(
		el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' || el.isContentEditable)
	);
}

function scheduleNext(): void {
	if (timer !== undefined || pendingGroupIds.size === 0) return;
	timer = setTimeout(() => {
		timer = undefined;
		void flushNext();
	}, IDLE_DELAY_MS);
}

async function flushNext(): Promise<void> {
	const groupId = pendingGroupIds.values().next().value;
	if (!groupId || sessionAccount === null) return;
	// Never author an epoch-bumping Commit while the user is typing or away.
	if (userIsWriting()) {
		scheduleNext();
		return;
	}

	pendingGroupIds.delete(groupId);
	const accountHex = sessionAccount;
	try {
		const account = requireActiveAccount('Logged out');
		if (normalizePubKey(account.pubkey) !== accountHex) return;
		const group = getChatGroup(groupId);
		const leaf = group ? ownUnprovedLeaf(decodeStoredGroupState(group), accountHex) : null;
		if (!leaf) return;

		let proof = getCachedOwnProof(accountHex, leaf.signaturePublicKey);
		if (!proof && !signerDisabled) {
			try {
				// Signed off the group lock; cached for every future update of this leaf.
				proof = await requestAccountIdentityProof(
					account.signer,
					accountHex,
					leaf.signaturePublicKey
				);
				cacheOwnProof(accountHex, leaf.signaturePublicKey, proof);
			} catch {
				signerDisabled = true;
			}
		}
		if (proof && sessionAccount === accountHex) {
			await postOwnLeafAccountProofCommit(groupId, proof);
		}
	} catch {
		// Best effort: a skipped or failed post retries on the next visit to the group.
	} finally {
		scheduleNext();
	}
}

/** Cheap per-group hook called when a group page opens. Only queues; the flush
 *  itself waits until the user is idle and never runs a timer on an empty queue. */
export function queueOwnLeafProofOnOpen(groupId: string, pubkey: string): void {
	const account = normalizePubKey(pubkey);
	if (sessionAccount !== account) {
		if (timer !== undefined) clearTimeout(timer);
		timer = undefined;
		pendingGroupIds.clear();
		signerDisabled = false;
		sessionAccount = account;
	}
	try {
		const group = getChatGroup(groupId);
		if (!group || !ownUnprovedLeaf(decodeStoredGroupState(group), account)) return;
	} catch {
		return;
	}
	pendingGroupIds.add(groupId);
	scheduleNext();
}
