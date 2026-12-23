import { describe, expect, test } from 'vitest';
import {
	decodeReadMarks,
	emptyReadMarks,
	encodeReadMarks,
	mergeReadMarks,
	outgoingReadMarks,
	readMarkDay,
	readMarkKey,
	readMarksAhead,
	readMarksCover,
	READ_MARKS_MAX_BYTES,
	type ReadMarksDoc,
	type ReadMarkRow
} from '$lib/services/readMarks';

const a = 'aaaaaaaaaaaaaaaa1111';
const b = 'bbbbbbbbbbbbbbbb2222';

function row(gid: string, cursor: number): ReadMarkRow {
	return { gid, lastReadCursor: cursor };
}

function doc(entries: Record<string, [number, number]>): ReadMarksDoc {
	return {
		version: 1,
		marks: new Map(Object.entries(entries).map(([k, [cursor, day]]) => [k, { cursor, day }]))
	};
}

function objectMarks(d: ReadMarksDoc) {
	return Object.fromEntries([...d.marks.entries()].map(([k, m]) => [k, m]));
}

describe('read marks document', () => {
	test('survives the round trip with the exact Staircase wire text', () => {
		const original = doc({
			aaaaaaaaaaaaaaaa: [42, 20_000],
			bbbbbbbbbbbbbbbb: [7, 19_990]
		});
		const text = encodeReadMarks(original);
		expect(text).toBe('{"v":1,"m":{"aaaaaaaaaaaaaaaa":[42,20000],"bbbbbbbbbbbbbbbb":[7,19990]}}');
		expect(objectMarks(decodeReadMarks(text)!)).toEqual(objectMarks(original));
	});

	test('keys a chat by the first 16 characters of its gid and computes days', () => {
		expect(readMarkKey(a)).toBe('aaaaaaaaaaaaaaaa');
		expect(readMarkDay(20_000 * 86_400_000 + 123)).toBe(20_000);
	});

	test('ignores later fields, leaves unknown versions alone, rejects junk', () => {
		const later = decodeReadMarks('{"v":1,"x":true,"m":{"aaaaaaaaaaaaaaaa":[42,20000,20001]}}')!;
		expect(later.marks.get('aaaaaaaaaaaaaaaa')).toEqual({ cursor: 42, day: 20_000 });
		const v2 = decodeReadMarks('{"v":2,"m":{"aaaaaaaaaaaaaaaa":[42,20000]}}')!;
		expect(v2.version).toBe(2);
		expect(v2.marks.size).toBe(0);
		expect(decodeReadMarks('not json')).toBeNull();
		expect(decodeReadMarks('{"m":{}}')).toBeNull();
	});

	test('two copies merge by the larger cursor, tie by later day, order independent', () => {
		const x = doc({ k1: [10, 5], k2: [30, 5] });
		const y = doc({ k1: [20, 6], k2: [25, 9], k3: [1, 1] });
		const m = mergeReadMarks(x, y);
		expect(objectMarks(m)).toEqual({
			k1: { cursor: 20, day: 6 },
			k2: { cursor: 30, day: 5 },
			k3: { cursor: 1, day: 1 }
		});
		expect(objectMarks(mergeReadMarks(y, x))).toEqual(objectMarks(m));
		expect(objectMarks(mergeReadMarks(doc({ k: [5, 3] }), doc({ k: [5, 7] })))).toEqual({
			k: { cursor: 5, day: 7 }
		});
	});

	test('outgoing takes local marks, raises them to today, and prunes old carried entries', () => {
		const today = 20_000;
		const stored = doc({
			[readMarkKey(a)]: [50, today - 3],
			[readMarkKey(b)]: [5, today - 3],
			cccccccccccccccc: [9, today - 10],
			dddddddddddddddd: [9, today - 31],
			eeeeeeeeeeeeeeee: [9, today - 1],
			'9999999999999999': [7, today - 40]
		});
		const rows = [
			row(a, 40),
			row(b, 12),
			row('eeeeeeeeeeeeeeee99', 9),
			row('9999999999999999aa', 8),
			row('ffffffffffffffff', 3)
		];
		const out = outgoingReadMarks(stored, rows, today)!;
		expect(objectMarks(out)).toEqual({
			[readMarkKey(a)]: { cursor: 50, day: today - 3 },
			[readMarkKey(b)]: { cursor: 12, day: today },
			cccccccccccccccc: { cursor: 9, day: today - 10 },
			eeeeeeeeeeeeeeee: { cursor: 9, day: today - 1 },
			'9999999999999999': { cursor: 8, day: today },
			ffffffffffffffff: { cursor: 3, day: today }
		});
	});

	test('a document too big for NIP-44 drops oldest carried entries then refuses', () => {
		const today = 20_000;
		const carried: Record<string, [number, number]> = {};
		for (let i = 0; i < 2000; i++) {
			carried[i.toString(16).padStart(16, '0')] = [1_000_000 + i, today - (i % 30)];
		}
		const out = outgoingReadMarks(doc(carried), [row(a, 7)], today)!;
		expect(new TextEncoder().encode(encodeReadMarks(out)).length).toBeLessThanOrEqual(
			READ_MARKS_MAX_BYTES
		);
		expect(out.marks.get(readMarkKey(a))).toEqual({ cursor: 7, day: today });
		const keptCarried = [...out.marks.entries()].filter(([k]) => k in carried);
		expect(keptCarried.length).toBeLessThan(2000);
		const dropped = Object.keys(carried).filter((k) => !out.marks.has(k));
		const keptOldest = Math.min(...keptCarried.map(([, m]) => m.day));
		expect(dropped.every((k) => carried[k][1] <= keptOldest)).toBe(true);

		const ownRows: ReadMarkRow[] = [];
		for (let i = 0; i < 2000; i++) {
			ownRows.push(row(i.toString(16).padStart(16, '0') + 'beef', 1_000_000 + i));
		}
		expect(outgoingReadMarks(emptyReadMarks(), ownRows, today)).toBeNull();
	});

	test('ahead names only chats the document moves forward; covers checks cursors', () => {
		const d = doc({
			[readMarkKey(a)]: [50, 1],
			[readMarkKey(b)]: [5, 1],
			eeeeeeeeeeeeeeee: [99, 1]
		});
		const rows = [row(a, 40), row(b, 12), row('eeeeeeeeeeeeeeee99', 9)];
		expect(Object.fromEntries(readMarksAhead(d, rows))).toEqual({
			[a]: 50,
			eeeeeeeeeeeeeeee99: 99
		});
		expect(readMarksCover(d, doc({ [readMarkKey(a)]: [50, 3] }))).toBe(true);
		expect(readMarksCover(d, doc({ [readMarkKey(b)]: [12, 3] }))).toBe(false);
	});
});
