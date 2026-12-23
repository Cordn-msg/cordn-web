import { describe, expect, test } from 'vitest';
import type { Filter } from 'applesauce-core/helpers';
import { finalizeEvent } from 'nostr-tools/pure';
import type { NostrEvent } from 'nostr-tools';
import {
	TipDocTransport,
	type TipDocIo,
	type TipDocPublishReply
} from '$lib/services/tipDocTransport';
import { ReadMarkerSync, readMarkKeys } from '$lib/services/readMarkerSync';
import type { ReadMarkRow } from '$lib/services/readMarks';

const DEK = '11'.repeat(32);
const OTHER_DEK = '22'.repeat(32);
const GID = '0123456789abcdef0123456789abcdef';
const TIMEOUT = 2_000;
const clock = 1_700_000_000_000;

class FakeRelay implements TipDocIo {
	events: NostrEvent[] = [];
	followers = new Set<(event: NostrEvent) => void>();
	newestCalls = 0;

	private matches(event: NostrEvent, filter: Filter) {
		const kind = Array.isArray(filter.kinds) ? filter.kinds[0] : filter.kinds;
		const author = Array.isArray(filter.authors) ? filter.authors[0] : filter.authors;
		const d = filter['#d'];
		const expectedD = Array.isArray(d) ? d[0] : d;
		if (event.kind !== kind) return false;
		if (author && event.pubkey !== author) return false;
		if (expectedD && !event.tags.some((tag) => tag[0] === 'd' && tag[1] === expectedD))
			return false;
		return true;
	}

	async newest(relays: string[], filter: Filter) {
		this.newestCalls++;
		if (relays.length === 0) return { answered: false };
		let best: NostrEvent | undefined;
		for (const event of this.events) {
			if (!this.matches(event, filter)) continue;
			if (!best || best.created_at < event.created_at) best = event;
		}
		return { answered: true, event: best };
	}

	follow(
		_relays: string[],
		filter: Filter,
		handlers: { onEvent: (event: NostrEvent) => void; onEnd: () => void }
	) {
		const listener = (event: NostrEvent) => {
			if (this.matches(event, filter)) handlers.onEvent(event);
		};
		this.followers.add(listener);
		for (const event of this.events) listener(event);
		return () => {
			this.followers.delete(listener);
		};
	}

	async publish(relays: string[], event: NostrEvent): Promise<TipDocPublishReply[]> {
		this.events.push(event);
		for (const listener of [...this.followers]) listener(event);
		return relays.map((relay) => ({ relay, ok: true, message: '' }));
	}

	copies() {
		return this.events.length;
	}
}

function device(relay: FakeRelay | null, dek = DEK) {
	const rows = new Map<string, number>([[GID, 0]]);
	const seen = new Map<string, number>();
	const keys = readMarkKeys(dek)!;
	const sync = new ReadMarkerSync({
		transport: new TipDocTransport(relay ?? ({} as TipDocIo), { queryTimeoutMs: TIMEOUT }),
		route: () => (relay ? { keys, relays: ['wss://read'] } : null),
		rows: (): ReadMarkRow[] =>
			[...rows.entries()].map(([gid, lastReadCursor]) => ({ gid, lastReadCursor })),
		apply: (ahead) => {
			let count = 0;
			for (const [gid, cursor] of ahead) {
				if (cursor > (rows.get(gid) ?? 0)) {
					rows.set(gid, cursor);
					count++;
				}
			}
			return count;
		},
		clock: () => clock
	});
	return { rows, seen, keys, sync };
}

async function waitFor(condition: () => boolean, timeoutMs = 1000) {
	const start = Date.now();
	while (!condition()) {
		if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for condition');
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
}

describe('ReadMarkerSync', () => {
	test('a read on one device clears the chat on the other', async () => {
		const relay = new FakeRelay();
		const phone = device(relay);
		const desk = device(relay);
		phone.rows.set(GID, 5);
		const out = await phone.sync.publish();
		expect(out.published).toBe(true);
		const pulled = await desk.sync.pull();
		expect(pulled.applied).toBe(1);
		expect(desk.rows.get(GID)).toBe(5);
	});

	test('a removed chat still in local rows crosses like any other', async () => {
		const relay = new FakeRelay();
		const phone = device(relay);
		const desk = device(relay);
		phone.rows.set(GID, 5);
		await phone.sync.publish();
		const pulled = await desk.sync.pull();
		expect(pulled.applied).toBe(1);
		expect(desk.rows.get(GID)).toBe(5);
	});

	test('nothing touches the network without multi-device', async () => {
		const s = device(null);
		s.rows.set(GID, 3);
		expect((await s.sync.publish()).local).toBe(true);
		expect((await s.sync.pull()).local).toBe(true);
	});

	test('a pull that is not ahead writes nothing', async () => {
		const relay = new FakeRelay();
		const phone = device(relay);
		phone.rows.set(GID, 2);
		await phone.sync.publish();
		const desk = device(relay);
		desk.rows.set(GID, 4);
		const pulled = await desk.sync.pull();
		expect(pulled.applied).toBe(0);
		expect(desk.rows.get(GID)).toBe(4);
	});

	test('a stored copy that says as much is not published again', async () => {
		const relay = new FakeRelay();
		const phone = device(relay);
		phone.rows.set(GID, 5);
		await phone.sync.publish();
		const desk = device(relay);
		desk.rows.set(GID, 3);
		const again = await desk.sync.publish();
		expect(again.published).toBe(false);
		expect(relay.copies()).toBe(1);
		expect(desk.rows.get(GID)).toBe(5);
	});

	test('an unopened copy is never overwritten', async () => {
		const relay = new FakeRelay();
		const keys = readMarkKeys(DEK)!;
		const otherKeys = readMarkKeys(OTHER_DEK)!;
		relay.events.push(
			finalizeEvent(
				{
					kind: 30078,
					created_at: Math.floor(clock / 1000),
					tags: [['d', keys.dTag]],
					content: otherKeys.seal('{"v":1,"m":{}}')
				},
				keys.privateKey
			)
		);
		const s = device(relay);
		s.rows.set(GID, 5);
		const result = await s.sync.publish();
		expect(result.unreadable).toBe(true);
		expect(result.published).toBe(false);
		expect(relay.copies()).toBe(1);
	});

	test('a copy of another version is left alone', async () => {
		const relay = new FakeRelay();
		const keys = readMarkKeys(DEK)!;
		relay.events.push(
			keys.signEvent(
				Math.floor(clock / 1000),
				30078,
				keys.seal('{"v":2,"m":{"0123456789abcdef":[9,1]}}')
			)
		);
		const s = device(relay);
		s.rows.set(GID, 1);
		expect((await s.sync.pull()).unreadable).toBe(true);
		expect(s.rows.get(GID)).toBe(1);
		const out = await s.sync.publish();
		expect(out.published).toBe(false);
		expect(relay.copies()).toBe(1);
	});

	test('a followed document is applied as it arrives', async () => {
		const relay = new FakeRelay();
		const phone = device(relay);
		const desk = device(relay);
		let heard = 0;
		const controller = new AbortController();
		const following = desk.sync.follow((count) => (heard += count), controller.signal);
		await new Promise((resolve) => setTimeout(resolve, 5));
		phone.rows.set(GID, 4);
		const out = await phone.sync.publish();
		expect(out.published).toBe(true);
		await waitFor(() => desk.rows.get(GID) === 4);
		await waitFor(() => heard === 1);
		controller.abort();
		await following;
	});
});
