import { verifyEvent, type NostrEvent } from 'nostr-tools/pure';
import { normalizePubKey } from '$lib/utils';

/** Brainstorm's search relay; a NIP-50 read ranked through an observer. */
export const PEOPLE_SEARCH_RELAYS = ['wss://search.brainstorm.world'];
/**
 * Brainstorm's house observer: the web-of-trust perspective a signed-out read
 * is ranked through (its NIP-11 discovery names it). A read without it is
 * refused, so it is not optional.
 */
export const PEOPLE_SEARCH_OBSERVER =
	'be7bf5de068c1d842ed34a7c270507ec940f5ea51671cfd062a95e9d09420d0a';
export const PEOPLE_SEARCH_LIMIT = 60;
export const MIN_PEOPLE_SEARCH_LENGTH = 2;

export type PeopleSearchHit = { pubkey: string; event: NostrEvent };

/**
 * Key material is never a query: an nsec, an encrypted nsec, or a bare 64-hex
 * string (a secret key and a pubkey are indistinguishable) must not reach a
 * relay or a log line.
 */
export function isKeyLikeQuery(query: string): boolean {
	const normalized = query.trim().toLowerCase();
	return (
		normalized.startsWith('nsec1') ||
		normalized.startsWith('ncryptsec1') ||
		/^[0-9a-f]{64}$/.test(normalized)
	);
}

/** The query a relay search is asked with: the words, ranked through the observer. */
export function peopleSearchQuery(query: string): string {
	return `${query.trim()} observer:${PEOPLE_SEARCH_OBSERVER}`;
}

/**
 * Signature-checked kind-0 hits in the relay's own rank order. A pubkey appears
 * once, with its newest copy: a later profile update from another relay must
 * not lose to a stale one that ranked first.
 */
export function peopleFromEvents(events: readonly NostrEvent[]): PeopleSearchHit[] {
	const hits = new Map<string, NostrEvent>();
	for (const event of events) {
		if (event.kind !== 0 || !verifyEvent(event)) continue;
		const previous = hits.get(event.pubkey);
		if (!previous || event.created_at > previous.created_at) hits.set(event.pubkey, event);
	}
	return [...hits.entries()].map(([pubkey, event]) => ({
		pubkey: normalizePubKey(pubkey),
		event
	}));
}
