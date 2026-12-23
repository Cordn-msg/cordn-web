/**
 * Read-marks document format and merge/prune rules (`staircase/read/v1`),
 * mirroring Staircase's ReadMarks.kt / docs/read-sync.md.
 *
 * Wire shape: `{"v":1,"m":{"<first 16 chars of gid>":[cursor,day],...}}`.
 * Merging is forward-only (larger cursor wins; a tie takes the later day).
 */
export const READ_MARKS_VERSION = 1;
export const READ_MARKS_CARRY_DAYS = 30;
export const READ_MARKS_MAX_BYTES = 65_535;
const DAY_MS = 86_400_000;
const encoder = new TextEncoder();

export interface ReadMark {
	cursor: number;
	day: number;
}

export interface ReadMarksDoc {
	version: number;
	marks: Map<string, ReadMark>;
}

export interface ReadMarkRow {
	gid: string;
	lastReadCursor: number;
}

export function emptyReadMarks(version = READ_MARKS_VERSION): ReadMarksDoc {
	return { version, marks: new Map() };
}

/** A chat's key in the document: the first 16 characters of its gid. */
export function readMarkKey(gid: string): string {
	return gid.slice(0, 16);
}

export function readMarkDay(nowMs: number): number {
	return Math.floor(nowMs / DAY_MS);
}

export function encodeReadMarks(doc: ReadMarksDoc): string {
	const sorted = [...doc.marks.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	const m: Record<string, [number, number]> = {};
	for (const [key, mark] of sorted) m[key] = [mark.cursor, mark.day];
	return JSON.stringify({ v: doc.version, m });
}

/** Null when not a read-marks document; another version comes back empty so callers leave it alone. */
export function decodeReadMarks(text: string): ReadMarksDoc | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
	const obj = parsed as Record<string, unknown>;
	const version = obj.v;
	if (typeof version !== 'number' || !Number.isInteger(version)) return null;
	if (version !== READ_MARKS_VERSION) return { version, marks: new Map() };
	const marks = new Map<string, ReadMark>();
	const rawMarks = obj.m;
	if (rawMarks && typeof rawMarks === 'object' && !Array.isArray(rawMarks)) {
		for (const [key, rawValue] of Object.entries(rawMarks as Record<string, unknown>)) {
			if (!Array.isArray(rawValue)) continue;
			const cursor = rawValue[0];
			if (typeof cursor !== 'number' || !Number.isInteger(cursor)) continue;
			const rawDay = rawValue[1];
			const day = typeof rawDay === 'number' && Number.isInteger(rawDay) ? rawDay : 0;
			if (cursor > 0) marks.set(key, { cursor, day });
		}
	}
	return { version: READ_MARKS_VERSION, marks };
}

/** Per chat the larger cursor, with the day it was raised; on a tie the later day. */
export function mergeReadMarks(a: ReadMarksDoc, b: ReadMarksDoc): ReadMarksDoc {
	const marks = new Map(a.marks);
	for (const [key, mark] of b.marks) {
		const have = marks.get(key);
		if (
			!have ||
			mark.cursor > have.cursor ||
			(mark.cursor === have.cursor && mark.day > have.day)
		) {
			marks.set(key, mark);
		}
	}
	return { version: READ_MARKS_VERSION, marks };
}

/**
 * What this device would publish: stored marks merged with local rows, raised
 * to today where this device is ahead. Carried entries (no local chat) older
 * than CARRY_DAYS are dropped; if still too big for NIP-44, oldest carried
 * entries go first and then the whole write is refused (null).
 */
export function outgoingReadMarks(
	stored: ReadMarksDoc,
	rows: ReadMarkRow[],
	today: number
): ReadMarksDoc | null {
	const local = new Map<string, ReadMarkRow>();
	for (const row of rows) {
		const key = readMarkKey(row.gid);
		const have = local.get(key);
		if (!have || row.lastReadCursor > have.lastReadCursor) local.set(key, row);
	}
	const out = new Map<string, ReadMark>();
	for (const [key, mark] of stored.marks) {
		if (local.has(key) || today - mark.day <= READ_MARKS_CARRY_DAYS) out.set(key, mark);
	}
	for (const [key, row] of local) {
		if (row.lastReadCursor <= 0) continue;
		const have = out.get(key);
		if (!have || row.lastReadCursor > have.cursor) {
			out.set(key, { cursor: row.lastReadCursor, day: today });
		}
	}
	const fits = (marks: Map<string, ReadMark>) =>
		encoder.encode(encodeReadMarks({ version: READ_MARKS_VERSION, marks })).length <=
		READ_MARKS_MAX_BYTES;
	if (fits(out)) return { version: READ_MARKS_VERSION, marks: out };

	const carried = [...out.entries()]
		.filter(([key]) => !local.has(key))
		.sort(([, a], [, b]) => a.day - b.day)
		.map(([key]) => key);
	const trimmed = new Map(out);
	while (carried.length > 0) {
		trimmed.delete(carried.shift()!);
		if (fits(trimmed)) return { version: READ_MARKS_VERSION, marks: trimmed };
	}
	return null;
}

/** True when stored already says the same or more than wanted for every chat it names. */
export function readMarksCover(stored: ReadMarksDoc, wanted: ReadMarksDoc): boolean {
	for (const [key, mark] of wanted.marks) {
		if ((stored.marks.get(key)?.cursor ?? 0) < mark.cursor) return false;
	}
	return true;
}

/** Chats whose local read mark doc is ahead of, mapped to the cursor to move them to. */
export function readMarksAhead(doc: ReadMarksDoc, rows: ReadMarkRow[]): Map<string, number> {
	const out = new Map<string, number>();
	for (const row of rows) {
		const mark = doc.marks.get(readMarkKey(row.gid));
		if (mark && mark.cursor > row.lastReadCursor) out.set(row.gid, mark.cursor);
	}
	return out;
}
