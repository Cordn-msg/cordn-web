/**
 * Emoji-pack list document (`staircase/emoji/v1`), mirroring Staircase's
 * EmojiPackDoc.kt. Only the list (address, title, emoji rows) travels; pictures
 * and collected bytes stay local. Field-wise LWW merge, stamped tombstones.
 */
import { isEmojiUrl, isValidEmojiName, type PackEmoji } from '$lib/chat/emoji';
import {
	nextStamp,
	pickNewer,
	readLwwBool,
	readLwwString,
	type Lww,
	type Stamp
} from '$lib/services/syncDocLww';

export const EMOJI_PACK_SCHEMA_VERSION = 1;
export const EMOJI_PACK_MAX = 32;
export const EMOJI_PACK_TOMBSTONE_TTL_SECONDS = 90 * 24 * 3600;
export const MAX_PACK_EMOJI_ROWS = 500;

export interface PackEntry {
	coordinate: string;
	title: Lww<string>;
	emoji: Lww<string>;
	removed: Lww<boolean>;
}

export interface PackDoc {
	packs: PackEntry[];
}

export function emptyPackDoc(): PackDoc {
	return { packs: [] };
}

function lwwToJson<T>(item: Lww<T>): [T, number, string] {
	return [item.value, item.stamp.at, item.stamp.by];
}

function compareText(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/** Stable key order, so an unchanged document encodes byte for byte the same. */
export function encodeEmojiPackDoc(doc: PackDoc): string {
	const packs = [...doc.packs]
		.sort((a, b) => compareText(a.coordinate, b.coordinate))
		.map((pack) => ({
			a: pack.coordinate,
			title: lwwToJson(pack.title),
			emoji: lwwToJson(pack.emoji),
			del: lwwToJson(pack.removed)
		}));
	return JSON.stringify({ v: EMOJI_PACK_SCHEMA_VERSION, packs });
}

/** Lenient: unreadable entries are skipped; junk decodes to nothing. */
export function decodeEmojiPackDoc(text: string): PackDoc {
	let obj: unknown;
	try {
		obj = JSON.parse(text);
	} catch {
		return emptyPackDoc();
	}
	if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return emptyPackDoc();
	const rawPacks = (obj as Record<string, unknown>).packs;
	if (!Array.isArray(rawPacks)) return emptyPackDoc();
	const packs: PackEntry[] = [];
	const seen = new Set<string>();
	for (const raw of rawPacks) {
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
		const p = raw as Record<string, unknown>;
		const coordinate = typeof p.a === 'string' && p.a.trim().length > 0 ? p.a : null;
		if (!coordinate) continue;
		const title = readLwwString(p.title);
		if (!title) continue;
		const emoji = readLwwString(p.emoji);
		if (!emoji) continue;
		const removed = readLwwBool(p.del) ?? { value: false, stamp: title.stamp };
		if (seen.has(coordinate)) continue;
		seen.add(coordinate);
		packs.push({ coordinate, title, emoji, removed });
	}
	return { packs };
}

export function mergeEmojiPackDocs(a: PackDoc, b: PackDoc): PackDoc {
	const byCoordinate = new Map<string, PackEntry>();
	for (const pack of a.packs) byCoordinate.set(pack.coordinate, pack);
	for (const pack of b.packs) {
		const own = byCoordinate.get(pack.coordinate);
		if (!own) {
			byCoordinate.set(pack.coordinate, pack);
			continue;
		}
		byCoordinate.set(pack.coordinate, {
			coordinate: pack.coordinate,
			title: pickNewer(own.title, pack.title),
			emoji: pickNewer(own.emoji, pack.emoji),
			removed: pickNewer(own.removed, pack.removed)
		});
	}
	return { packs: [...byCoordinate.values()] };
}

export function pruneEmojiPackDoc(doc: PackDoc, nowSeconds: number): PackDoc {
	const cutoff = nowSeconds - EMOJI_PACK_TOMBSTONE_TTL_SECONDS;
	return {
		packs: doc.packs.filter((pack) => !(pack.removed.value && pack.removed.stamp.at < cutoff))
	};
}

/** `<name> <url>` one per line; the whole list is one stamped value. */
export function encodeEmojiRows(emoji: PackEmoji[]): string {
	return emoji.map((row) => `${row.name} ${row.url}`).join('\n');
}

export function decodeEmojiRows(text: string): PackEmoji[] {
	const out: PackEmoji[] = [];
	for (const rawLine of text.split('\n')) {
		const at = rawLine.indexOf(' ');
		if (at <= 0) continue;
		const name = rawLine.slice(0, at);
		const url = rawLine.slice(at + 1).trim();
		if (!isValidEmojiName(name) || !url) continue;
		out.push({ name, url });
		if (out.length >= MAX_PACK_EMOJI_ROWS) break;
	}
	return out;
}

export function addedPackEntries(doc: PackDoc): PackEntry[] {
	return doc.packs
		.filter((pack) => !pack.removed.value)
		.sort(
			(a, b) =>
				compareText(a.title.value.toLowerCase(), b.title.value.toLowerCase()) ||
				compareText(a.coordinate, b.coordinate)
		);
}

export function packEntryToPack(entry: PackEntry): {
	coordinate: string;
	title: string;
	emoji: PackEmoji[];
} {
	return {
		coordinate: entry.coordinate,
		title: entry.title.value,
		emoji: decodeEmojiRows(entry.emoji.value).filter((row) => isEmojiUrl(row.url))
	};
}

function highestAt(doc: PackDoc): number {
	let highest = 0;
	for (const pack of doc.packs) {
		highest = Math.max(highest, pack.title.stamp.at, pack.emoji.stamp.at, pack.removed.stamp.at);
	}
	return highest;
}

/** Add a pack, or refresh one at the same address (also undoing a removal). Null when full. */
export function putEmojiPack(
	doc: PackDoc,
	pack: { coordinate: string; title: string; emoji: PackEmoji[] },
	nowSeconds: number,
	by: string
): PackDoc | null {
	const here = doc.packs.find((entry) => entry.coordinate === pack.coordinate);
	if (!here && addedPackEntries(doc).length >= EMOJI_PACK_MAX) return null;
	const stamp: Stamp = nextStamp(nowSeconds, highestAt(doc), by);
	const entry: PackEntry = {
		coordinate: pack.coordinate,
		title: { value: pack.title, stamp },
		emoji: { value: encodeEmojiRows(pack.emoji), stamp },
		removed: { value: false, stamp }
	};
	return {
		packs: here
			? doc.packs.map((candidate) => (candidate.coordinate === pack.coordinate ? entry : candidate))
			: [...doc.packs, entry]
	};
}

/** Remove the pack at coordinate: a stamped tombstone so the removal travels. */
export function removeEmojiPackFromDoc(
	doc: PackDoc,
	coordinate: string,
	nowSeconds: number,
	by: string
): PackDoc {
	if (!doc.packs.some((entry) => entry.coordinate === coordinate)) return doc;
	const stamp = nextStamp(nowSeconds, highestAt(doc), by);
	return {
		packs: doc.packs.map((entry) =>
			entry.coordinate === coordinate ? { ...entry, removed: { value: true, stamp } } : entry
		)
	};
}
