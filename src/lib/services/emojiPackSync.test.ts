import { describe, expect, test } from 'vitest';
import type { Filter } from 'applesauce-core/helpers';
import { finalizeEvent } from 'nostr-tools/pure';
import type { NostrEvent } from 'nostr-tools';
import {
	TipDocTransport,
	type TipDocIo,
	type TipDocPublishReply
} from '$lib/services/tipDocTransport';
import { EmojiPackSync, emojiPackKeys } from '$lib/services/emojiPackSync';
import {
	addedPackEntries,
	emptyPackDoc,
	encodeEmojiPackDoc,
	mergeEmojiPackDocs,
	pruneEmojiPackDoc,
	putEmojiPack,
	removeEmojiPackFromDoc,
	type PackDoc
} from '$lib/services/emojiPackDoc';

const DEK = '11'.repeat(32);
const OTHER_DEK = '22'.repeat(32);
let nowSeconds = 100;
const RELAY = 'wss://emoji';

class FakeRelay implements TipDocIo {
	events: NostrEvent[] = [];
	copies() {
		return this.events.length;
	}
	async newest(relays: string[], filter: Filter) {
		if (relays.length === 0) return { answered: false };
		const authors = Array.isArray(filter.authors) ? filter.authors : [filter.authors];
		const kind = Array.isArray(filter.kinds) ? filter.kinds[0] : filter.kinds;
		let best: NostrEvent | undefined;
		for (const event of this.events) {
			if (event.kind !== kind) continue;
			if (authors[0] && event.pubkey !== authors[0]) continue;
			if (!best || best.created_at < event.created_at) best = event;
		}
		return { answered: true, event: best };
	}
	follow(
		_relays: string[],
		_filter: Filter,
		handlers: { onEvent: (event: NostrEvent) => void; onEnd: () => void }
	) {
		return () => handlers.onEnd();
	}
	async publish(relays: string[], event: NostrEvent): Promise<TipDocPublishReply[]> {
		this.events.push(event);
		return relays.map((relay) => ({ relay, ok: true, message: '' }));
	}
}

function device(relay: FakeRelay, dek = DEK) {
	let doc: PackDoc = emptyPackDoc();
	const keys = emojiPackKeys(dek)!;
	const sync = new EmojiPackSync({
		transport: new TipDocTransport(relay, { queryTimeoutMs: 2000 }),
		route: () => ({ keys, relays: [RELAY] }),
		current: () => doc,
		mergeIn: (theirs, now) => {
			const merged = pruneEmojiPackDoc(mergeEmojiPackDocs(theirs, doc), now);
			const changed = encodeEmojiPackDoc(merged) !== encodeEmojiPackDoc(doc);
			if (changed) doc = merged;
			return changed;
		},
		nowSeconds: () => nowSeconds
	});
	return {
		sync,
		get doc() {
			return doc;
		},
		set doc(next: PackDoc) {
			doc = next;
		}
	};
}

function pack(id: string, title = id) {
	return {
		coordinate: `30030:${'b'.repeat(64)}:${id}`,
		title,
		emoji: [{ name: id, url: `https://cdn.example/${id}.png` }]
	};
}

describe('EmojiPackSync', () => {
	test('publishes a local pack and another device pulls the list', async () => {
		const relay = new FakeRelay();
		const phone = device(relay);
		phone.doc = putEmojiPack(phone.doc, pack('cats', 'Cats'), nowSeconds, 'phon')!;
		const out = await phone.sync.sync();
		expect(out.published).toBe(true);
		expect(relay.copies()).toBe(1);

		const desk = device(relay);
		const pulled = await desk.sync.sync();
		expect(pulled.pulled).toBe(true);
		expect(addedPackEntries(desk.doc).map((entry) => entry.title.value)).toEqual(['Cats']);
		expect(pulled.published).toBe(false);
		expect(relay.copies()).toBe(1);
	});

	test('a removal tombstone crosses and is not undone by a sibling holding the old copy', async () => {
		const relay = new FakeRelay();
		const phone = device(relay);
		phone.doc = putEmojiPack(phone.doc, pack('cats', 'Cats'), 100, 'phon')!;
		await phone.sync.sync();

		const desk = device(relay);
		await desk.sync.sync();
		expect(addedPackEntries(desk.doc)).toHaveLength(1);

		nowSeconds = 200;
		desk.doc = removeEmojiPackFromDoc(desk.doc, pack('cats').coordinate, nowSeconds, 'desk');
		const removed = await desk.sync.sync();
		expect(removed.published).toBe(true);
		expect(relay.copies()).toBe(2);

		const pulled = await phone.sync.sync();
		expect(pulled.pulled).toBe(true);
		expect(addedPackEntries(phone.doc)).toHaveLength(0);
		expect(phone.doc.packs).toHaveLength(1);
		expect(pulled.published).toBe(false);
	});

	test('an unopened copy is never overwritten', async () => {
		const relay = new FakeRelay();
		const keys = emojiPackKeys(DEK)!;
		const other = emojiPackKeys(OTHER_DEK)!;
		relay.events.push(
			finalizeEvent(
				{
					kind: 30078,
					created_at: nowSeconds,
					tags: [['d', keys.dTag]],
					content: other.seal(encodeEmojiPackDoc(emptyPackDoc()))
				},
				keys.privateKey
			)
		);
		const phone = device(relay);
		phone.doc = putEmojiPack(phone.doc, pack('cats', 'Cats'), nowSeconds, 'phon')!;
		const result = await phone.sync.sync();
		expect(result.error).toContain("couldn't open the stored emoji packs");
		expect(result.published).toBe(false);
		expect(relay.copies()).toBe(1);
	});

	test('a new device with no packs and an empty relay publishes nothing', async () => {
		const relay = new FakeRelay();
		const phone = device(relay);
		const result = await phone.sync.sync();
		expect(result.published).toBe(false);
		expect(relay.copies()).toBe(0);
	});
});
