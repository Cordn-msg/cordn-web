/**
 * Chat folder document (`staircase/folders/v1`), mirroring Staircase's
 * ChatFolders.kt. One account's folders, chat filing, mutes, auto-admit,
 * greeting and admit cap travel as one LWW document.
 */
import {
	nextStamp,
	pickNewer,
	readLwwBool,
	readLwwString,
	readStamp,
	type Lww,
	type Stamp
} from '$lib/services/syncDocLww';

export const FOLDER_DOC_SCHEMA_VERSION = 1;
export const FOLDER_MAX_GREETING = 500;
export const FOLDER_MAX_NAME = 40;
export const FOLDER_MAX = 64;
export const FOLDER_TOMBSTONE_TTL_SECONDS = 90 * 24 * 3600;
/** Mirrors Staircase's Long.MAX_VALUE without losing the wire literal to JSON rounding. */
export const FOLDER_MUTE_FOREVER = Number.MAX_SAFE_INTEGER;
export const FOLDER_MUTE_NONE = 0;

const LONG_MAX_WIRE = '9223372036854775807';
const LONG_MAX_MARKER = '\u0000cordn-long-max\u0000';
const ZERO_STAMP: Stamp = { at: 0, by: '' };

export interface Folder {
	id: string;
	name: Lww<string>;
	position: Lww<number>;
	deleted: Lww<boolean>;
	muteUntil: Lww<number>;
	extra: Record<string, unknown>;
}

export interface ChatEntry {
	gid: string;
	folderId: Lww<string | null>;
	/** cordn multi-folder membership, carried as Staircase's unknown `x_folders` field. */
	folderIds: Lww<string[]> | null;
	muteUntil: Lww<number>;
	autoAdmit: Lww<boolean>;
	greet: Lww<boolean>;
	greetText: Lww<string>;
	admitCap: Lww<number>;
	/** cordn chat pin, carried as Staircase's unknown `x_pinned` field. */
	pinned: Lww<boolean>;
	extra: Record<string, unknown>;
}

export interface FolderDoc {
	folders: Folder[];
	chats: ChatEntry[];
	extra: Record<string, unknown>;
}

export interface ChatMute {
	until: number;
	fromFolder: Folder | null;
}

export function emptyFolderDoc(): FolderDoc {
	return { folders: [], chats: [], extra: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

function compareText(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function compareStamp(a: Stamp, b: Stamp): number {
	return a.at - b.at || compareText(a.by, b.by);
}

function lww<T>(value: T, stamp: Stamp): Lww<T> {
	return { value, stamp };
}

function sortedEntries(record: Record<string, unknown>): Array<[string, unknown]> {
	return Object.entries(record).sort((a, b) => compareText(a[0], b[0]));
}

function lwwJson<T>(item: Lww<T>): [T, number, string] {
	return [item.value, item.stamp.at, item.stamp.by];
}

function muteToWire(value: number): unknown {
	return value === FOLDER_MUTE_FOREVER ? LONG_MAX_MARKER : value;
}

function muteLwwJson(item: Lww<number>): [unknown, number, string] {
	return [muteToWire(item.value), item.stamp.at, item.stamp.by];
}

/** Replace the exact bare Long.MAX_VALUE token outside strings before JSON.parse. */
function markLongMaxTokens(text: string): string {
	let out = '';
	let inString = false;
	let escaped = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			out += ch;
			if (escaped) escaped = false;
			else if (ch === '\\') escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
			continue;
		}
		if (text.startsWith(LONG_MAX_WIRE, i)) {
			const before = i > 0 ? text[i - 1] : '';
			const after = text[i + LONG_MAX_WIRE.length] ?? '';
			if (!/[0-9.+\-eE]/.test(before) && !/[0-9.eE]/.test(after)) {
				out += JSON.stringify(LONG_MAX_MARKER);
				i += LONG_MAX_WIRE.length - 1;
				continue;
			}
		}
		out += ch;
	}
	return out;
}

function stringifyDoc(value: unknown): string {
	const quotedMarker = JSON.stringify(LONG_MAX_MARKER);
	return JSON.stringify(value).replaceAll(quotedMarker, LONG_MAX_WIRE);
}

function readLwwNumber(value: unknown): Lww<number> | null {
	if (!Array.isArray(value)) return null;
	const raw = value[0];
	if (typeof raw !== 'number' || !Number.isInteger(raw)) return null;
	const stamp = readStamp(value, 1);
	if (!stamp) return null;
	return lww(raw, stamp);
}

function readLwwMute(value: unknown): Lww<number> | null {
	if (!Array.isArray(value)) return null;
	const raw = value[0];
	let mute: number;
	if (raw === LONG_MAX_MARKER) mute = FOLDER_MUTE_FOREVER;
	else if (typeof raw === 'number' && Number.isInteger(raw)) mute = raw;
	else return null;
	const stamp = readStamp(value, 1);
	if (!stamp) return null;
	return lww(mute, stamp);
}

function readLwwFolderId(value: unknown): Lww<string | null> | null {
	if (!Array.isArray(value)) return null;
	const raw = value[0];
	let folderId: string | null;
	if (raw === null) folderId = null;
	else if (typeof raw === 'string') folderId = raw;
	else if (typeof raw === 'number' || typeof raw === 'boolean') folderId = String(raw);
	else return null;
	const stamp = readStamp(value, 1);
	if (!stamp) return null;
	return lww(folderId, stamp);
}

function readLwwStringList(value: unknown): Lww<string[]> | null {
	if (!Array.isArray(value) || !Array.isArray(value[0])) return null;
	if (!value[0].every((item): item is string => typeof item === 'string')) return null;
	const stamp = readStamp(value, 1);
	if (!stamp) return null;
	return lww([...new Set(value[0])], stamp);
}

function readStampAtValue(value: unknown, index: number): Stamp | null {
	return readStamp(value, index);
}

function mergeExtra(
	a: Record<string, unknown>,
	b: Record<string, unknown>
): Record<string, unknown> {
	if (Object.keys(a).length === 0) return { ...b };
	if (Object.keys(b).length === 0) return { ...a };
	const out: Record<string, unknown> = { ...a };
	for (const [key, value] of Object.entries(b)) {
		const own = out[key];
		const sa = own === undefined ? null : readStampAtValue(own, 1);
		const sb = readStampAtValue(value, 1);
		out[key] = own !== undefined && sa && sb && compareStamp(sa, sb) > 0 ? own : value;
	}
	return out;
}

/** Resolve canonical Staircase folder vs cordn multi-membership by their stamp. */
function resolvedMembership(entry: ChatEntry): {
	ids: string[];
	stamp: Stamp;
	source: 'folderIds' | 'folder';
} {
	if (entry.folderIds && compareStamp(entry.folderIds.stamp, entry.folderId.stamp) >= 0) {
		return {
			ids: [...new Set(entry.folderIds.value)],
			stamp: entry.folderIds.stamp,
			source: 'folderIds'
		};
	}
	return {
		ids: entry.folderId.value ? [entry.folderId.value] : [],
		stamp: entry.folderId.stamp,
		source: 'folder'
	};
}

function liveFolderIds(doc: FolderDoc): Set<string> {
	return new Set(doc.folders.filter((folder) => !folder.deleted.value).map((folder) => folder.id));
}

export function encodeFolderDoc(doc: FolderDoc): string {
	const liveIds = liveFolderIds(doc);
	const root: Record<string, unknown> = {};
	for (const [key, value] of sortedEntries(doc.extra)) root[key] = value;
	root.v = FOLDER_DOC_SCHEMA_VERSION;
	root.folders = [...doc.folders]
		.sort((a, b) => compareText(a.id, b.id))
		.map((folder) => {
			const out: Record<string, unknown> = {};
			for (const [key, value] of sortedEntries(folder.extra)) out[key] = value;
			out.id = folder.id;
			out.name = lwwJson(folder.name);
			out.pos = lwwJson(folder.position);
			out.del = lwwJson(folder.deleted);
			out.mute = muteLwwJson(folder.muteUntil);
			return out;
		});
	root.chats = [...doc.chats]
		.sort((a, b) => compareText(a.gid, b.gid))
		.map((entry) => {
			const resolved = resolvedMembership(entry);
			const ids = resolved.ids.filter((id) => liveIds.has(id));
			const extraEntries: Array<[string, unknown]> = Object.entries(entry.extra);
			if (ids.length > 1 && resolved.source === 'folderIds' && entry.folderIds) {
				extraEntries.push(['x_folders', [ids, resolved.stamp.at, resolved.stamp.by]]);
			}
			const out: Record<string, unknown> = {};
			for (const [key, value] of extraEntries.sort((a, b) => compareText(a[0], b[0]))) {
				out[key] = value;
			}
			const folderStamp = resolved.stamp;
			out.gid = entry.gid;
			out.folder = [ids[0] ?? null, folderStamp.at, folderStamp.by];
			out.mute = muteLwwJson(entry.muteUntil);
			if (entry.autoAdmit.stamp.at > 0) out.admit = lwwJson(entry.autoAdmit);
			if (entry.greet.stamp.at > 0) out.greet = lwwJson(entry.greet);
			if (entry.greetText.stamp.at > 0) out.greet_text = lwwJson(entry.greetText);
			if (entry.admitCap.stamp.at > 0) out.admit_cap = lwwJson(entry.admitCap);
			if (entry.pinned.stamp.at > 0) out.x_pinned = lwwJson(entry.pinned);
			return out;
		});
	return stringifyDoc(root);
}

const DOC_KEYS = new Set(['v', 'folders', 'chats']);
const FOLDER_KEYS = new Set(['id', 'name', 'pos', 'del', 'mute']);
const CHAT_KEYS = new Set([
	'gid',
	'folder',
	'mute',
	'admit',
	'greet',
	'greet_text',
	'admit_cap',
	'x_folders',
	'x_pinned'
]);

export function decodeFolderDoc(text: string): FolderDoc {
	let parsed: unknown;
	try {
		parsed = JSON.parse(markLongMaxTokens(text));
	} catch {
		return emptyFolderDoc();
	}
	if (!isRecord(parsed)) return emptyFolderDoc();

	const folders: Folder[] = [];
	const seenFolders = new Set<string>();
	const rawFolders = Array.isArray(parsed.folders) ? parsed.folders : [];
	for (const raw of rawFolders) {
		if (!isRecord(raw)) continue;
		const id = typeof raw.id === 'string' && raw.id.trim().length > 0 ? raw.id : null;
		if (!id) continue;
		const name = readLwwString(raw.name);
		if (!name) continue;
		const position = readLwwNumber(raw.pos) ?? lww(0, name.stamp);
		const deleted = readLwwBool(raw.del) ?? lww(false, name.stamp);
		const muteUntil = readLwwMute(raw.mute) ?? lww(FOLDER_MUTE_NONE, name.stamp);
		if (seenFolders.has(id)) continue;
		seenFolders.add(id);
		const extra: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(raw)) {
			if (!FOLDER_KEYS.has(key)) extra[key] = value;
		}
		folders.push({ id, name, position, deleted, muteUntil, extra });
	}

	const chats: ChatEntry[] = [];
	const seenChats = new Set<string>();
	const rawChats = Array.isArray(parsed.chats) ? parsed.chats : [];
	for (const raw of rawChats) {
		if (!isRecord(raw)) continue;
		const gid = typeof raw.gid === 'string' && raw.gid.trim().length > 0 ? raw.gid : null;
		if (!gid) continue;
		const folderId = readLwwFolderId(raw.folder);
		if (!folderId) continue;
		const stamp = folderId.stamp;
		const muteUntil = readLwwMute(raw.mute) ?? lww(FOLDER_MUTE_NONE, stamp);
		const autoAdmit = readLwwBool(raw.admit) ?? lww(false, ZERO_STAMP);
		const greet = readLwwBool(raw.greet) ?? lww(false, ZERO_STAMP);
		const greetTextRead = readLwwString(raw.greet_text);
		const greetText = greetTextRead
			? lww(greetTextRead.value.slice(0, FOLDER_MAX_GREETING), greetTextRead.stamp)
			: lww('', ZERO_STAMP);
		const rawCap = readLwwNumber(raw.admit_cap);
		const admitCap = rawCap
			? lww(Math.max(0, Math.trunc(rawCap.value)), rawCap.stamp)
			: lww(0, ZERO_STAMP);
		const pinned = readLwwBool(raw.x_pinned) ?? lww(false, ZERO_STAMP);
		const extra: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(raw)) {
			if (!CHAT_KEYS.has(key)) extra[key] = value;
		}
		let folderIds: Lww<string[]> | null = null;
		if (raw.x_folders !== undefined) {
			const parsedIds = readLwwStringList(raw.x_folders);
			if (parsedIds && compareStamp(folderId.stamp, parsedIds.stamp) <= 0) folderIds = parsedIds;
			else if (!parsedIds) extra.x_folders = raw.x_folders;
		}
		if (seenChats.has(gid)) continue;
		seenChats.add(gid);
		chats.push({
			gid,
			folderId,
			folderIds,
			muteUntil,
			autoAdmit,
			greet,
			greetText,
			admitCap,
			pinned,
			extra
		});
	}

	const extra: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(parsed)) {
		if (!DOC_KEYS.has(key)) extra[key] = value;
	}
	return { folders, chats, extra };
}

export function mergeFolderDocs(a: FolderDoc, b: FolderDoc): FolderDoc {
	const folders = new Map<string, Folder>();
	for (const folder of a.folders) folders.set(folder.id, folder);
	for (const folder of b.folders) {
		const own = folders.get(folder.id);
		folders.set(
			folder.id,
			own
				? {
						id: folder.id,
						name: pickNewer(own.name, folder.name),
						position: pickNewer(own.position, folder.position),
						deleted: pickNewer(own.deleted, folder.deleted),
						muteUntil: pickNewer(own.muteUntil, folder.muteUntil),
						extra: mergeExtra(own.extra, folder.extra)
					}
				: folder
		);
	}
	const chats = new Map<string, ChatEntry>();
	for (const entry of a.chats) chats.set(entry.gid, entry);
	for (const entry of b.chats) {
		const own = chats.get(entry.gid);
		if (!own) {
			chats.set(entry.gid, entry);
			continue;
		}
		const folderId = pickNewer(own.folderId, entry.folderId);
		let folderIds =
			own.folderIds && entry.folderIds
				? pickNewer(own.folderIds, entry.folderIds)
				: (own.folderIds ?? entry.folderIds);
		if (folderIds && compareStamp(folderId.stamp, folderIds.stamp) > 0) folderIds = null;
		chats.set(entry.gid, {
			gid: entry.gid,
			folderId,
			folderIds,
			muteUntil: pickNewer(own.muteUntil, entry.muteUntil),
			autoAdmit: pickNewer(own.autoAdmit, entry.autoAdmit),
			greet: pickNewer(own.greet, entry.greet),
			greetText: pickNewer(own.greetText, entry.greetText),
			admitCap: pickNewer(own.admitCap, entry.admitCap),
			pinned: pickNewer(own.pinned, entry.pinned),
			extra: mergeExtra(own.extra, entry.extra)
		});
	}
	return {
		folders: [...folders.values()],
		chats: [...chats.values()],
		extra: mergeExtra(a.extra, b.extra)
	};
}

export function pruneFolderDoc(doc: FolderDoc, nowSeconds: number): FolderDoc {
	const cutoff = nowSeconds - FOLDER_TOMBSTONE_TTL_SECONDS;
	const gone = new Set(
		doc.folders
			.filter((folder) => folder.deleted.value && folder.deleted.stamp.at < cutoff)
			.map((folder) => folder.id)
	);
	const live = liveFolderIds(doc);
	const spent = (entry: ChatEntry): boolean =>
		entry.muteUntil.value <= nowSeconds &&
		entry.muteUntil.stamp.at < cutoff &&
		!entry.autoAdmit.value &&
		entry.autoAdmit.stamp.at < cutoff &&
		!entry.greet.value &&
		entry.greet.stamp.at < cutoff &&
		entry.greetText.value === '' &&
		entry.greetText.stamp.at < cutoff &&
		entry.admitCap.value === 0 &&
		entry.admitCap.stamp.at < cutoff &&
		!entry.pinned.value &&
		entry.pinned.stamp.at < cutoff &&
		Object.keys(entry.extra).length === 0;
	return {
		folders: doc.folders.filter((folder) => !gone.has(folder.id)),
		chats: doc.chats.filter((entry) => {
			const resolved = resolvedMembership(entry);
			if (resolved.ids.some((id) => live.has(id))) return true;
			if (resolved.ids.length > 0) {
				// Keep an entry still pointing at a folder whose tombstone is recent;
				// drop it once every folder it names is a spent tombstone.
				return resolved.ids.some((id) => !gone.has(id));
			}
			const membershipAt = Math.max(entry.folderId.stamp.at, entry.folderIds?.stamp.at ?? 0);
			return !(membershipAt < cutoff && spent(entry));
		}),
		extra: doc.extra
	};
}

export function liveFolders(doc: FolderDoc): Folder[] {
	return doc.folders
		.filter((folder) => !folder.deleted.value)
		.sort(
			(a, b) =>
				a.position.value - b.position.value ||
				compareText(a.name.value.toLowerCase(), b.name.value.toLowerCase()) ||
				compareText(a.id, b.id)
		);
}

export function folderOf(doc: FolderDoc, gid: string): string | null {
	return folderIdsOf(doc, gid)[0] ?? null;
}

export function folderIdsOf(doc: FolderDoc, gid: string): string[] {
	const entry = doc.chats.find((candidate) => candidate.gid === gid);
	if (!entry) return [];
	const live = liveFolderIds(doc);
	return resolvedMembership(entry).ids.filter((id) => live.has(id));
}

export function folderById(doc: FolderDoc, id: string): Folder | null {
	return doc.folders.find((folder) => folder.id === id && !folder.deleted.value) ?? null;
}

export function highestStampAt(doc: FolderDoc): number {
	let highest = 0;
	for (const folder of doc.folders) {
		highest = Math.max(
			highest,
			folder.name.stamp.at,
			folder.position.stamp.at,
			folder.deleted.stamp.at,
			folder.muteUntil.stamp.at
		);
	}
	for (const entry of doc.chats) {
		highest = Math.max(
			highest,
			entry.folderId.stamp.at,
			entry.folderIds?.stamp.at ?? 0,
			entry.muteUntil.stamp.at,
			entry.autoAdmit.stamp.at,
			entry.greet.stamp.at,
			entry.greetText.stamp.at,
			entry.admitCap.stamp.at,
			entry.pinned.stamp.at
		);
	}
	return highest;
}

export function nextFolderStamp(doc: FolderDoc, nowSeconds: number, by: string): Stamp {
	return nextStamp(nowSeconds, highestStampAt(doc), by);
}

export function randomFolderId(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(8));
	return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function cleanName(name: string): string {
	return name.trim().slice(0, FOLDER_MAX_NAME);
}

export function createFolder(
	doc: FolderDoc,
	name: string,
	nowSeconds: number,
	by: string,
	id: string = randomFolderId()
): { doc: FolderDoc; id: string } | null {
	if (liveFolders(doc).length >= FOLDER_MAX) return null;
	const stamp = nextFolderStamp(doc, nowSeconds, by);
	const position = Math.max(-1, ...liveFolders(doc).map((folder) => folder.position.value)) + 1;
	const folder: Folder = {
		id,
		name: lww(cleanName(name), stamp),
		position: lww(position, stamp),
		deleted: lww(false, stamp),
		muteUntil: lww(FOLDER_MUTE_NONE, ZERO_STAMP),
		extra: {}
	};
	return { doc: { ...doc, folders: [...doc.folders, folder] }, id };
}

export function renameFolder(
	doc: FolderDoc,
	id: string,
	name: string,
	nowSeconds: number,
	by: string
): FolderDoc {
	if (!doc.folders.some((folder) => folder.id === id)) return doc;
	const stamp = nextFolderStamp(doc, nowSeconds, by);
	return {
		...doc,
		folders: doc.folders.map((folder) =>
			folder.id === id ? { ...folder, name: lww(cleanName(name), stamp) } : folder
		)
	};
}

function editChat(
	doc: FolderDoc,
	gid: string,
	nowSeconds: number,
	by: string,
	edit: (entry: ChatEntry, stamp: Stamp) => ChatEntry
): FolderDoc {
	const stamp = nextFolderStamp(doc, nowSeconds, by);
	const existing = doc.chats.find((entry) => entry.gid === gid);
	const base: ChatEntry = existing ?? {
		gid,
		folderId: lww(null, ZERO_STAMP),
		folderIds: null,
		muteUntil: lww(FOLDER_MUTE_NONE, ZERO_STAMP),
		autoAdmit: lww(false, ZERO_STAMP),
		greet: lww(false, ZERO_STAMP),
		greetText: lww('', ZERO_STAMP),
		admitCap: lww(0, ZERO_STAMP),
		pinned: lww(false, ZERO_STAMP),
		extra: {}
	};
	const next = edit(base, stamp);
	return {
		...doc,
		chats: existing
			? doc.chats.map((entry) => (entry.gid === gid ? next : entry))
			: [...doc.chats, next]
	};
}

/** Set a chat's full cordn membership list; keeps canonical Staircase `folder` in step. */
export function setChatFolderIds(
	doc: FolderDoc,
	gid: string,
	ids: string[],
	nowSeconds: number,
	by: string
): FolderDoc {
	const unique = [...new Set(ids)];
	return editChat(doc, gid, nowSeconds, by, (entry, stamp) => ({
		...entry,
		folderId: lww(unique[0] ?? null, stamp),
		folderIds: unique.length > 1 ? lww(unique, stamp) : null
	}));
}

/** File a chat in one folder or nowhere (Staircase single-folder semantics). */
export function moveChat(
	doc: FolderDoc,
	gid: string,
	folderId: string | null,
	nowSeconds: number,
	by: string
): FolderDoc {
	const unique = folderId ? [folderId] : [];
	return editChat(doc, gid, nowSeconds, by, (entry, stamp) => ({
		...entry,
		folderId: lww(unique[0] ?? null, stamp),
		folderIds: null
	}));
}

export function deleteFolder(
	doc: FolderDoc,
	id: string,
	nowSeconds: number,
	by: string
): FolderDoc {
	const stamp = nextFolderStamp(doc, nowSeconds, by);
	const live = new Set(
		doc.folders
			.filter((folder) => folder.id !== id && !folder.deleted.value)
			.map((folder) => folder.id)
	);
	const chats = doc.chats.map((entry) => {
		const current = resolvedMembership(entry);
		if (!current.ids.includes(id)) return entry;
		const nextIds = current.ids.filter((folderId) => folderId !== id && live.has(folderId));
		return {
			...entry,
			folderId: lww(nextIds[0] ?? null, stamp),
			folderIds: nextIds.length > 1 ? lww(nextIds, stamp) : null
		};
	});
	return {
		...doc,
		folders: doc.folders.map((folder) =>
			folder.id === id ? { ...folder, deleted: lww(true, stamp) } : folder
		),
		chats
	};
}

export function reorderFolders(
	doc: FolderDoc,
	ids: string[],
	nowSeconds: number,
	by: string
): FolderDoc {
	const stamp = nextFolderStamp(doc, nowSeconds, by);
	const at = new Map(ids.map((id, index) => [id, index]));
	return {
		...doc,
		folders: doc.folders.map((folder) => {
			const position = at.get(folder.id);
			return position === undefined ? folder : { ...folder, position: lww(position, stamp) };
		})
	};
}

export function muteChat(
	doc: FolderDoc,
	gid: string,
	until: number,
	nowSeconds: number,
	by: string
): FolderDoc {
	return editChat(doc, gid, nowSeconds, by, (entry, stamp) => ({
		...entry,
		muteUntil: lww(until, stamp)
	}));
}

export function muteFolder(
	doc: FolderDoc,
	id: string,
	until: number,
	nowSeconds: number,
	by: string
): FolderDoc {
	if (!doc.folders.some((folder) => folder.id === id)) return doc;
	const stamp = nextFolderStamp(doc, nowSeconds, by);
	return {
		...doc,
		folders: doc.folders.map((folder) =>
			folder.id === id ? { ...folder, muteUntil: lww(until, stamp) } : folder
		)
	};
}

export function muteOf(doc: FolderDoc, gid: string): ChatMute {
	const own = doc.chats.find((entry) => entry.gid === gid)?.muteUntil.value ?? FOLDER_MUTE_NONE;
	let folder: Folder | null = null;
	for (const id of folderIdsOf(doc, gid)) {
		const candidate = folderById(doc, id);
		if (candidate && (!folder || candidate.muteUntil.value > folder.muteUntil.value))
			folder = candidate;
	}
	const theirs = folder?.muteUntil.value ?? FOLDER_MUTE_NONE;
	return theirs >= own && theirs !== FOLDER_MUTE_NONE
		? { until: theirs, fromFolder: folder }
		: { until: own, fromFolder: null };
}

export function setAutoAdmit(
	doc: FolderDoc,
	gid: string,
	on: boolean,
	nowSeconds: number,
	by: string
): FolderDoc {
	return editChat(doc, gid, nowSeconds, by, (entry, stamp) => ({
		...entry,
		autoAdmit: lww(on, stamp)
	}));
}

export function autoAdmitOf(doc: FolderDoc, gid: string): boolean {
	return doc.chats.find((entry) => entry.gid === gid)?.autoAdmit.value === true;
}

export function setAdmitCap(
	doc: FolderDoc,
	gid: string,
	cap: number,
	nowSeconds: number,
	by: string
): FolderDoc {
	return editChat(doc, gid, nowSeconds, by, (entry, stamp) => ({
		...entry,
		admitCap: lww(Math.max(0, Math.trunc(cap)), stamp)
	}));
}

export function setPinned(
	doc: FolderDoc,
	gid: string,
	on: boolean,
	nowSeconds: number,
	by: string
): FolderDoc {
	return editChat(doc, gid, nowSeconds, by, (entry, stamp) => ({
		...entry,
		pinned: lww(on, stamp)
	}));
}

export function pinnedOf(doc: FolderDoc, gid: string): boolean {
	return doc.chats.find((entry) => entry.gid === gid)?.pinned.value === true;
}

export function admitCapOf(doc: FolderDoc, gid: string): number {
	return doc.chats.find((entry) => entry.gid === gid)?.admitCap.value ?? 0;
}

export function setGreet(
	doc: FolderDoc,
	gid: string,
	on: boolean,
	nowSeconds: number,
	by: string
): FolderDoc {
	return editChat(doc, gid, nowSeconds, by, (entry, stamp) => ({
		...entry,
		greet: lww(on, stamp)
	}));
}

export function greetOf(doc: FolderDoc, gid: string): boolean {
	return doc.chats.find((entry) => entry.gid === gid)?.greet.value === true;
}

export function greetTextOf(doc: FolderDoc, gid: string): string {
	return doc.chats.find((entry) => entry.gid === gid)?.greetText.value ?? '';
}

export function setGreetText(
	doc: FolderDoc,
	gid: string,
	text: string,
	nowSeconds: number,
	by: string
): FolderDoc {
	return editChat(doc, gid, nowSeconds, by, (entry, stamp) => ({
		...entry,
		greetText: lww(text.trim().slice(0, FOLDER_MAX_GREETING), stamp)
	}));
}
