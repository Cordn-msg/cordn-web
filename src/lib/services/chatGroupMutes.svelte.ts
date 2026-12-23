import { browser } from '$app/environment';
import {
	editFolderDoc,
	getFolderDoc,
	loadFolderDocForOwner,
	deleteFolderDocForOwner
} from '$lib/services/chatFolderDoc.svelte';
import {
	FOLDER_MUTE_FOREVER,
	FOLDER_MUTE_NONE,
	folderById,
	folderIdsOf,
	muteChat,
	muteFolder,
	muteOf
} from '$lib/services/folderDoc';

/**
 * Per-account notification mutes, carried in the synced folder document. A
 * group is muted until an absolute timestamp, or forever; a folder mute covers
 * every chat filed in it. The device-local unmute watermark keeps Android's
 * background backlog from notifying after an unmute.
 */
const LEGACY_STORAGE_KEY = 'cordn-chat-group-mutes';
const WATERMARK_STORAGE_KEY = 'cordn-chat-group-mute-watermarks';

/** Negative sentinel: muted until unmuted. Positive values are expiry timestamps. */
export const CHAT_GROUP_MUTE_ALWAYS = -1;

export const CHAT_GROUP_MUTE_OPTIONS = [
	{ label: '1 hour', ms: 60 * 60 * 1000 },
	{ label: '8 hours', ms: 8 * 60 * 60 * 1000 },
	{ label: '1 day', ms: 24 * 60 * 60 * 1000 },
	{ label: '1 week', ms: 7 * 24 * 60 * 60 * 1000 },
	{ label: 'Always', ms: CHAT_GROUP_MUTE_ALWAYS }
] as const;

let activeOwnerKey = watermarkStorageKey(undefined);
let watermarkOwnerKey = activeOwnerKey;
let watermarks = new Map<string, number>();
let lastNativeMutes = new Map<string, number>();
let nowTick = $state(Date.now());
let expiryTimer: ReturnType<typeof setTimeout> | undefined;

function legacyStorageKey(ownerPubkey?: string) {
	return ownerPubkey ? `${LEGACY_STORAGE_KEY}:${ownerPubkey}` : LEGACY_STORAGE_KEY;
}

function watermarkStorageKey(ownerPubkey?: string) {
	return ownerPubkey ? `${WATERMARK_STORAGE_KEY}:${ownerPubkey}` : WATERMARK_STORAGE_KEY;
}

function saveWatermarks() {
	if (!browser) return;
	try {
		localStorage.setItem(watermarkOwnerKey, JSON.stringify(Object.fromEntries(watermarks)));
	} catch {
		/* watermarks are a local best-effort guard */
	}
}

function loadWatermarks(ownerPubkey?: string) {
	watermarkOwnerKey = watermarkStorageKey(ownerPubkey);
	watermarks = new Map();
	try {
		const raw = localStorage.getItem(watermarkOwnerKey);
		const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
		for (const [groupId, cutoff] of Object.entries(parsed)) {
			if (typeof cutoff === 'number' && Number.isFinite(cutoff)) {
				watermarks.set(groupId, cutoff);
			}
		}
	} catch {
		/* corrupt watermarks fall back to the synced document */
	}
}

function secondsToCutoff(until: number): number {
	if (until === FOLDER_MUTE_FOREVER) return CHAT_GROUP_MUTE_ALWAYS;
	return until > FOLDER_MUTE_NONE ? until * 1000 : 0;
}

function cutoffForDuration(durationMs: number): number {
	if (durationMs === CHAT_GROUP_MUTE_ALWAYS) return FOLDER_MUTE_FOREVER;
	return Math.floor(Date.now() / 1000) + Math.round(durationMs / 1000);
}

function allMuteValues(): number[] {
	const doc = getFolderDoc();
	const values: number[] = [];
	for (const folder of doc.folders) values.push(folder.muteUntil.value);
	for (const entry of doc.chats) values.push(entry.muteUntil.value);
	return values;
}

/** One timer to the nearest timed expiry; correctness never depends on it firing. */
function scheduleExpiry() {
	if (!browser) return;
	if (expiryTimer !== undefined) clearTimeout(expiryTimer);
	expiryTimer = undefined;
	const now = Date.now();
	let next = Infinity;
	for (const until of allMuteValues()) {
		if (until <= 0 || until === FOLDER_MUTE_FOREVER) continue;
		const cutoff = until * 1000;
		if (cutoff > now && cutoff < next) next = cutoff;
	}
	if (next === Infinity) return;
	expiryTimer = setTimeout(
		() => {
			expiryTimer = undefined;
			nowTick = Date.now();
			scheduleExpiry();
		},
		Math.min(next - now, 2 ** 31 - 1)
	);
}

export function loadChatGroupMutesForOwner(ownerPubkey?: string) {
	if (!browser) return;
	activeOwnerKey = legacyStorageKey(ownerPubkey);
	loadFolderDocForOwner(ownerPubkey);
	loadWatermarks(ownerPubkey);
	lastNativeMutes = new Map();
	nowTick = Date.now();
	scheduleExpiry();
}

export function deleteChatGroupMutesForOwner(ownerPubkey: string) {
	if (!browser) return;
	localStorage.removeItem(legacyStorageKey(ownerPubkey));
	localStorage.removeItem(watermarkStorageKey(ownerPubkey));
	deleteFolderDocForOwner(ownerPubkey);
	if (activeOwnerKey === legacyStorageKey(ownerPubkey)) {
		activeOwnerKey = legacyStorageKey(undefined);
		watermarkOwnerKey = watermarkStorageKey(undefined);
		watermarks = new Map();
		lastNativeMutes = new Map();
	}
	scheduleExpiry();
}

/** True while [cutoff] suppresses notifications. Pure, so callers can test boundaries. */
export function isMuteCutoffActive(cutoff: number, now = Date.now()): boolean {
	// Any negative value is the always-sentinel (matching the native helper).
	return cutoff < 0 || cutoff > now;
}

/** 0 = never muted, [CHAT_GROUP_MUTE_ALWAYS] = always, positive = muted until. */
export function getChatGroupMuteCutoff(groupId: string): number {
	const mute = muteOf(getFolderDoc(), groupId);
	if (mute.until > 0) return secondsToCutoff(mute.until);
	return watermarks.get(groupId) ?? 0;
}

export function isChatGroupMuted(groupId: string): boolean {
	// Read the reactive clock for UI updates, but decide on the real clock: a
	// throttled background timer must never extend a mute past its expiry.
	void nowTick;
	return isMuteCutoffActive(getChatGroupMuteCutoff(groupId), Date.now());
}

/** Folder name holding an active mute over [groupId], if the folder's reach is what mutes it. */
export function getChatGroupMuteFolderName(groupId: string): string | null {
	// Track the clock and document for label/icon updates.
	void nowTick;
	const mute = muteOf(getFolderDoc(), groupId);
	if (!mute.fromFolder || !isMuteCutoffActive(secondsToCutoff(mute.fromFolder.muteUntil.value))) {
		return null;
	}
	return mute.fromFolder.name.value;
}

/** Human label for the muted icon; empty when not muted. */
export function getChatGroupMuteLabel(groupId: string): string {
	void nowTick;
	const folderName = getChatGroupMuteFolderName(groupId);
	if (folderName) return `Muted by ${folderName}`;
	const cutoff = getChatGroupMuteCutoff(groupId);
	if (!isMuteCutoffActive(cutoff)) return '';
	if (cutoff < 0) return 'Notifications muted';
	const until = new Date(cutoff).toLocaleString(undefined, {
		month: 'short',
		day: 'numeric',
		hour: '2-digit',
		minute: '2-digit'
	});
	return `Notifications muted until ${until}`;
}

/** Mute for [durationMs], or [CHAT_GROUP_MUTE_ALWAYS]. Returns the stored cutoff in ms. */
export function muteChatGroup(groupId: string, durationMs: number): number {
	const until = cutoffForDuration(durationMs);
	editFolderDoc((doc, nowSeconds, by) => muteChat(doc, groupId, until, nowSeconds, by));
	watermarks.delete(groupId);
	saveWatermarks();
	nowTick = Date.now();
	scheduleExpiry();
	return secondsToCutoff(until);
}

/**
 * Unmute now, keeping a device-local cutoff at this instant. A background fetch
 * that was in flight during the mute then treats its whole backlog as pre-unmute
 * and stays quiet; the synced document records MUTE_NONE.
 */
export function unmuteChatGroup(groupId: string): number {
	editFolderDoc((doc, nowSeconds, by) => muteChat(doc, groupId, FOLDER_MUTE_NONE, nowSeconds, by));
	const cutoff = Date.now();
	watermarks.set(groupId, cutoff);
	saveWatermarks();
	nowTick = cutoff;
	scheduleExpiry();
	return cutoff;
}

/** Drop the record when its group is deleted locally. */
export function removeChatGroupMute(groupId: string) {
	editFolderDoc((doc, nowSeconds, by) => muteChat(doc, groupId, FOLDER_MUTE_NONE, nowSeconds, by));
	if (watermarks.delete(groupId)) saveWatermarks();
	nowTick = Date.now();
	scheduleExpiry();
	void syncChatGroupMutesToNative();
}

// ── folder mutes ──

export function getChatGroupFolderMuteCutoff(folderId: string): number {
	const folder = folderById(getFolderDoc(), folderId);
	return folder ? secondsToCutoff(folder.muteUntil.value) : 0;
}

export function isChatGroupFolderMuted(folderId: string): boolean {
	void nowTick;
	return isMuteCutoffActive(getChatGroupFolderMuteCutoff(folderId), Date.now());
}

export function getChatGroupFolderMuteLabel(folderId: string): string {
	void nowTick;
	const cutoff = getChatGroupFolderMuteCutoff(folderId);
	if (!isMuteCutoffActive(cutoff)) return '';
	if (cutoff < 0) return 'Notifications muted';
	const until = new Date(cutoff).toLocaleString(undefined, {
		month: 'short',
		day: 'numeric',
		hour: '2-digit',
		minute: '2-digit'
	});
	return `Notifications muted until ${until}`;
}

export function muteChatGroupFolder(folderId: string, durationMs: number): void {
	const until = cutoffForDuration(durationMs);
	editFolderDoc((doc, nowSeconds, by) => muteFolder(doc, folderId, until, nowSeconds, by));
	nowTick = Date.now();
	scheduleExpiry();
	void syncChatGroupMutesToNative();
}

export function unmuteChatGroupFolder(folderId: string): void {
	const doc = getFolderDoc();
	const memberGids = doc.chats
		.filter((entry) => folderIdsOf(doc, entry.gid).includes(folderId))
		.map((entry) => entry.gid);
	editFolderDoc((current, nowSeconds, by) =>
		muteFolder(current, folderId, FOLDER_MUTE_NONE, nowSeconds, by)
	);
	const cutoff = Date.now();
	for (const gid of memberGids) watermarks.set(gid, cutoff);
	saveWatermarks();
	nowTick = cutoff;
	scheduleExpiry();
	void syncChatGroupMutesToNative();
}

/** Push effective cutoffs (including folder mutes) to the native background worker. */
export async function syncChatGroupMutesToNative(): Promise<void> {
	if (!browser) return;
	try {
		const { isNativePlatform, setGroupMuted } = await import('$lib/services/nativeBridge');
		if (!isNativePlatform()) return;
		const current = new Map<string, number>();
		for (const entry of getFolderDoc().chats) {
			current.set(entry.gid, getChatGroupMuteCutoff(entry.gid));
		}
		for (const [gid, cutoff] of current) {
			if (lastNativeMutes.get(gid) === cutoff) continue;
			await setGroupMuted(gid, cutoff);
			lastNativeMutes.set(gid, cutoff);
		}
		for (const gid of lastNativeMutes.keys()) {
			if (!current.has(gid)) lastNativeMutes.delete(gid);
		}
	} catch {
		/* best effort — a later seed or change carries the stored cutoff */
	}
}
