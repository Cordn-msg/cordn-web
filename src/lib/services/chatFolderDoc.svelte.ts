import { browser } from '$app/environment';
import {
	decodeFolderDoc,
	emptyFolderDoc,
	encodeFolderDoc,
	FOLDER_MAX,
	FOLDER_MAX_GREETING,
	FOLDER_MAX_NAME,
	FOLDER_MUTE_FOREVER,
	FOLDER_MUTE_NONE,
	mergeFolderDocs,
	pruneFolderDoc,
	type ChatEntry,
	type Folder,
	type FolderDoc
} from '$lib/services/folderDoc';
import {
	DEFAULT_AUTO_APPROVE_HOURLY_CAP,
	normalizeAutoApproveCap
} from '$lib/services/chatAutoApprovePolicy';
import { syncDeviceTag, type Lww, type Stamp } from '$lib/services/syncDocLww';
import { notifyFolderDocChanged } from '$lib/services/chatFolderSyncEvents';

const STORAGE_KEY = 'cordn-chat-folder-doc';
const LEGACY_FOLDERS = 'cordn-chat-group-folders';
const LEGACY_MUTES = 'cordn-chat-group-mutes';
const LEGACY_AUTO_APPROVE = 'cordn-chat-auto-approve';
const LEGACY_LIMITS = 'cordn-chat-auto-approve-limits';
const LEGACY_GREET = 'cordn-chat-greet';
const LEGACY_PINS = 'cordn-chat-group-pins';
const ZERO_STAMP: Stamp = { at: 0, by: '' };

let doc = $state<FolderDoc>(emptyFolderDoc());
let activeStorageKey = storageKey(undefined);

function storageKey(ownerPubkey?: string, base = STORAGE_KEY): string {
	return ownerPubkey ? `${base}:${ownerPubkey}` : base;
}

function legacyKeys(ownerPubkey?: string): string[] {
	return [
		storageKey(ownerPubkey, LEGACY_FOLDERS),
		storageKey(ownerPubkey, LEGACY_MUTES),
		storageKey(ownerPubkey, LEGACY_AUTO_APPROVE),
		storageKey(ownerPubkey, LEGACY_LIMITS),
		storageKey(ownerPubkey, LEGACY_GREET),
		storageKey(ownerPubkey, LEGACY_PINS)
	];
}

function nowSeconds(): number {
	return Math.floor(Date.now() / 1000);
}

function lww<T>(value: T, stamp: Stamp): Lww<T> {
	return { value, stamp };
}

function parseJson(raw: string | null): unknown {
	if (!raw) return null;
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
}

function ensureEntry(entries: Map<string, ChatEntry>, gid: string): ChatEntry {
	let entry = entries.get(gid);
	if (!entry) {
		entry = {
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
		entries.set(gid, entry);
	}
	return entry;
}

function applyLegacyPins(
	ownerPubkey: string | undefined,
	entries: Map<string, ChatEntry>,
	stamp: Stamp
): void {
	const parsedPins = parseJson(localStorage.getItem(storageKey(ownerPubkey, LEGACY_PINS)));
	if (!Array.isArray(parsedPins)) return;
	const gids = new Set(
		parsedPins.filter((gid): gid is string => typeof gid === 'string' && gid.length > 0)
	);
	for (const gid of gids) {
		const existing = entries.get(gid);
		if (existing && existing.pinned.stamp.at > 0) continue;
		ensureEntry(entries, gid).pinned = lww(true, stamp);
	}
}

function migrateLegacyFolders(
	ownerPubkey: string | undefined,
	stamp: Stamp
): { doc: FolderDoc; hadLegacy: boolean } {
	const keys = legacyKeys(ownerPubkey);
	const hadLegacy = browser && keys.some((key) => localStorage.getItem(key) !== null);
	if (!hadLegacy) return { doc: emptyFolderDoc(), hadLegacy: false };

	const folders: Folder[] = [];
	const folderMemberships: string[][] = [];
	const parsedFolders = parseJson(localStorage.getItem(keys[0]));
	if (Array.isArray(parsedFolders)) {
		for (const raw of parsedFolders) {
			if (folders.length >= FOLDER_MAX) break;
			if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
			const record = raw as Record<string, unknown>;
			const id = typeof record.id === 'string' && record.id ? record.id : null;
			const name =
				typeof record.name === 'string' ? record.name.trim().slice(0, FOLDER_MAX_NAME) : '';
			if (!id || !name || folders.some((folder) => folder.id === id)) continue;
			const groupIds = Array.isArray(record.groupIds)
				? record.groupIds.filter((gid): gid is string => typeof gid === 'string' && Boolean(gid))
				: [];
			const position = folders.length;
			folders.push({
				id,
				name: lww(name, stamp),
				position: lww(position, stamp),
				deleted: lww(false, stamp),
				muteUntil: lww(FOLDER_MUTE_NONE, ZERO_STAMP),
				extra: {}
			});
			folderMemberships.push(groupIds);
		}
	}

	const entries = new Map<string, ChatEntry>();
	const memberships = new Map<string, string[]>();
	for (let index = 0; index < folders.length; index++) {
		for (const gid of folderMemberships[index] ?? []) {
			const list = memberships.get(gid) ?? [];
			if (!list.includes(folders[index].id)) list.push(folders[index].id);
			memberships.set(gid, list);
		}
	}
	for (const [gid, ids] of memberships) {
		const entry = ensureEntry(entries, gid);
		entry.folderId = lww(ids[0] ?? null, stamp);
		entry.folderIds = ids.length > 1 ? lww(ids, stamp) : null;
	}

	const parsedMutes = parseJson(localStorage.getItem(keys[1]));
	if (parsedMutes && typeof parsedMutes === 'object' && !Array.isArray(parsedMutes)) {
		for (const [gid, rawCutoff] of Object.entries(parsedMutes)) {
			if (typeof rawCutoff !== 'number' || !Number.isFinite(rawCutoff)) continue;
			const until =
				rawCutoff < 0 ? FOLDER_MUTE_FOREVER : rawCutoff > 0 ? Math.floor(rawCutoff / 1000) : 0;
			if (until <= 0) continue;
			ensureEntry(entries, gid).muteUntil = lww(until, stamp);
		}
	}

	const parsedAuto = parseJson(localStorage.getItem(keys[2]));
	const enabledGroups: string[] = [];
	if (Array.isArray(parsedAuto)) {
		for (const gid of parsedAuto) if (typeof gid === 'string') enabledGroups.push(gid);
	} else if (parsedAuto && typeof parsedAuto === 'object') {
		for (const gid of Object.keys(parsedAuto)) enabledGroups.push(gid);
	}
	for (const gid of enabledGroups) {
		ensureEntry(entries, gid).autoAdmit = lww(true, stamp);
	}

	const parsedLimits = parseJson(localStorage.getItem(keys[3]));
	if (parsedLimits && typeof parsedLimits === 'object' && !Array.isArray(parsedLimits)) {
		const caps = (parsedLimits as Record<string, unknown>).caps;
		if (caps && typeof caps === 'object' && !Array.isArray(caps)) {
			for (const [gid, rawCap] of Object.entries(caps)) {
				const normalized = normalizeAutoApproveCap(rawCap);
				const wireCap =
					normalized === DEFAULT_AUTO_APPROVE_HOURLY_CAP ? 0 : Math.max(0, normalized);
				if (wireCap > 0) ensureEntry(entries, gid).admitCap = lww(wireCap, stamp);
			}
		}
	}

	const parsedGreet = parseJson(localStorage.getItem(keys[4]));
	if (parsedGreet && typeof parsedGreet === 'object' && !Array.isArray(parsedGreet)) {
		for (const [gid, raw] of Object.entries(parsedGreet)) {
			if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
			const record = raw as Record<string, unknown>;
			const text =
				typeof record.text === 'string' ? record.text.trim().slice(0, FOLDER_MAX_GREETING) : '';
			if (record.on !== true && !text) continue;
			const entry = ensureEntry(entries, gid);
			if (record.on === true) entry.greet = lww(true, stamp);
			if (text) entry.greetText = lww(text, stamp);
		}
	}

	applyLegacyPins(ownerPubkey, entries, stamp);

	return {
		doc: { folders, chats: [...entries.values()], extra: {} },
		hadLegacy: true
	};
}

function persist(): boolean {
	if (!browser) return false;
	try {
		localStorage.setItem(activeStorageKey, encodeFolderDoc(doc));
		return true;
	} catch {
		/* storage blocked: keep the in-memory document */
		return false;
	}
}

export function loadFolderDocForOwner(ownerPubkey?: string): void {
	if (!browser) return;
	activeStorageKey = storageKey(ownerPubkey);
	const stored = localStorage.getItem(activeStorageKey);
	const legacyPinKey = storageKey(ownerPubkey, LEGACY_PINS);
	if (stored !== null) {
		doc = decodeFolderDoc(stored);
		if (localStorage.getItem(legacyPinKey) === null) return;
		const entries = new Map(doc.chats.map((entry) => [entry.gid, { ...entry }]));
		applyLegacyPins(ownerPubkey, entries, {
			at: Math.max(1, nowSeconds()),
			by: syncDeviceTag()
		});
		doc = { ...doc, chats: [...entries.values()] };
		if (persist()) localStorage.removeItem(legacyPinKey);
		return;
	}
	const keys = legacyKeys(ownerPubkey);
	const migrated = migrateLegacyFolders(ownerPubkey, {
		at: Math.max(1, nowSeconds()),
		by: syncDeviceTag()
	});
	doc = migrated.doc;
	if (migrated.hadLegacy && persist()) {
		for (const key of keys) {
			if (key === storageKey(ownerPubkey, LEGACY_LIMITS)) {
				// The limits key also holds this device's admission counters; keep
				// them and drop only the old caps map now carried by the document.
				const parsed = parseJson(localStorage.getItem(key));
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
					const rest = { ...(parsed as Record<string, unknown>) };
					delete rest.caps;
					if (Object.keys(rest).length > 0) localStorage.setItem(key, JSON.stringify(rest));
					else localStorage.removeItem(key);
				} else {
					localStorage.removeItem(key);
				}
			} else {
				localStorage.removeItem(key);
			}
		}
	}
}

export function getFolderDoc(): FolderDoc {
	return doc;
}

export function editFolderDoc(
	mutator: (current: FolderDoc, nowSeconds: number, by: string) => FolderDoc | null
): boolean {
	const next = mutator(doc, nowSeconds(), syncDeviceTag());
	if (!next) return false;
	if (encodeFolderDoc(next) === encodeFolderDoc(doc)) return false;
	doc = next;
	persist();
	notifyFolderDocChanged();
	return true;
}

export function mergeFolderDocFromRemote(theirs: FolderDoc, now: number): boolean {
	const merged = pruneFolderDoc(mergeFolderDocs(theirs, doc), now);
	if (encodeFolderDoc(merged) === encodeFolderDoc(doc)) return false;
	doc = merged;
	persist();
	return true;
}

export function deleteFolderDocForOwner(ownerPubkey: string): void {
	if (!browser) return;
	const key = storageKey(ownerPubkey);
	localStorage.removeItem(key);
	for (const legacy of legacyKeys(ownerPubkey)) localStorage.removeItem(legacy);
	if (activeStorageKey === key) {
		activeStorageKey = storageKey(undefined);
		doc = emptyFolderDoc();
	}
}
