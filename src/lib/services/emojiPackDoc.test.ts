import { describe, expect, test } from 'vitest';
import {
	addedPackEntries,
	decodeEmojiPackDoc,
	decodeEmojiRows,
	EMOJI_PACK_MAX,
	EMOJI_PACK_TOMBSTONE_TTL_SECONDS,
	emptyPackDoc,
	encodeEmojiPackDoc,
	encodeEmojiRows,
	mergeEmojiPackDocs,
	packEntryToPack,
	pruneEmojiPackDoc,
	putEmojiPack,
	removeEmojiPackFromDoc,
	type PackDoc
} from '$lib/services/emojiPackDoc';
import type { PackEmoji } from '$lib/chat/emoji';

const author = 'b'.repeat(64);
function coordinate(id: string) {
	return `30030:${author}:${id}`;
}
function pack(id: string, title = id, ...names: string[]) {
	return {
		coordinate: coordinate(id),
		title,
		emoji: names.map((name) => ({ name, url: `https://cdn.example/${id}/${name}.png` }))
	};
}

function encode(doc: PackDoc) {
	return encodeEmojiPackDoc(doc);
}

describe('emoji pack document', () => {
	test('round-trips, encodes identically twice, and keeps order by title', () => {
		let doc = putEmojiPack(emptyPackDoc(), pack('monero', 'Monero', 'monero', 'xmr'), 100, 'phon')!;
		doc = putEmojiPack(doc, pack('cats', 'Cats', 'blobcat'), 101, 'phon')!;
		const text = encode(doc);
		expect(text).toBe(
			`{"v":1,"packs":[{"a":"30030:${author}:cats","title":["Cats",101,"phon"],"emoji":["blobcat https://cdn.example/cats/blobcat.png",101,"phon"],"del":[false,101,"phon"]},{"a":"30030:${author}:monero","title":["Monero",100,"phon"],"emoji":["monero https://cdn.example/monero/monero.png\\nxmr https://cdn.example/monero/xmr.png",100,"phon"],"del":[false,100,"phon"]}]}`
		);
		const back = decodeEmojiPackDoc(text);
		expect(addedPackEntries(back).map((entry) => entry.title.value)).toEqual(['Cats', 'Monero']);
		const monero = packEntryToPack(addedPackEntries(back).at(-1)!);
		expect(monero.emoji.map((e) => e.name)).toEqual(['monero', 'xmr']);
		expect(monero.emoji.at(-1)?.url).toBe('https://cdn.example/monero/xmr.png');
		expect(encode(back)).toBe(text);
	});

	test('junk decodes to nothing and one unreadable entry loses nothing readable', () => {
		expect(decodeEmojiPackDoc('').packs).toHaveLength(0);
		expect(decodeEmojiPackDoc('not json at all').packs).toHaveLength(0);
		const good = encode(
			putEmojiPack(emptyPackDoc(), pack('cats', 'Cats', 'blobcat'), 100, 'phon')!
		);
		const mixed = good.replace('"packs":[', `"packs":[{"a":"30030:${author}:future","shape":9},`);
		expect(addedPackEntries(decodeEmojiPackDoc(mixed)).map((e) => e.title.value)).toEqual(['Cats']);
	});

	test('merges newer value field by field, tie keeps the first document, and is stable', () => {
		const mine = putEmojiPack(emptyPackDoc(), pack('cats', 'Cats', 'blobcat'), 100, 'phon')!;
		const theirs = putEmojiPack(
			emptyPackDoc(),
			pack('cats', 'Cats (v2)', 'blobcat', 'blobwave'),
			200,
			'desk'
		)!;
		const merged = mergeEmojiPackDocs(mine, theirs);
		expect(addedPackEntries(merged)).toHaveLength(1);
		expect(addedPackEntries(merged)[0].title.value).toBe('Cats (v2)');
		expect(packEntryToPack(addedPackEntries(merged)[0]).emoji.map((e) => e.name)).toEqual([
			'blobcat',
			'blobwave'
		]);
		expect(encode(mergeEmojiPackDocs(merged, merged))).toBe(encode(merged));
		expect(encode(mergeEmojiPackDocs(theirs, mine))).toBe(encode(merged));
		// A tie keeps the first argument's value.
		const same = mergeEmojiPackDocs(mine, mine);
		expect(encode(same)).toBe(encode(mine));
	});

	test('a removal is a tombstone not undone by a sibling, and re-adding revives it', () => {
		const mine = putEmojiPack(emptyPackDoc(), pack('cats', 'Cats', 'blobcat'), 100, 'phon')!;
		const removed = removeEmojiPackFromDoc(mine, coordinate('cats'), 200, 'phon');
		expect(addedPackEntries(removed)).toHaveLength(0);
		expect(removed.packs).toHaveLength(1);
		expect(addedPackEntries(mergeEmojiPackDocs(mine, removed))).toHaveLength(0);
		expect(addedPackEntries(mergeEmojiPackDocs(removed, mine))).toHaveLength(0);
		const again = putEmojiPack(removed, pack('cats', 'Cats', 'blobcat'), 300, 'phon')!;
		expect(addedPackEntries(again).map((e) => e.title.value)).toEqual(['Cats']);
	});

	test('tombstones prune only after the Staircase TTL', () => {
		const removed = removeEmojiPackFromDoc(
			putEmojiPack(emptyPackDoc(), pack('cats', 'Cats', 'blobcat'), 100, 'phon')!,
			coordinate('cats'),
			200,
			'phon'
		);
		expect(
			pruneEmojiPackDoc(removed, 200 + EMOJI_PACK_TOMBSTONE_TTL_SECONDS - 1).packs
		).toHaveLength(1);
		expect(
			pruneEmojiPackDoc(removed, 200 + EMOJI_PACK_TOMBSTONE_TTL_SECONDS + 1).packs
		).toHaveLength(0);
	});

	test('caps added packs and allows refreshing an existing one', () => {
		let doc = emptyPackDoc();
		for (let i = 0; i < EMOJI_PACK_MAX; i++) {
			doc = putEmojiPack(doc, pack(`p${i}`, `Pack ${i}`, `e${i}`), 100 + i, 'phon')!;
		}
		expect(putEmojiPack(doc, pack('over', 'One too many', 'x'), 999, 'phon')).toBeNull();
		expect(
			putEmojiPack(doc, pack('p0', 'Pack 0 renamed', 'e0', 'e0b'), 999, 'phon')
		).not.toBeNull();
	});

	test('stamps advance past everything in the document and emoji rows round-trip', () => {
		const doc = putEmojiPack(emptyPackDoc(), pack('cats', 'Cats', 'blobcat'), 5_000, 'desk')!;
		const updated = putEmojiPack(doc, pack('cats', 'Renamed', 'blobcat'), 1_000, 'phon')!;
		expect(addedPackEntries(updated)[0].title.value).toBe('Renamed');
		expect(addedPackEntries(updated)[0].title.stamp.at).toBeGreaterThan(5_000);

		const rows: PackEmoji[] = [
			{ name: 'a', url: 'https://cdn.example/a.png?x=1&y=2' },
			{ name: 'b_2', url: 'http://cdn.example/b.gif' }
		];
		expect(decodeEmojiRows(encodeEmojiRows(rows))).toEqual(rows);
		expect(decodeEmojiRows('')).toEqual([]);
		expect(decodeEmojiRows('a https://cdn.example/a.png\nnourl\n two words')).toEqual([
			{ name: 'a', url: 'https://cdn.example/a.png' }
		]);
	});
});
