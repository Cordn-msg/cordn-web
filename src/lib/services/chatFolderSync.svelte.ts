/**
 * Browser session for folder-document sync (`staircase/folders/v1`): wires the
 * pure FolderDocSync to the relay pool, local edits, visibility and timers.
 */
import { browser } from '$app/environment';
import { getMultiDeviceConfig } from '$lib/services/multiDevice.svelte';
import { onFolderDocChanged } from '$lib/services/chatFolderSyncEvents';
import { onDocSyncRoutesChanged } from '$lib/services/docSyncEvents';
import { getFolderDoc, mergeFolderDocFromRemote } from '$lib/services/chatFolderDoc.svelte';
import { FolderDocSync, folderDocKeys, type FolderDocRoute } from '$lib/services/folderDocSync';
import { syncChatGroupMutesToNative } from '$lib/services/chatGroupMutes.svelte';
import { createRelayPoolTipDocIo } from '$lib/services/tipDocRelayIo';
import { TipDocTransport } from '$lib/services/tipDocTransport';
import { normalizePubKey } from '$lib/utils';

const SETTLE_MS = 1_500;
const SYNC_EVERY_MS = 15 * 60_000;
const DEK_POLL_MS = 2_000;
const FOREGROUND_RESYNC_AFTER_MS = 60_000;

let owner = '';
let active = false;
let sync: FolderDocSync | null = null;
let settleTimer: ReturnType<typeof setTimeout> | undefined;
let pollTimer: ReturnType<typeof setInterval> | undefined;
let intervalTimer: ReturnType<typeof setInterval> | undefined;
let running: Promise<void> | null = null;
let generation = 0;
let pending = false;
let lastAnsweredAt = 0;
let unsubscribeEdit: (() => void) | undefined;
let unsubscribeRoutes: (() => void) | undefined;

function getRoute(): FolderDocRoute | null {
	if (!owner) return null;
	const config = getMultiDeviceConfig(owner);
	if (!config?.dekPrivateKey) return null;
	const keys = folderDocKeys(config.dekPrivateKey);
	if (!keys) return null;
	return { keys, relays: config.relays };
}

function isVisible(): boolean {
	return typeof document === 'undefined' || document.visibilityState === 'visible';
}

function clearTimer(timer: ReturnType<typeof setTimeout> | undefined): undefined {
	if (timer !== undefined) clearTimeout(timer);
	return undefined;
}

function clearPoll() {
	if (pollTimer !== undefined) {
		clearInterval(pollTimer);
		pollTimer = undefined;
	}
}

function scheduleSync(delay = SETTLE_MS) {
	if (!owner || !active) return;
	if (settleTimer !== undefined) return;
	settleTimer = setTimeout(() => {
		settleTimer = undefined;
		void runSync();
	}, delay);
}

async function runSync() {
	if (!owner || !active) return;
	if (!isVisible()) {
		pending = true;
		return;
	}
	if (running) {
		pending = true;
		return;
	}
	const local = sync;
	if (!local) return;
	const runGeneration = generation;
	const current = (async () => {
		try {
			const result = await local.sync();
			if (runGeneration === generation && result.answered && !result.local) {
				lastAnsweredAt = Date.now();
			}
			if (runGeneration === generation && result.pulled) {
				void syncChatGroupMutesToNative();
			}
		} catch {
			/* next trigger retries */
		}
	})();
	running = current;
	await current;
	if (runGeneration !== generation) return;
	if (running === current) running = null;
	if (pending) {
		pending = false;
		scheduleSync();
	}
}

function ensurePoll() {
	if (pollTimer !== undefined || !owner || !active) return;
	if (!getMultiDeviceConfig(owner)) return;
	pollTimer = setInterval(() => {
		if (!owner || !active) return;
		if (!getMultiDeviceConfig(owner)) {
			clearPoll();
			return;
		}
		if (!isVisible()) return;
		if (getRoute()) {
			clearPoll();
			scheduleSync(0);
		}
	}, DEK_POLL_MS);
}

function onRouteChanged() {
	if (!owner || !active) return;
	if (getRoute()) {
		clearPoll();
		scheduleSync(0);
	} else if (getMultiDeviceConfig(owner)) {
		ensurePoll();
	}
}

function onVisibilityChange() {
	if (!owner || !active || !isVisible()) return;
	if (pending) {
		pending = false;
		scheduleSync(0);
	} else if (getRoute() && Date.now() - lastAnsweredAt > FOREGROUND_RESYNC_AFTER_MS) {
		scheduleSync(0);
	} else if (!getRoute() && getMultiDeviceConfig(owner)) {
		ensurePoll();
	}
}

export function startFolderDocSyncForOwner(ownerPubkey?: string): void {
	stopFolderDocSync();
	if (!browser) return;
	owner = ownerPubkey ? normalizePubKey(ownerPubkey) : '';
	if (!owner) return;
	active = true;
	const transport = new TipDocTransport(createRelayPoolTipDocIo());
	sync = new FolderDocSync({
		transport,
		route: getRoute,
		current: () => getFolderDoc(),
		mergeIn: (theirs, nowSeconds) => mergeFolderDocFromRemote(theirs, nowSeconds),
		nowSeconds: () => Math.floor(Date.now() / 1000),
		isActive: () => owner === normalizePubKey(ownerPubkey ?? '') && active
	});
	unsubscribeEdit = onFolderDocChanged(() => {
		if (!owner || !active) return;
		void syncChatGroupMutesToNative();
		if (isVisible()) scheduleSync();
		else pending = true;
	});
	unsubscribeRoutes = onDocSyncRoutesChanged(() => onRouteChanged());
	document.addEventListener('visibilitychange', onVisibilityChange);
	intervalTimer = setInterval(() => {
		if (!owner || !active || !isVisible()) return;
		if (getRoute()) void runSync();
		else if (getMultiDeviceConfig(owner)) ensurePoll();
	}, SYNC_EVERY_MS);
	onRouteChanged();
}

export function stopFolderDocSync(): void {
	generation++;
	active = false;
	clearPoll();
	clearTimer(settleTimer);
	settleTimer = undefined;
	if (intervalTimer !== undefined) {
		clearInterval(intervalTimer);
		intervalTimer = undefined;
	}
	unsubscribeEdit?.();
	unsubscribeEdit = undefined;
	unsubscribeRoutes?.();
	unsubscribeRoutes = undefined;
	if (browser) {
		document.removeEventListener('visibilitychange', onVisibilityChange);
	}
	sync = null;
	running = null;
	pending = false;
	lastAnsweredAt = 0;
	owner = '';
}
