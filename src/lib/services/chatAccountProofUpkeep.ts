import {
	decodeStoredGroupState,
	getChatGroup,
	listChatGroups,
	postOwnLeafAccountProofCommit
} from '$lib/services/chatGroups.svelte';
import { requireActiveAccount } from '$lib/services/chatRuntime';
import {
	cacheOwnProof,
	getCachedOwnProof,
	ownUnprovedLeaf,
	requestAccountIdentityProof
} from '$lib/services/chatAccountIdentityProof';

const INITIAL_DELAY_MS = 20_000;
const PASS_IDLE_DELAY_MS = 60_000;
const GROUP_GAP_MIN_MS = 10_000;
const GROUP_GAP_JITTER_MS = 10_000;
const RETRY_DELAYS_MS = [60_000, 300_000, 900_000];

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) {
			resolve();
			return;
		}
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener('abort', done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal.addEventListener('abort', done, { once: true });
	});
}

function randomGroupGapMs(): number {
	return GROUP_GAP_MIN_MS + Math.floor(Math.random() * GROUP_GAP_JITTER_MS);
}

/** Starts gentle background proof upkeep for one account. Returns a stopper. */
export function startAccountProofUpkeep(accountHex: string): () => void {
	const account = accountHex.trim().toLowerCase();
	const controller = new AbortController();
	const { signal } = controller;

	void (async () => {
		const attempts = new Map<string, number>();
		const nextAllowedAt = new Map<string, number>();
		let signerDisabled = false;

		await sleep(INITIAL_DELAY_MS, signal);
		while (!signal.aborted) {
			const now = Date.now();
			const candidates = listChatGroups().filter((group) => {
				if (group.status === 'removed' || group.status === 'poisoned') return false;
				if (now < (nextAllowedAt.get(group.id) ?? 0)) return false;
				if ((attempts.get(group.id) ?? 0) >= RETRY_DELAYS_MS.length + 1) return false;
				try {
					return ownUnprovedLeaf(decodeStoredGroupState(group), account) !== null;
				} catch {
					return false;
				}
			});

			for (const candidate of candidates) {
				if (signal.aborted) return;
				try {
					const active = requireActiveAccount('Logged out');
					if (active.pubkey.toLowerCase() !== account) return;

					// Sign BEFORE entering the group lock; reuse cached proof when present.
					const currentGroup = getChatGroup(candidate.id);
					if (!currentGroup) continue;
					const ownLeaf = ownUnprovedLeaf(decodeStoredGroupState(currentGroup), account);
					if (!ownLeaf) continue;
					let proof = getCachedOwnProof(account, ownLeaf.signaturePublicKey);
					if (!proof) {
						if (signerDisabled) break;
						try {
							proof = await requestAccountIdentityProof(
								active.signer,
								account,
								ownLeaf.signaturePublicKey
							);
							cacheOwnProof(account, ownLeaf.signaturePublicKey, proof);
						} catch {
							// One declined or failed signer prompt ends background auto-signing
							// for this session; KP mint / manual flows are unaffected.
							signerDisabled = true;
							break;
						}
					}
					if (signal.aborted) return;

					const result = await postOwnLeafAccountProofCommit(candidate.id, proof);
					if (result === 'posted') {
						attempts.delete(candidate.id);
						nextAllowedAt.delete(candidate.id);
					} else {
						throw new Error('skipped');
					}
				} catch {
					const count = (attempts.get(candidate.id) ?? 0) + 1;
					attempts.set(candidate.id, count);
					const delay =
						RETRY_DELAYS_MS[Math.min(count - 1, RETRY_DELAYS_MS.length - 1)] ?? PASS_IDLE_DELAY_MS;
					nextAllowedAt.set(candidate.id, Date.now() + delay);
				}
				await sleep(randomGroupGapMs(), signal);
			}

			if (!signal.aborted) await sleep(PASS_IDLE_DELAY_MS, signal);
		}
	})();

	return () => controller.abort();
}
