/**
 * Per-owner record of what the native group-metadata cache already holds:
 * round-trips per owner, keeps owners apart, and survives a malformed payload.
 */
import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

const harness = vi.hoisted(() => ({ storage: new Map<string, string>() }));

vi.mock('$app/environment', () => ({ browser: true }));

type SentModule = typeof import('./nativeGroupMetaSent');
let sentModule: SentModule;

const OWNER = 'dd'.repeat(32);
const OTHER_OWNER = 'ee'.repeat(32);

beforeAll(async () => {
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => harness.storage.get(key) ?? null,
		setItem: (key: string, value: string) => void harness.storage.set(key, value),
		removeItem: (key: string) => void harness.storage.delete(key)
	});
	sentModule = await import('./nativeGroupMetaSent');
}, 30_000);

beforeEach(() => {
	harness.storage.clear();
});

describe('nativeGroupMetaSent', () => {
	test('round-trips entries per owner without leaking between owners', () => {
		const sent = new Map([
			['group-a', { sig: 'title::src::{}', at: 1 }],
			['group-b', { sig: 'other::src::{}', at: 2 }]
		]);
		sentModule.saveSentGroupMeta(OWNER, sent);

		expect(sentModule.loadSentGroupMeta(OWNER)).toEqual(sent);
		expect(sentModule.loadSentGroupMeta(OTHER_OWNER).size).toBe(0);
	});

	test('drops entries with a malformed shape and unreadable payloads', () => {
		harness.storage.set(`cordn-native-group-meta-sent:${OWNER}`, JSON.stringify({ 'group-a': 1 }));
		expect(sentModule.loadSentGroupMeta(OWNER).size).toBe(0);

		harness.storage.set(`cordn-native-group-meta-sent:${OWNER}`, '{not json');
		expect(sentModule.loadSentGroupMeta(OWNER).size).toBe(0);
	});

	test('deleting an owner leaves the other owner untouched', () => {
		sentModule.saveSentGroupMeta(OWNER, new Map([['group-a', { sig: 'a', at: 1 }]]));
		sentModule.saveSentGroupMeta(OTHER_OWNER, new Map([['group-b', { sig: 'b', at: 1 }]]));

		sentModule.deleteSentGroupMetaForOwner(OWNER);

		expect(sentModule.loadSentGroupMeta(OWNER).size).toBe(0);
		expect(sentModule.loadSentGroupMeta(OTHER_OWNER).size).toBe(1);
	});
});
