import { describe, expect, test } from 'vitest';
import { verifyEvent } from 'nostr-tools/pure';
import { bytesToHex } from 'nostr-tools/utils';
import { deriveTipDocKeys, TIP_DOC_KIND } from '$lib/services/tipDoc';

const DEK = '11'.repeat(32);

describe('TipDocKeys', () => {
	test('matches the Staircase golden vectors for read and emoji salts', () => {
		const read = deriveTipDocKeys(DEK, 'staircase/read/v1')!;
		expect(bytesToHex(read.privateKey)).toBe(
			'32c7233dc73508420b595d392fdbea524e44c94b1d23562d783fd626323659b9'
		);
		expect(read.pubkey).toBe('1715d59a80a1a00fdaf21b0fe2d9fcdb64d17faac79feffad7bc06e74cc4fb17');
		expect(read.dTag).toBe('94251eacd50bcf7abdcf9e747828d9bd');

		const emoji = deriveTipDocKeys(DEK, 'staircase/emoji/v1')!;
		expect(bytesToHex(emoji.privateKey)).toBe(
			'a6dcd62876200e531259eed11baaaecebd90a135f468392d584b627e8a0abbcf'
		);
		expect(emoji.pubkey).toBe('10e03b01637dcd4934a62f2404640aa676231ad2a382522191cd2e6df30cff41');
		expect(emoji.dTag).toBe('4d57c2120cd2a4e6b9cf015c70634442');
	});

	test('seals to itself and signs a tip-shaped replaceable event', () => {
		const keys = deriveTipDocKeys(DEK, 'staircase/read/v1')!;
		expect(keys.open(keys.seal('{"v":1,"m":{}}'))).toBe('{"v":1,"m":{}}');
		expect(() => keys.open('not a nip44 payload')).toThrow();

		const event = keys.signEvent(1_700_000_000, TIP_DOC_KIND, '{"v":1,"m":{}}');
		expect(event.kind).toBe(30078);
		expect(event.pubkey).toBe(keys.pubkey);
		expect(event.created_at).toBe(1_700_000_000);
		expect(event.tags).toEqual([['d', keys.dTag]]);
		expect(verifyEvent(event)).toBe(true);
		expect(keys.open(event.content)).toBe('{"v":1,"m":{}}');
	});

	test('rejects malformed DEKs', () => {
		expect(deriveTipDocKeys('not-hex', 'salt')).toBeNull();
		expect(deriveTipDocKeys('11'.repeat(31), 'salt')).toBeNull();
	});
});
