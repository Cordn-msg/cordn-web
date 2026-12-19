import { afterEach, expect, test, vi } from 'vitest';
import { renderNotificationIconFromSrc } from './chatGroupDisplay';

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

test('an image that never settles times out and yields no icon', async () => {
	vi.useFakeTimers();
	vi.stubGlobal(
		'Image',
		class {
			crossOrigin = '';
			onload: (() => void) | null = null;
			onerror: (() => void) | null = null;
			set src(_value: string) {}
		}
	);
	const pending = renderNotificationIconFromSrc('https://example.invalid/slow.png');
	await vi.advanceTimersByTimeAsync(10_000);
	await expect(pending).resolves.toBeNull();
});
