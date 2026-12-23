/**
 * Browser session for read-marks sync: wires the pure ReadMarkerSync to the
 * relay pool, the active account's multi-device config, read-marking events,
 * visibility and timers. Mirrors Staircase's AccountSession.startReadMarks.
 */
import { browser } from '$app/environment';
import { getMultiDeviceConfig } from '$lib/services/multiDevice.svelte';
import { listChatGroups } from '$lib/services/chatGroups.svelte';
import {
	applyRemoteChatReadMarks,
	getChatGroupLastReadCursor
} from '$lib/services/chatGroupPresence.svelte';
import { onChatReadCleared } from '$lib/services/chatReadCleared';
import { onDocSyncRoutesChanged } from '$lib/services/docSyncEvents';
import { createRelayPoolTipDocIo } from '$lib/services/tipDocRelayIo';
import { TipDocTransport } from '$lib/services/tipDocTransport';
import { ReadMarkerSync, readMarkKeys, type ReadMarkerRoute } from '$lib/services/readMarkerSync';
import { normalizePubKey } from '$lib/utils';

const READ_SETTLE_MS = 3_000;
const READ_FLOOR_MS = 30_000;
const READ_FOLLOW_RETRY_MS = 30_000;
const READ_DEK_POLL_MS = 2_000;
const FOLDER_SYNC_EVERY_MS = 15 * 60_000;
const PULL_SETTLE_MS = 1_500;

let owner = '';
let active = false;
let sync: ReadMarkerSync | null = null;
let dirty = false;
let publishing = false;
let publishPending = false;
let flushPending = false;
let lastPublishedAt = 0;
let settleTimer: ReturnType<typeof setTimeout> | undefined;
let pullTimer: ReturnType<typeof setTimeout> | undefined;
let followRetryTimer: ReturnType<typeof setTimeout> | undefined;
let pollTimer: ReturnType<typeof setInterval> | undefined;
let intervalTimer: ReturnType<typeof setInterval> | undefined;
let followAbort: AbortController | null = null;
let followActive = false;
let unsubscribeRead: (() => void) | undefined;
let unsubscribeRoutes: (() => void) | undefined;
let generation = 0;

function getRoute(): ReadMarkerRoute | null {
	if (!owner) return null;
	const config = getMultiDeviceConfig(owner);
	if (!config?.dekPrivateKey) return null;
	const keys = readMarkKeys(config.dekPrivateKey);
	if (!keys) return null;
	return { keys, relays: config.relays };
}

function readRows() {
	return listChatGroups().map((group) => ({
		gid: group.id,
		lastReadCursor: getChatGroupLastReadCursor(group.id)
	}));
}

function isVisible(): boolean {
	return typeof document === 'undefined' || document.visibilityState === 'visible';
}

function clearTimer(timer: ReturnType<typeof setTimeout> | undefined): undefined {
	if (timer !== undefined) clearTimeout(timer);
	return undefined;
}

function schedulePublish(flush = false) {
	if (!owner || !active) return;
	if (flush) {
		clearTimer(settleTimer);
		settleTimer = undefined;
		if (publishing) {
			flushPending = true;
			publishPending = true;
			return;
		}
		void runPublish(true);
		return;
	}
	if (publishing) {
		publishPending = true;
		return;
	}
	if (settleTimer !== undefined) return;
	const floorWait = lastPublishedAt ? Math.max(0, lastPublishedAt + READ_FLOOR_MS - Date.now()) : 0;
	settleTimer = setTimeout(
		() => {
			settleTimer = undefined;
			void runPublish(false);
		},
		Math.max(READ_SETTLE_MS, floorWait)
	);
}

async function runPublish(flush: boolean) {
	if (publishing || !sync || !owner || !active) return;
	if (!flush && !isVisible()) return;
	if (!dirty) return;
	if (!getRoute()) {
		// Local-only read: nothing to share. With multi-device configured but
		// its DEK not loaded yet, keep the read owed for when the route arrives.
		if (!getMultiDeviceConfig(owner)) dirty = false;
		else ensureRoutePoll();
		return;
	}
	const runGeneration = generation;
	publishing = true;
	dirty = false;
	const result = await sync.publish().catch(() => null);
	if (runGeneration !== generation) return;
	const retry =
		result === null ||
		(result.local
			? Boolean(getMultiDeviceConfig(owner))
			: !result.unreadable &&
				result.error !== null &&
				!result.published &&
				result.error !== 'too big');
	if (retry) {
		// Offline/refused: retried on the next read or return to front, never in a loop.
		dirty = true;
		if (result?.local) ensureRoutePoll();
	}
	if (result?.published) lastPublishedAt = Date.now();
	publishing = false;
	const wantedFlush = flushPending;
	flushPending = false;
	if (publishPending || wantedFlush) {
		publishPending = false;
		if (dirty) schedulePublish(wantedFlush);
	}
}

async function doPull() {
	if (!sync || !owner || !active || !isVisible()) return;
	try {
		await sync.pull();
	} catch {
		/* a pull failure is retried by the next trigger */
	}
}

function schedulePull(delay = PULL_SETTLE_MS) {
	if (!owner || !active || !getRoute()) return;
	clearTimer(pullTimer);
	pullTimer = setTimeout(() => {
		pullTimer = undefined;
		void doPull();
	}, delay);
}

function stopFollow() {
	followActive = false;
	followRetryTimer = clearTimer(followRetryTimer);
	if (followAbort) {
		followAbort.abort();
		followAbort = null;
	}
}

function scheduleFollowRetry() {
	followRetryTimer = clearTimer(followRetryTimer);
	followRetryTimer = setTimeout(() => {
		followRetryTimer = undefined;
		ensureFollow();
	}, READ_FOLLOW_RETRY_MS);
}

function ensureFollow() {
	if (!sync || !owner || !active || followActive || !isVisible() || !getRoute()) return;
	followActive = true;
	const abort = new AbortController();
	followAbort = abort;
	void (async () => {
		try {
			await sync?.follow(() => {}, abort.signal);
		} catch {
			/* retry below */
		} finally {
			if (followAbort === abort) {
				followAbort = null;
				followActive = false;
			}
			if (!abort.signal.aborted && owner && active && isVisible()) scheduleFollowRetry();
		}
	})();
}

function clearRoutePoll() {
	if (pollTimer !== undefined) {
		clearInterval(pollTimer);
		pollTimer = undefined;
	}
}

function ensureRoutePoll() {
	if (pollTimer !== undefined || !owner || !active) return;
	if (!getMultiDeviceConfig(owner)) return;
	pollTimer = setInterval(() => {
		if (!owner || !active) return;
		if (!getMultiDeviceConfig(owner)) {
			clearRoutePoll();
			return;
		}
		if (!isVisible()) return;
		if (getRoute()) {
			clearRoutePoll();
			onRouteAvailable();
		}
	}, READ_DEK_POLL_MS);
}

function onRouteAvailable() {
	if (!owner || !active) return;
	ensureFollow();
	if (dirty) schedulePublish(false);
	else schedulePull();
}

function onRouteChanged() {
	if (!owner || !active) return;
	stopFollow();
	if (getRoute()) {
		clearRoutePoll();
		onRouteAvailable();
	} else {
		ensureRoutePoll();
	}
}

function onVisibilityChange() {
	if (!owner || !active) return;
	if (isVisible()) {
		onRouteChanged();
	} else {
		stopFollow();
		flushReadMarks();
	}
}

function onPageHide() {
	if (owner && active) flushReadMarks();
}

/** Account startup/switch: begin read-sync for this owner (or stop when signed out). */
export function startReadMarkSyncForOwner(ownerPubkey?: string): void {
	stopReadMarkSync();
	if (!browser) return;
	owner = ownerPubkey ? normalizePubKey(ownerPubkey) : '';
	if (!owner) return;
	active = true;
	const transport = new TipDocTransport(createRelayPoolTipDocIo());
	sync = new ReadMarkerSync({
		transport,
		route: getRoute,
		rows: readRows,
		apply: (ahead) => applyRemoteChatReadMarks(ahead),
		clock: () => Date.now(),
		isActive: () => owner === normalizePubKey(ownerPubkey ?? '') && active
	});
	unsubscribeRead = onChatReadCleared(() => {
		if (!owner || !active) return;
		dirty = true;
		schedulePublish(false);
	});
	unsubscribeRoutes = onDocSyncRoutesChanged(() => onRouteChanged());
	document.addEventListener('visibilitychange', onVisibilityChange);
	addEventListener('pagehide', onPageHide);
	intervalTimer = setInterval(() => {
		if (!owner || !active || !isVisible()) return;
		if (getRoute()) {
			if (dirty) schedulePublish(false);
			else schedulePull();
		} else if (getMultiDeviceConfig(owner)) {
			ensureRoutePoll();
		}
	}, FOLDER_SYNC_EVERY_MS);
	onRouteChanged();
}

export function stopReadMarkSync(): void {
	generation++;
	active = false;
	stopFollow();
	clearRoutePoll();
	clearTimer(settleTimer);
	settleTimer = undefined;
	clearTimer(pullTimer);
	pullTimer = undefined;
	if (intervalTimer !== undefined) {
		clearInterval(intervalTimer);
		intervalTimer = undefined;
	}
	unsubscribeRead?.();
	unsubscribeRead = undefined;
	unsubscribeRoutes?.();
	unsubscribeRoutes = undefined;
	if (browser) {
		document.removeEventListener('visibilitychange', onVisibilityChange);
		removeEventListener('pagehide', onPageHide);
	}
	sync = null;
	owner = '';
	dirty = false;
	publishing = false;
	publishPending = false;
	flushPending = false;
	lastPublishedAt = 0;
}

/** Leaving the open chat or hiding the app: publish a pending read now. */
export function flushReadMarks(): void {
	if (!owner || !active) return;
	if (!dirty && !publishing && settleTimer === undefined) return;
	clearTimer(settleTimer);
	settleTimer = undefined;
	schedulePublish(true);
}

/** Pull the marks another device published now (e.g. after groups finish loading). */
export function pullReadMarksNow(): void {
	if (!owner || !active || !isVisible()) return;
	if (dirty) schedulePublish(false);
	else {
		clearTimer(pullTimer);
		pullTimer = undefined;
		void doPull();
	}
}
