import { browser } from '$app/environment';
import { safeNormalizePubKey } from '$lib/utils';

/**
 * What the native group-metadata cache already holds, remembered across
 * launches so an unchanged group is not re-rasterized and re-pushed on every
 * cold start (that was ~97 96×96 canvas encodes, ~1.7 s of main-thread time
 * and ~1.3 MB over the bridge per launch). One localStorage key per owner.
 */
const STORAGE_KEY = 'cordn-native-group-meta-sent';

/** A push older than this is re-sent, so an avatar that changed behind the
 * same URL is refreshed without waiting for a metadata change. */
export const SENT_GROUP_META_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface SentGroupMeta {
	/** title + icon source + resolved member labels, as pushed */
	sig: string;
	at: number;
}

/** Callers pass whatever pubkey form they hold; keys must not depend on it. */
function storageKey(ownerPubkey: string) {
	return `${STORAGE_KEY}:${safeNormalizePubKey(ownerPubkey) || ownerPubkey.trim().toLowerCase()}`;
}

export function loadSentGroupMeta(ownerPubkey: string): Map<string, SentGroupMeta> {
	const sent = new Map<string, SentGroupMeta>();
	if (!browser || !ownerPubkey) return sent;
	try {
		const raw = localStorage.getItem(storageKey(ownerPubkey));
		if (!raw) return sent;
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== 'object') return sent;
		for (const [gid, entry] of Object.entries(parsed as Record<string, unknown>)) {
			const { sig, at } = (entry ?? {}) as Partial<SentGroupMeta>;
			if (typeof sig === 'string' && typeof at === 'number') sent.set(gid, { sig, at });
		}
	} catch {
		// unreadable payload — start empty and re-push everything
	}
	return sent;
}

export function saveSentGroupMeta(ownerPubkey: string, sent: Map<string, SentGroupMeta>): void {
	if (!browser || !ownerPubkey) return;
	try {
		localStorage.setItem(storageKey(ownerPubkey), JSON.stringify(Object.fromEntries(sent)));
	} catch {
		// quota/unavailable — the next launch just re-pushes
	}
}

export function deleteSentGroupMetaForOwner(ownerPubkey: string): void {
	if (!browser) return;
	try {
		localStorage.removeItem(storageKey(ownerPubkey));
	} catch {
		// storage unavailable — nothing to remove
	}
}

const SEEDED_ACCOUNT_KEY = 'cordn-native-seed-account';

/**
 * Remember which account the native group table was last seeded for. Seeding a
 * different account drops the rows held for the previous one, so its remembered
 * signatures stop describing what is actually cached and must be forgotten.
 */
export function markNativeSeededAccount(accountPubkey: string): void {
	const account = safeNormalizePubKey(accountPubkey) || accountPubkey.trim().toLowerCase();
	if (!browser || !account) return;
	try {
		const previous = localStorage.getItem(SEEDED_ACCOUNT_KEY);
		if (previous && previous !== account) deleteSentGroupMetaForOwner(previous);
		localStorage.setItem(SEEDED_ACCOUNT_KEY, account);
	} catch {
		// unwritable/unreadable marker only costs a full re-push on the next launch
	}
}
