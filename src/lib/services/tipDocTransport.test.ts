import { describe, expect, test } from 'vitest';
import { finalizeEvent } from 'nostr-tools/pure';
import type { Filter } from 'applesauce-core/helpers';
import type { NostrEvent } from 'nostr-tools';
import { deriveTipDocKeys } from '$lib/services/tipDoc';
import {
	relayRefusesKind,
	TipDocTransport,
	type TipDocIo,
	type TipDocPublishReply
} from '$lib/services/tipDocTransport';

const keys = deriveTipDocKeys('11'.repeat(32), 'staircase/read/v1')!;

function fakeIo(overrides: Partial<TipDocIo> = {}): TipDocIo {
	return {
		async newest() {
			return { answered: true };
		},
		follow(_relays, _filter, handlers) {
			queueMicrotask(() => handlers.onEnd());
			return () => {};
		},
		async publish(relays): Promise<TipDocPublishReply[]> {
			return relays.map((relay) => ({ relay, ok: true, message: '' }));
		},
		...overrides
	};
}

describe('TipDocTransport', () => {
	test('recognises kind refusals with Staircase wording', () => {
		expect(relayRefusesKind('blocked: kind 30078 is not allowed')).toBe(true);
		expect(relayRefusesKind('rejected: blocked: event kind not allowed')).toBe(true);
		expect(relayRefusesKind('rate-limited: slow down')).toBe(false);
		expect(relayRefusesKind('error: could not connect')).toBe(false);
		expect(relayRefusesKind('blocked: you are banned')).toBe(false);
		expect(relayRefusesKind('ok')).toBe(false);
	});

	test('signs and publishes, remembering relays that refuse the kind', async () => {
		const seen: string[][] = [];
		const io = fakeIo({
			async publish(relays) {
				seen.push(relays);
				return relays.map((relay) =>
					relay === 'wss://blocked.example'
						? { relay, ok: false, message: 'blocked: kind 30078 is not allowed' }
						: { relay, ok: true, message: '' }
				);
			}
		});
		const transport = new TipDocTransport(io);
		expect(
			await transport.publish(keys, ['wss://ok.example/', 'wss://blocked.example'], 100, '{"v":1}')
		).toBe(true);
		expect(seen[0]).toEqual(['wss://ok.example', 'wss://blocked.example']);
		expect(transport.refusedRelays()).toEqual(['wss://blocked.example']);

		await transport.publish(keys, ['wss://ok.example', 'wss://blocked.example'], 101, '{"v":1}');
		expect(seen[1]).toEqual(['wss://ok.example']);
	});

	test('returns false when no relay accepts and drops invalid relays', async () => {
		const seen: string[][] = [];
		const io = fakeIo({
			async publish(relays) {
				seen.push(relays);
				return relays.map((relay) => ({ relay, ok: false, message: 'error: offline' }));
			}
		});
		const transport = new TipDocTransport(io);
		expect(
			await transport.publish(keys, ['http://not-relay.example', 'wss://off.example'], 100, '{}')
		).toBe(false);
		expect(seen[0]).toEqual(['wss://off.example']);
	});

	test('rejects forged or wrong-address events on read', async () => {
		const forged = finalizeEvent(
			{ kind: 30078, created_at: 100, tags: [['d', keys.dTag]], content: 'x' },
			new Uint8Array(32).fill(9)
		);
		const transport = new TipDocTransport(
			fakeIo({
				async newest() {
					return { answered: true, event: forged };
				}
			})
		);
		expect(await transport.newest(keys, ['wss://relay.example'])).toEqual({ answered: true });

		const answer = fakeIo({
			async newest(relays: string[], _filter: Filter) {
				return relays.length
					? {
							answered: true,
							event: keys.signEvent(100, 30078, '{}') as NostrEvent
						}
					: { answered: false };
			}
		});
		const good = await new TipDocTransport(answer).newest(keys, ['wss://relay.example']);
		expect(good.event?.pubkey).toBe(keys.pubkey);
	});
});
