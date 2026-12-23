import { beforeEach, describe, expect, test, vi } from 'vitest';

const h = vi.hoisted(() => ({ native: false }));

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/services/nativeShims', () => ({
	isNativePlatform: () => h.native
}));
vi.mock('cordn-background', () => ({
	CordnBackground: { setNotificationPreviews: vi.fn(() => Promise.resolve()) }
}));

type SettingsModule = typeof import('./chatNotificationSettings');
let settings: SettingsModule;
const storage = new Map<string, string>();

beforeEach(async () => {
	storage.clear();
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => storage.get(key) ?? null,
		setItem: (key: string, value: string) => void storage.set(key, value),
		removeItem: (key: string) => void storage.delete(key)
	});
	vi.resetModules();
	settings = await import('./chatNotificationSettings');
});

describe('notification content levels', () => {
	test('defaults to full', () => {
		expect(settings.getNotificationContentLevel()).toBe('full');
	});

	test('migrates the legacy boolean previews key', () => {
		storage.set('cordn.notificationPreviews', '0');
		expect(settings.getNotificationContentLevel()).toBe('none');
	});

	test('stores the level and keeps the legacy key in sync', () => {
		settings.setNotificationContentLevel('sender');
		expect(settings.getNotificationContentLevel()).toBe('sender');
		expect(storage.get('cordn.notificationPreviews')).toBe('0');
		settings.setNotificationContentLevel('full');
		expect(storage.get('cordn.notificationPreviews')).toBe('1');
		settings.setNotificationContentLevel('none');
		expect(storage.get('cordn.notificationPreviews')).toBe('0');
	});
});
