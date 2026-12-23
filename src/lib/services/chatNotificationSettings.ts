import { browser } from '$app/environment';
import { CordnBackground } from 'cordn-background';
import { isNativePlatform } from '$lib/services/nativeShims';

/**
 * How much a message notification may show (Settings → Notifications):
 *  - `full`: chat title and the message text;
 *  - `sender`: chat title and who wrote it, never what was written;
 *  - `none`: the app name and "New message", not even the chat title.
 */
export type NotificationContentLevel = 'full' | 'sender' | 'none';

export const NOTIFICATION_CONTENT_KEY = 'cordn.notificationContent';
/** Legacy boolean ("1"/"0"); only `full` sets "1", so a downgrade never reveals text. */
export const NOTIFICATION_PREVIEWS_KEY = 'cordn.notificationPreviews';

function isLevel(value: unknown): value is NotificationContentLevel {
	return value === 'full' || value === 'sender' || value === 'none';
}

export function getNotificationContentLevel(): NotificationContentLevel {
	if (!browser) return 'full';
	const stored = localStorage.getItem(NOTIFICATION_CONTENT_KEY);
	if (isLevel(stored)) return stored;
	return localStorage.getItem(NOTIFICATION_PREVIEWS_KEY) === '0' ? 'none' : 'full';
}

export function setNotificationContentLevel(level: NotificationContentLevel): void {
	if (!browser) return;
	localStorage.setItem(NOTIFICATION_CONTENT_KEY, level);
	localStorage.setItem(NOTIFICATION_PREVIEWS_KEY, level === 'full' ? '1' : '0');
	if (isNativePlatform()) {
		void CordnBackground.setNotificationPreviews({ level }).catch(() => undefined);
	}
}

export function notificationBodyHiddenByLevel(count: number): string {
	return count === 1 ? 'New message' : `${count} new messages`;
}

/** Push the stored choice to the native worker. Called from the native bootstrap. */
export async function applyNotificationPreviewsSetting(): Promise<void> {
	if (!isNativePlatform()) return;
	try {
		await CordnBackground.setNotificationPreviews({ level: getNotificationContentLevel() });
	} catch {
		// Plugin unavailable — the native default (full) still applies.
	}
}
