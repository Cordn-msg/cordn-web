import { browser } from '$app/environment';
import { goto } from '$app/navigation';
import { resolve } from '$app/paths';
import { groupRouteId } from '$lib/services/chatGroupLinks.svelte';
import { notificationsDialog } from '$lib/services/chatNotificationsDialog.svelte';
import { chatUpHref } from '$lib/utils/chatUpHref';
import { Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';
import { SplashScreen } from '@capacitor/splash-screen';
import { StatusBar, Style } from '@capacitor/status-bar';
import { LocalNotifications } from '@capacitor/local-notifications';
import { toast } from 'svelte-sonner';
import {
	CordnBackground,
	ShareTarget,
	type CordnBackgroundNotificationMessage,
	type DeliveryMode,
	type PollGroup
} from 'cordn-background';
import {
	applyNotificationPreviewsSetting,
	getNotificationContentLevel,
	notificationBodyHiddenByLevel
} from '$lib/services/chatNotificationSettings';
import type { AppInfo } from 'capacitor-plugin-nostr-signer';
import { manager } from '$lib/services/accountManager.svelte';
import { getChatCoordinator } from '$lib/services/chatCoordinators.svelte';
import { getChatGroupMuteCutoff } from '$lib/services/chatGroupMutes.svelte';
import {
	areChatGroupsLoaded,
	ensureGroupsLoaded,
	ingestIncomingChatGroupMessages,
	listChatGroups,
	listChatGroupMembers
} from '$lib/services/chatGroups.svelte';
import { getChatGroupDisplayTitle } from '$lib/components/chat/chatGroupDisplay';
import { defaultRelays } from '$lib/services/relay-pool';
import { normalizePubKey } from '$lib/utils';
import { isAppOrigin } from '$lib/utils/appOrigin';

/**
 * Native-shell seam. Web is a no-op everywhere here; the native branches run only inside the
 * Capacitor Android shell. Centralizes the surface that differs between the browser (Notification
 * API, no status bar, no background execution) and Android WebView (local notifications, status
 * bar, and a native background poll worker).
 *
 * Design invariants (roadmap §11):
 *  - the only native-aware divergence in the TS app is this module + its `isNativePlatform()` guards,
 *  - the sidecar is drained in exactly one place (foreground catch-up) and fed to the single MLS
 *    ingestion path (`ingestIncomingChatGroupMessages`),
 *  - the background poll is key-less (throwaway signer); no user secrets cross this seam.
 */

// `isNativePlatform` + the web-API↔Capacitor shims live in the leaf `nativeShims` module so that
// widely-imported files (e.g. utils.ts) can use them without pulling this module's heavy graph.
// Re-exported here so existing `import { isNativePlatform } from '$lib/services/nativeBridge'`
// callers keep working; new web-API shim callers (openExternal / saveBlob / copyText) should import
// from `$lib/services/nativeShims` directly.
export { isNativePlatform } from '$lib/services/nativeShims';
import { isNativePlatform } from '$lib/services/nativeShims';
import type { NativeGroupMetaCacheEntry } from '$lib/services/nativeGroupMetaReconcile';

let initialized = false;

/**
 * Whether the app is foregrounded on native. Defaults true (foreground at load); updated by the
 * appStateChange listener. Foreground notifications are suppressed — the in-app title badge /
 * unread dots already surface attention, so a system toast is just noise (roadmap UX note).
 */
let appActive = true;

/**
 * Web Notifications this tab has shown and still owns (web only; native notifications are
 * managed by the plugin). Tracked so a foreground/focus event can close them — otherwise a
 * message read in-app leaves a stale toast/shade entry until the OS retires it.
 */
const activeWebNotifications = new Set<Notification>();

/**
 * One-time native-shell bootstrap. No-op on web. Idempotent.
 * - styles the status bar, hides the launch splash, arms notification permission + tap routing,
 * - schedules the background poll worker and drains any sidecar staged while the app was closed,
 * - wires the app lifecycle so backgrounding seeds the poll set and foregrounding drains + re-seeds.
 *
 * Called from the root layout onMount.
 */
export async function initNativeShell(): Promise<void> {
	if (!isNativePlatform() || initialized) return;
	initialized = true;

	// Mark the native runtime on <html> so CSS can switch off web-isms (tap-highlight flash,
	// document overscroll bounce) for a native-app feel. Web/PWA keeps the defaults.
	document.documentElement.classList.add('native');

	try {
		await StatusBar.setStyle({ style: Style.Default });
	} catch {
		// status bar unavailable — non-fatal
	}

	try {
		await SplashScreen.hide({ fadeOutDuration: 200 });
	} catch {
		// no splash configured — ignore
	}

	// Ask for notification permission once at launch through the check-first helper, so an earlier
	// denial isn't re-prompted every cold start. Later notify attempts gate on the same helper.
	// The one-time battery-exemption ask chains behind it — never stack two system dialogs, and
	// background reliability only matters once notifications are usable.
	void ensureNotificationPermission().then((granted) => {
		if (granted) void requestBatteryExemptionOnce();
	});

	// --- Phase 2/3: background delivery + sidecar ---
	void applyDeliveryConfig();
	void applyNotificationPreviewsSetting();
	void runDrain(); // ingest anything staged while the app was closed
	void seedBackground();
	void routeLaunchGid(); // deep-link if launched from a notification tap
	void clearShownNotifications(); // drop stale shade entries now that the app is foregrounded
	routeSharedContent(); // group-picker if launched/resumed from an Android share

	try {
		await App.addListener('appStateChange', ({ isActive }) => {
			appActive = isActive;
			// Settings can change while backgrounded — drop the memo so the next
			// notify re-checks instead of trusting the cached grant.
			nativeNotificationPermission = undefined;
			// Background → seed the poll set with the latest cursors.
			// Foreground → drain staged bytes (catch-up) then re-seed.
			if (isActive) {
				void clearShownNotifications(); // user is back in-app → shade notifications are stale
				void runDrain().then(() => void seedBackground());
				void routeLaunchGid();
				void routeSharedContent();
			} else {
				void seedBackground();
			}
		});
	} catch {
		// lifecycle listener unavailable — init-time seed/drain still covers cold start
	}

	// Deep links (https://cordn.net/… App Links): route the path in-app instead of letting the OS
	// open a browser. Fires on cold start (after the WebView boots at appStartPath) and on warm
	// start via singleTask's onNewIntent. Recognizes our origin even though window.location.origin
	// is https://localhost inside the native shell.
	try {
		await App.addListener('appUrlOpen', ({ url }) => {
			let parsed: URL;
			try {
				parsed = new URL(url);
			} catch {
				return;
			}
			if (!isAppOrigin(parsed.origin)) return;
			const path = `${parsed.pathname}${parsed.search}${parsed.hash}`;
			// Runtime deep-link path; resolve() cannot apply.
			// eslint-disable-next-line svelte/no-navigation-without-resolve
			void goto(path);
		});
	} catch {
		// appUrlOpen unavailable — links fall back to opening in the browser
	}

	// Event-driven sidecar drain: when the background worker stages new bytes while the app is
	// foregrounded (detected via nativeCursor lag — i.e. the live path missed them), drain
	// immediately instead of waiting for the next foreground transition. Backgrounded staging is
	// still caught by the cold-start / foreground-transition drain above; this only closes the
	// foregrounded gap, firing exactly when there are confirmed un-ingested bytes.
	try {
		await CordnBackground.addListener('sidecarUpdated', () => {
			// Backgrounded JS stays alive, but ingestion belongs to the foreground.
			if (appActive) void runDrain();
		});
	} catch {
		// plugin unavailable — foreground-transition drain still covers recovery
	}
}

// ───────────────────────────── Android hardware back button ─────────────────────────────

/**
 * Overlay closer supplied by the chat layout. The mobile sidebar drawer is hand-rolled (no
 * `role="dialog"` / ESC handler), so it can't be detected or closed via the generic Escape path
 * below — it needs an explicit store write from the layout that owns it. Module-scoped so a
 * remount re-points to the current layout instance without double-registering the native listener.
 */
let overlayCloser: (() => boolean) | null = null;
let backHandlerInitialized = false;
// Soft-keyboard state, from the Keyboard plugin. Usually the IME consumes the Back press itself,
// but not on every device/gesture path — without this a Back while typing navigated away instead
// of closing the keyboard, which is exactly the inconsistent behaviour users reported.
let keyboardVisible = false;
let hideKeyboard: (() => Promise<void>) | null = null;
// Double-Back guard at the chat home: the first press hints, a second one within the window leaves.
// shortcut: a fast detour into a chat and back (inside the 2 s window) keeps the hint armed — the
// worst case is an unconfirmed minimize, which is the old behavior anyway; add a route-change reset
// if that ever bites.
const LEAVE_CONFIRM_MS = 2000;
let leaveArmedAt = 0;

/**
 * Is an Escape-closable overlay open? Dialogs and sheets (bits-ui Dialog, the custom
 * MediaLightbox) and open dropdown menus. Deliberately NOT every `[data-state="open"]`:
 * an expanded Collapsible carries that attribute too but ignores Escape, so matching it
 * swallowed Back on pages like create-group (advanced panel) or key packages.
 */
export function hasOpenEscapeOverlay(): boolean {
	return Boolean(
		document.querySelector(
			'[role="dialog"], [data-slot="dropdown-menu-content"][data-state="open"]'
		)
	);
}

/**
 * Wire the Android hardware/gesture back button to a priority chain (native only; no-op on web):
 *  1. hide the soft keyboard if it is up (typing is never a reason to lose your place),
 *  2. close the mobile sidebar drawer, then the topmost dialog/sheet/menu (see
 *     `hasOpenEscapeOverlay`) via one synthetic Escape, which reuses each component's existing
 *     close path instead of a per-overlay registry,
 *  3. go up one level in the app's own hierarchy (`chatUpHref`) with a `replaceState` navigation —
 *     not WebView history, which depends on how the screen was entered (tap, search, notification,
 *     deep link, share) and exits the app from a cold-opened deep link,
 *  4. at the chat home, arm the double-Back guard: the first press shows a hint, a second one
 *     within `LEAVE_CONFIRM_MS` backgrounds the app (`minimizeApp`, which keeps the process cached
 *     for fast relaunch and keeps background delivery alive — gentler than `exitApp`).
 *
 * Registering a `backButton` listener disables Capacitor's default, so this owns the whole flow.
 */
export async function initBackButtonHandler(consumeOverlay?: () => boolean): Promise<void> {
	if (!isNativePlatform()) return;
	overlayCloser = consumeOverlay ?? null; // latest layout instance wins (remount / HMR)
	if (backHandlerInitialized) return;
	backHandlerInitialized = true;
	try {
		await App.addListener('backButton', () => {
			const armedAt = leaveArmedAt;
			leaveArmedAt = 0; // any navigation or dismissal below disarms the exit hint

			if (keyboardVisible && hideKeyboard) {
				keyboardVisible = false; // optimistic: a second press must not be swallowed
				void hideKeyboard().catch(() => {});
				return;
			}
			if (overlayCloser?.()) return; // hand-rolled drawer first
			if (hasOpenEscapeOverlay()) {
				// One synthetic Escape closes the topmost overlay via its own handler: bits-ui listens on
				// document, MediaLightbox on window — a bubbling keydown dispatched on document reaches both.
				document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
				return;
			}

			const up = chatUpHref(window.location.pathname, window.location.search);
			if (up) {
				// Runtime path; resolve() cannot apply.
				// eslint-disable-next-line svelte/no-navigation-without-resolve
				void goto(up, { replaceState: true });
				return;
			}

			if (Date.now() - armedAt <= LEAVE_CONFIRM_MS) {
				void App.minimizeApp();
				return;
			}
			leaveArmedAt = Date.now();
			toast('Press back again to leave Cordn', { duration: LEAVE_CONFIRM_MS });
		});

		// Keyboard plugin: dynamic import keeps the native plugin out of the web bundle.
		try {
			const { Keyboard } = await import('@capacitor/keyboard');
			hideKeyboard = () => Keyboard.hide();
			await Keyboard.addListener('keyboardDidShow', () => {
				keyboardVisible = true;
			});
			await Keyboard.addListener('keyboardDidHide', () => {
				keyboardVisible = false;
			});
		} catch {
			// Plugin unavailable — the IME's own Back handling still dismisses the keyboard first.
		}
	} catch {
		backHandlerInitialized = false; // allow a retry on the next attempt
	}
}

// ───────────────────────────── android native signer (NIP-55) ─────────────────────────────

/**
 * Installed Android signer app (Amber, etc.) discovered via NIP-55. `import type` keeps the
 * capacitor plugin out of the web bundle — the runtime import lives inside the native guard.
 */
export type InstalledSignerApp = AppInfo;

/**
 * True inside the Capacitor Android shell specifically (not iOS, not web). NIP-55 is
 * Android-only, so UI gates on this rather than the broader `isNativePlatform()`.
 */
export function isAndroidNative(): boolean {
	return isNativePlatform() && Capacitor.getPlatform() === 'android';
}

/**
 * Enumerate signer apps installed on the device that can serve NIP-55 sign requests. Web/iOS →
 * empty. Best-effort: a missing plugin or zero installed signers resolves to `[]` so the caller
 * can treat "no signer apps" the same as "not native" and hide the section.
 */
export async function getInstalledSignerApps(): Promise<InstalledSignerApp[]> {
	if (!isAndroidNative()) return [];
	try {
		const { AndroidNativeAccount } =
			await import('applesauce-accounts/accounts/android-native-account');
		return await AndroidNativeAccount.getSignerApps();
	} catch (error) {
		console.warn('[native] failed to enumerate Android signer apps', error);
		return [];
	}
}

/**
 * Pair with an installed Android signer app via NIP-55: prompts the signer (Amber) for the
 * user's pubkey, builds an `AndroidNativeAccount`, and activates it. The account persists via
 * the manager's toJSON/fromJSON (just `{ packageName }` — no secret crosses the bridge), so
 * relaunch re-binds to the signer lazily on the next sign/decrypt without re-prompting.
 */
export async function connectAndroidSigner(app: InstalledSignerApp): Promise<void> {
	if (!isAndroidNative()) return;
	const { AndroidNativeAccount } =
		await import('applesauce-accounts/accounts/android-native-account');
	const account = await AndroidNativeAccount.fromApp(app);
	manager.addAccount(account);
	manager.setActive(account);
}

// ───────────────────────────── foreground notifications ─────────────────────────────

export interface ChatLocalNotification {
	title: string;
	body: string;
	/** New messages in this batch; native uses it for the locked-screen count. */
	count: number;
	/** Native only: recent decrypted messages, oldest first; native shows the latest six. */
	messages?: CordnBackgroundNotificationMessage[];
	/** Web only: group/favicon icon URL. Native reads its icon from the cache (NativeGroupMetaSync). */
	icon?: string;
	/** Stable group id — dedup tag (web) and coalescing id (native). */
	groupId: string;
	/** Join requests and invitations: the text is useless without its author, so keep
	 *  the body even when previews are off. */
	bypassPreviewGate?: boolean;
	/** Web tap target: open the notifications dialog instead of the group. */
	openNotifications?: boolean;
}

/**
 * Memoized native permission: the check is a Capacitor bridge call and
 * `notifyForUnreadChatMessages` runs per ingested batch, so re-checking per call
 * was pure bridge traffic. Permission only changes through the system
 * dialog/settings — cleared on resume (the appStateChange listener above),
 * never trusted across a backgrounding.
 */
let nativeNotificationPermission: Promise<boolean> | undefined;

export async function ensureNotificationPermission(): Promise<boolean> {
	if (!browser) return false;
	if (isNativePlatform()) {
		nativeNotificationPermission ??= checkNativeNotificationPermission();
		return nativeNotificationPermission;
	}
	if (!('Notification' in window)) return false;
	if (Notification.permission !== 'default') return Notification.permission === 'granted';
	return (await Notification.requestPermission()) === 'granted';
}

async function checkNativeNotificationPermission(): Promise<boolean> {
	try {
		// Check first: requestPermissions() re-shows the system prompt on Android whenever the
		// state isn't 'granted', which would re-prompt on every unread message. Only ask when the
		// user has never been prompted ('prompt'); respect an explicit 'denied'.
		const { display } = await LocalNotifications.checkPermissions();
		if (display !== 'prompt') return display === 'granted';
		const after = await LocalNotifications.requestPermissions();
		return after.display === 'granted';
	} catch {
		// A transient plugin failure must not poison the memo — clear so the
		// next call retries.
		nativeNotificationPermission = undefined;
		return false;
	}
}

/**
 * Marks the one-time Doze-exemption ask at launch (mirrors the `cordn.deliveryMode` convention).
 * Stores the ask time so the chat-page reminder banner can tell "asked earlier" from "asked this
 * session" and stay quiet right after the system dialog.
 */
export const BATTERY_EXEMPTION_ASKED_KEY = 'cordn.batteryPromptShown';

/**
 * One-time Doze-exemption ask at launch (Android only). Aggressive OEM battery management silently
 * pauses the background poll — the main source of "notifications aren't reliable" reports — and
 * `ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` is a single system dialog that opts Cordn out.
 * Asked at most once ever (flag set once the dialog opens), so a denial is never re-nagged and the
 * Settings → Notifications page stays the manual path. Already-exempted devices skip without
 * setting the flag, so a later revocation can prompt again on the next launch.
 */
async function requestBatteryExemptionOnce(): Promise<void> {
	if (!isAndroidNative()) return;
	try {
		if (localStorage.getItem(BATTERY_EXEMPTION_ASKED_KEY)) return;
		if ((await CordnBackground.isBatteryExempted()).exempted) return;
		await CordnBackground.requestBatteryExemption();
		localStorage.setItem(BATTERY_EXEMPTION_ASKED_KEY, String(Date.now()));
	} catch {
		// plugin unavailable or the dialog failed to open — retry on a later launch
	}
}

export async function showLocalNotification(n: ChatLocalNotification): Promise<void> {
	if (!browser) return;
	// Re-check at post time: the profile lookup before this call can outlive a
	// settings change, and opting out must hide text immediately on web too.
	const count = Math.max(1, n.count);
	const level = getNotificationContentLevel();
	const hideContent = level === 'none' && !n.bypassPreviewGate;
	const title = hideContent ? 'Cordn' : n.title || 'Cordn';
	const body = hideContent ? notificationBodyHiddenByLevel(count) : n.body;
	const messages = level === 'none' ? undefined : n.messages;
	if (isNativePlatform()) {
		// Suppress while foregrounded — the in-app UI already surfaces attention (title badge, unread dots).
		if (appActive) return;
		// Unified native renderer (same icon/channel/format as the background worker). The icon comes
		// from the native cache (NativeGroupMetaSync), not passed here — Capacitor LocalNotifications
		// ignored the web `icon` field anyway, which is why live-path notifications used to have no
		// icon. Web stays on the browser Notification API below.
		void postMessageNotification(n.groupId, title, body, count, messages);
		return;
	}
	if (!('Notification' in window) || Notification.permission !== 'granted') return;
	const notification = new Notification(title, {
		body,
		icon: n.icon,
		tag: `cordn-group-${n.groupId}`
	});
	// Track so a foreground/focus event can close stale entries (see clearShownNotifications).
	activeWebNotifications.add(notification);
	notification.onclick = () => {
		window.focus();
		if (n.openNotifications) {
			notificationsDialog.open = true;
			void goto(resolve('/chat'));
			return;
		}
		goto(resolve('/chat/[id]', { id: groupRouteId(n.groupId) }));
	};
	notification.onclose = () => activeWebNotifications.delete(notification);
	notification.onerror = () => activeWebNotifications.delete(notification);
}

/**
 * Dismiss Cordn message notifications — all of them, or just the given groups' (reading a
 * group clears its own entry immediately). Web: closes the Notifications this tab still owns.
 * Native: cancels each group's notification by id (per-id, never cancelAll — the ongoing
 * CHANNEL_SYNC foreground-service notification must keep running).
 */
export async function clearShownNotifications(gids?: string[]): Promise<void> {
	if (!browser) return;
	if (isNativePlatform()) {
		try {
			await CordnBackground.clearMessageNotifications(gids ? { gids } : {});
		} catch {
			// never block on a failed clear
		}
		return;
	}
	for (const n of activeWebNotifications) {
		if (gids && !gids.some((gid) => n.tag === `cordn-group-${gid}`)) continue;
		n.close();
		activeWebNotifications.delete(n);
	}
}

// ───────────────────────────── unified native poster + dedupe (notification consolidation) ─────────────────────────────

/**
 * Post a native message notification via the unified native renderer — identical icon/channel/
 * format to the background worker. Native-only; web stays on the browser Notification API. The
 * icon is read from the native cache (kept fresh by NativeGroupMetaSync), so no icon crosses the
 * bridge here. Collapses the old two-renderer drift (live path via Capacitor LocalNotifications,
 * worker via NotificationCompat) into one.
 */
export async function postMessageNotification(
	gid: string,
	title: string,
	body: string,
	count = 1,
	messages?: CordnBackgroundNotificationMessage[]
): Promise<void> {
	if (!isNativePlatform()) return;
	try {
		await CordnBackground.postMessageNotification({ gid, title, body, count, messages });
	} catch {
		// never block chat on a failed notification
	}
}

/**
 * Advance the worker's nativeCursor to [cursor] so it skips messages the live ingestion path
 * already handled. Kills the double-notify: a message that arrives in the grace period used to
 * be posted by the live path (decrypted) and then again ~one cycle later by the worker (count)
 * because nativeCursor lagged behind fetchCursor. MAX-clamped on the native side.
 */
export async function advanceNativeCursor(gid: string, cursor: number): Promise<void> {
	if (!isNativePlatform()) return;
	try {
		await CordnBackground.advanceNativeCursor({ gid, cursor });
	} catch {
		// best-effort — a missed advance just risks one redundant worker notification
	}
}

/**
 * Consume a group id captured from a notification-tap launch (native deep link) and open that
 * conversation. No-op on web. Called on cold start and on resume so tapping a background
 * notification opens the right chat instead of the default /chat.
 */
export async function routeLaunchGid(): Promise<void> {
	if (!isNativePlatform()) return;
	const gid = await CordnBackground.consumeLaunchGid()
		.then((r) => r.gid)
		.catch(() => null);
	if (!gid) return;
	// Land at the FIRST UNREAD message, not the bottom: the open-at-first-unread
	// snapshot (ChatShell) reads the local store once, at open — and the notified
	// messages exist only as staged sidecar bytes until the drain ingests them.
	// Sequence behind the (shared, deduped) drain so the group opens with them
	// already stored; bounded so a hung plugin can't strand navigation (the
	// timeout falls back to today's immediate open, same as web).
	try {
		await Promise.race([runDrain(), new Promise((resolve) => setTimeout(resolve, 2000))]);
	} catch {
		// drainBackgroundSidecar never rejects in practice — belt and braces
	}
	goto(resolve('/chat/[id]', { id: groupRouteId(gid) }));
}

// ───────────────────────────── share target (Android SEND intent) ─────────────────────────────

/** A share captured from another app (Android SEND intent), staged for the /chat/share picker. */
export interface PendingShare {
	kind: 'text';
	text: string;
}

/**
 * In-memory handoff from the native router (`routeSharedContent`) to the `/chat/share` route. The
 * router drains the SEND intent on cold start / resume and navigates there; the route drains this
 * stash on mount. Web's `share_target` GET params bypass it entirely (read in +page.ts load).
 */
let stashedShare: PendingShare | null = null;

/** Drain the staged share (native). Returns null when the app wasn't opened from a share. */
export function consumeStashedShare(): PendingShare | null {
	const share = stashedShare;
	stashedShare = null;
	return share;
}

/**
 * Consume a pending Android SEND share and route to the group picker. No-op on web. Called on
 * cold start and resume (alongside `routeLaunchGid`). The SEND intent is not surfaced by
 * `@capacitor/app`'s `appUrlOpen` (VIEW deep links only), so this plugin owns the capture.
 */
export async function routeSharedContent(): Promise<void> {
	if (!isNativePlatform()) return;
	let text: string | undefined;
	try {
		text = (await ShareTarget.consumePendingShare()).text;
	} catch {
		return;
	}
	const trimmed = text?.trim();
	if (trimmed) {
		stashedShare = { kind: 'text', text: trimmed };
		goto(resolve('/chat/share'));
	}
}

// ───────────────────────────── background poll + sidecar (Phase 2) ─────────────────────────────

/**
 * The app's true local high-watermark for a group. Outbound sends advance `lastCursor` but not
 * `fetchCursor` (roadmap §5), so the fetch watermark alone leaves own messages above it and the
 * worker would re-notify on them. Shared by the seed (`gatherPollGroups`) and the live-path dedupe.
 */
export function groupFetchWatermark(group: { fetchCursor: number; lastCursor: number }): number {
	return Math.max(group.fetchCursor, group.lastCursor);
}

/** Gather the poll set: per group, its coordinator routing + the app's fetchCursor watermark. */
function gatherPollGroups(): PollGroup[] {
	const activePubkey = manager.active?.pubkey;
	return listChatGroups().map((group) => {
		const coordinator = getChatCoordinator(group.coordinatorKey);
		// ponytail: this seam is synchronous and feeds the native sidecar, which
		// can't run the SDK's async relay-resolution chain — keep the
		// default-relay fallback here. Relay-less coordinators get their resolved
		// relays persisted on first in-app contact (markCoordinatorRelaysResolved),
		// so this fallback only ever covers the window before that first contact.
		const relayUrls = coordinator?.relays?.length ? coordinator.relays : defaultRelays;
		const memberPubkeys = listChatGroupMembers(group.id)
			.map((m) => normalizePubKey(m.stablePubkey))
			.filter((p): p is string => Boolean(p));
		return {
			gid: group.id,
			fetchCursor: groupFetchWatermark(group),
			title: getChatGroupDisplayTitle({ group, activePubkey, memberPubkeys }),
			coordinatorServerPubkey: group.coordinatorKey, // the coordinatorKey *is* the server pubkey
			relayUrls,
			mutedUntil: getChatGroupMuteCutoff(group.id)
		};
	});
}

// ───────────────────────────── delivery mode (Phase 3B) ─────────────────────────────

const DELIVERY_MODE_KEY = 'cordn.deliveryMode';

/** Default = Fast @ 5 min (foreground service) + WorkManager 15-min backstop (roadmap §4.2). */
export const DEFAULT_DELIVERY: DeliveryConfig = { mode: 'fast', intervalMinutes: 5 };

export interface DeliveryConfig {
	mode: DeliveryMode;
	/** Minutes between foreground-service polls. Only meaningful for `fast`. */
	intervalMinutes: number;
}

/** Read the stored choice (sync, localStorage). Off-web → default. */
export function getDeliveryConfig(): DeliveryConfig {
	if (!browser) return { ...DEFAULT_DELIVERY };
	try {
		const raw = localStorage.getItem(DELIVERY_MODE_KEY);
		if (raw) {
			const parsed = JSON.parse(raw);
			if (parsed?.mode === 'off' || parsed?.mode === 'standard' || parsed?.mode === 'fast') {
				return { mode: parsed.mode, intervalMinutes: parsed.intervalMinutes ?? 5 };
			}
		}
	} catch {
		// corrupt entry — fall through to default
	}
	return { ...DEFAULT_DELIVERY };
}

/** Persist the choice + push it to native (start/stop the service, reschedule WorkManager). */
export async function setDeliveryConfig(cfg: DeliveryConfig): Promise<void> {
	if (!browser) return;
	localStorage.setItem(DELIVERY_MODE_KEY, JSON.stringify(cfg));
	if (!isNativePlatform()) return;
	try {
		await CordnBackground.configureDelivery({
			mode: cfg.mode,
			intervalMinutes: cfg.intervalMinutes
		});
	} catch {
		// plugin unavailable — foreground-only mode
	}
}

/** Re-apply the stored mode (called on app launch). */
export async function applyDeliveryConfig(): Promise<void> {
	if (!isNativePlatform()) return;
	await setDeliveryConfig(getDeliveryConfig());
}

/**
 * Whether background (hidden) work may run right now. A hidden web tab polls
 * fine. On Android only "fast" mode keeps the app running (foreground service);
 * in "off"/"standard" the OS may freeze the WebView mid-request, and those
 * failures would arm the coordinator read backoff for the next foreground session.
 */
export function canRunBackgroundWork(): boolean {
	if (!browser) return false;
	if (!isNativePlatform()) return true;
	if (document.visibilityState === 'visible') return true;
	return getDeliveryConfig().mode === 'fast';
}

// ───────────────────────────── ongoing calls ─────────────────────────────

/**
 * Put Android into call audio mode and route to the best headset/speaker before the microphone
 * opens. Best-effort: a routing failure must not block the call.
 */
export async function prepareCallAudio(): Promise<void> {
	if (!isNativePlatform()) return;
	try {
		await CordnBackground.prepareCallAudio();
	} catch {
		// The call still connects; only audio routing is missing.
	}
}

/**
 * Keep an active call alive while the Android WebView is backgrounded. The native service owns
 * only the notification, wake lock and declared service types; media stays in the page.
 * Idempotent: calling it again re-declares the types after a mic/camera change.
 * False when it could not start, so the caller retries on the next media change.
 */
export async function startNativeCall(options: {
	title: string;
	microphone: boolean;
	camera: boolean;
}): Promise<boolean> {
	if (!isNativePlatform()) return true;
	try {
		await CordnBackground.startCall(options);
		return true;
	} catch {
		return false;
	}
}

export async function stopNativeCall(): Promise<void> {
	if (!isNativePlatform()) return;
	try {
		await CordnBackground.stopCall();
	} catch {
		// nothing else depends on the stop
	}
}

/** "Hang up" tapped on the ongoing-call notification. */
export async function onNativeCallHangUp(listener: () => void): Promise<void> {
	if (!isNativePlatform()) return;
	try {
		await CordnBackground.addListener('callHangUp', listener);
	} catch {
		// No listener: hang up from the in-app controls instead
	}
}

// ───────────────────────────── group notification mutes ─────────────────────────────

/**
 * Push one group's notification cutoff to the native worker so closed-app polling
 * honors it. Small dedicated call (not a re-seed): seeding also schedules an
 * immediate poll, which a mute toggle has no reason to trigger.
 */
export async function setGroupMuted(gid: string, mutedUntil: number): Promise<void> {
	if (!isNativePlatform()) return;
	try {
		await CordnBackground.setGroupMuted({ gid, mutedUntil });
	} catch {
		// best-effort — the next seed carries the stored cutoff
	}
}

// ───────────────────────────── group metadata cache (Phase 3A) ─────────────────────────────

/**
 * Refresh one group's cached display title, icon bytes and member display labels (rendered by
 * the WebView) so the key-less background worker and the hidden preview can render a rich,
 * name-carrying notification. Hash-gated by the caller (NativeGroupMetaSync) to avoid spamming
 * the bridge on profile re-emits. The label map is the ONLY name source the hidden preview has:
 * no network, no event store, just this cache.
 */
export async function syncGroupMeta(
	gid: string,
	title: string | undefined,
	iconBytes: string | null,
	displayNames: Record<string, string>,
	metaSig: string,
	metaSyncedAt: number
): Promise<boolean> {
	if (!isNativePlatform()) return false;
	try {
		await CordnBackground.upsertGroupMeta({
			gid,
			title,
			iconBytes: iconBytes ?? undefined,
			displayNames,
			metaSig,
			metaSyncedAt
		});
		return true;
	} catch {
		// best-effort — a missed sync self-corrects on the next change
		return false;
	}
}

/** Native-owned metadata-sync state, read back so pushes reconcile with what the phone holds. */
export async function getNativeGroupMetaState(): Promise<{
	account: string | null;
	groups: NativeGroupMetaCacheEntry[];
} | null> {
	if (!isNativePlatform()) return null;
	try {
		const state = await CordnBackground.getGroupMetaState();
		return {
			account: state.account ?? null,
			groups: (state.groups ?? []).map((entry) => ({
				gid: entry.gid,
				metaSig: entry.metaSig ?? null,
				metaSyncedAt: entry.metaSyncedAt ?? 0,
				hasIcon: Boolean(entry.hasIcon)
			}))
		};
	} catch {
		return null;
	}
}

/**
 * Wipe the native group cache (poll set + cached titles/icons/member labels) for an account whose
 * local data is being cleaned up, so nothing outlives it into a later account. Native only;
 * `seed({ groups: [] })` clears the table and records the account. Best-effort by design — the
 * next seed rebuilds whatever is still wanted.
 */
export async function clearBackgroundGroups(accountPubkey: string): Promise<void> {
	if (!isNativePlatform()) return;
	try {
		await CordnBackground.seed({ accountPubkey, groups: [] });
	} catch {
		// plugin unavailable — nothing else depends on the clear
	}
}

/** Push the group set + cursors to the native layer. Call on backgrounding and foregrounding. */
export async function seedBackground(): Promise<void> {
	if (!isNativePlatform()) return;
	const accountPubkey = manager.active?.pubkey;
	if (!accountPubkey) return;
	try {
		// Never seed from an unhydrated group store: an empty gather would WIPE
		// the native poll set (seedGroups drops rows not in the list) and
		// background notifications silently die until the next transition.
		await ensureGroupsLoaded();
		if (!areChatGroupsLoaded()) return;
		// The await above opened an account-switch window: never seed the NEW
		// account's groups under the OLD pubkey — the next transition re-seeds.
		if (manager.active?.pubkey !== accountPubkey) return;
		await CordnBackground.seed({ accountPubkey, groups: gatherPollGroups() });
	} catch {
		// best-effort — a missed seed self-corrects on the next transition
	}
}

/**
 * Drain the sidecar and feed staged bytes into the single MLS ingestion path. This is the
 * *only* place the sidecar is drained (roadmap §11.2). Maps the wire format to the ingestion
 * shape exactly as the network path does (at→createdAt, msg_64→opaqueMessageBase64).
 */
export async function drainBackgroundSidecar(): Promise<void> {
	if (!isNativePlatform()) return;
	let drained;
	try {
		drained = await CordnBackground.drain();
	} catch {
		return;
	}
	if (!drained.messages.length) return;

	const byGid = new Map<string, typeof drained.messages>();
	for (const m of drained.messages) {
		const arr = byGid.get(m.gid);
		if (arr) arr.push(m);
		else byGid.set(m.gid, [m]);
	}
	for (const [gid, rows] of byGid) {
		try {
			await ingestIncomingChatGroupMessages(
				gid,
				rows.map((m) => ({
					cursor: m.cursor,
					createdAt: m.at,
					opaqueMessageBase64: m.msg64
				}))
			);
		} catch (error) {
			// A single group failing to ingest must not block the rest — but never
			// silently: drained rows are already consumed on the native side, so a
			// failure here means recovery only via the coordinator backlog fetch.
			console.warn('[native] sidecar ingest failed', { gid, error });
		}
	}
}

/**
 * Shared sidecar-drain lane: concurrent callers (init, the foreground
 * transition, the sidecarUpdated event, notification-tap routing in
 * routeLaunchGid) join the same in-flight drain instead of racing duplicate
 * drains. The slot clears on settle, so the next caller starts a fresh
 * (idempotent, usually empty) drain.
 */
let drainInFlight: Promise<void> | null = null;

function runDrain(): Promise<void> {
	drainInFlight ??= drainBackgroundSidecar().finally(() => {
		drainInFlight = null;
	});
	return drainInFlight;
}
