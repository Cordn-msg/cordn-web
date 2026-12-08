import { describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import type { NostrEvent } from 'nostr-tools/pure';
import {
	PEOPLE_SEARCH_OBSERVER,
	isKeyLikeQuery,
	peopleFromEvents,
	peopleSearchQuery
} from './peopleSearch';

const secret = generateSecretKey();
const pubkey = getPublicKey(secret);

function profile(createdAt: number, name: string): NostrEvent {
	return finalizeEvent(
		{ kind: 0, created_at: createdAt, tags: [], content: JSON.stringify({ name }) },
		secret
	) as NostrEvent;
}

describe('people search', () => {
	it('refuses key material as a query', () => {
		expect(isKeyLikeQuery(`  nsec1${'a'.repeat(58)}`)).toBe(true);
		expect(isKeyLikeQuery(`  ncryptsec1${'a'.repeat(58)}`)).toBe(true);
		expect(isKeyLikeQuery('A'.repeat(64))).toBe(true);
		expect(isKeyLikeQuery('alice')).toBe(false);
	});

	it('asks through the house observer', () => {
		expect(peopleSearchQuery('  alice  ')).toBe(`alice observer:${PEOPLE_SEARCH_OBSERVER}`);
	});

	it('keeps the newest verified copy once per pubkey and drops wrong kinds', () => {
		const old = profile(10, 'Old');
		const fresh = profile(20, 'Fresh');
		const other = finalizeEvent(
			{ kind: 1, created_at: 30, tags: [], content: 'not a profile' },
			secret
		) as NostrEvent;
		// A JSON round trip drops nostr-tools' verified marker; a spread keeps it,
		// so this forgery only fails verification as a real wire event would.
		const forged = {
			...JSON.parse(JSON.stringify(profile(40, 'Forged'))),
			sig: '00'.repeat(64)
		} as NostrEvent;

		const hits = peopleFromEvents([old, other, fresh, forged]);

		expect(hits).toHaveLength(1);
		expect(hits[0].pubkey).toBe(pubkey);
		expect(JSON.parse(hits[0].event.content).name).toBe('Fresh');
	});
});
