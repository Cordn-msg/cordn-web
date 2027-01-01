import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	currentClientTag,
	getSendClientTag,
	resolveEnterKeySends,
	setSendClientTag
} from './chatComposerSettings.svelte';

describe('resolveEnterKeySends', () => {
	it('explicit overrides win on any device', () => {
		expect(resolveEnterKeySends('send', true)).toBe(true);
		expect(resolveEnterKeySends('send', false)).toBe(true);
		expect(resolveEnterKeySends('newline', false)).toBe(false);
		expect(resolveEnterKeySends('newline', true)).toBe(false);
	});

	it('auto sends on keyboard devices and inserts a newline on touch devices', () => {
		expect(resolveEnterKeySends('auto', false)).toBe(true);
		expect(resolveEnterKeySends('auto', true)).toBe(false);
	});
});

describe('sendClientTag setting', () => {
	afterEach(async () => {
		setSendClientTag(true);
		vi.doUnmock('$app/environment');
		vi.resetModules();
		vi.unstubAllGlobals();
	});

	it('is on by default and currentClientTag follows opt-out live', () => {
		expect(getSendClientTag()).toBe(true);
		const tag = currentClientTag();
		expect(tag?.[0]).toBe('client');
		expect(tag?.[1]).toBe('cordn-web');
		expect(tag?.[2]).toBeTruthy();

		setSendClientTag(false);
		expect(getSendClientTag()).toBe(false);
		expect(currentClientTag()).toBeNull();

		setSendClientTag(true);
		expect(currentClientTag()).toEqual(tag);
	});

	it('persists opt-out in localStorage as cordn.sendClientTag (default on unless "false")', async () => {
		const store = new Map<string, string>();
		vi.stubGlobal('localStorage', {
			getItem: (k: string) => store.get(k) ?? null,
			setItem: (k: string, v: string) => void store.set(k, v),
			removeItem: (k: string) => void store.delete(k)
		});
		vi.doMock('$app/environment', () => ({ browser: true }));

		vi.resetModules();
		const first = await import('./chatComposerSettings.svelte');
		expect(first.getSendClientTag()).toBe(true);
		expect(store.get('cordn.sendClientTag')).toBeUndefined();

		first.setSendClientTag(false);
		expect(store.get('cordn.sendClientTag')).toBe('false');

		vi.resetModules();
		const reloaded = await import('./chatComposerSettings.svelte');
		expect(reloaded.getSendClientTag()).toBe(false);
		expect(reloaded.currentClientTag()).toBeNull();
	});
});
