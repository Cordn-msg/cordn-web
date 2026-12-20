import { mount, unmount, flushSync } from 'svelte';
import { afterEach, expect, test, vi } from 'vitest';
import AvatarImageTestHarness from './avatar-image.test-harness.svelte';
import { loadedAvatarPictures } from './avatar-context.js';

/**
 * Fallback stays painted until the visible <img> actually has pixels: a warm
 * src in the session set must not mark the avatar loaded on mount (an evicted
 * bitmap would leave a blank disc while the element re-fetches/decodes).
 */

const targets: HTMLElement[] = [];

function makeTarget() {
	const target = document.createElement('div');
	document.body.append(target);
	targets.push(target);
	return target;
}

function mountImage(target: HTMLElement, src: string | undefined) {
	const instance = mount(AvatarImageTestHarness, { target, props: { src } });
	const img = () => target.querySelector<HTMLImageElement>('[data-slot=avatar-image]')!;
	const fallback = () => target.querySelector('[data-slot=avatar-fallback]');
	const status = () => img().getAttribute('data-status');
	return { instance, img, fallback, status };
}

const GIF_BYTES = Uint8Array.from(
	atob('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'),
	(c) => c.charCodeAt(0)
);

afterEach(() => {
	for (const target of targets) target.remove();
	targets.length = 0;
});

test('a warm src stays on the fallback until the visible img loads', async () => {
	const src = URL.createObjectURL(new Blob([GIF_BYTES], { type: 'image/gif' }));
	loadedAvatarPictures.add(src);
	const target = makeTarget();

	const first = mountImage(target, src);
	flushSync();
	expect(first.status()).toBe('loading');
	// Not hidden while loading: the picture paints itself the moment it has
	// pixels, the fallback only covers the gap before that.
	expect(first.img().style.display).toBe('');
	expect(first.fallback()).not.toBeNull();

	await vi.waitFor(() => expect(first.status()).toBe('loaded'));
	flushSync();
	expect(first.fallback()).toBeNull();
	await unmount(first.instance);

	// A same-src remount resolves through the visible <img> again.
	const second = mountImage(target, src);
	flushSync();
	await vi.waitFor(() => expect(second.status()).toBe('loaded'));
	await unmount(second.instance);

	loadedAvatarPictures.delete(src);
	URL.revokeObjectURL(src);
});

test('a failed image shows the fallback and drops the warm src', async () => {
	const src = 'data:image/png;base64,AAAA';
	loadedAvatarPictures.add(src);
	const target = makeTarget();

	const { instance, status, img, fallback } = mountImage(target, src);
	flushSync();
	await vi.waitFor(() => expect(status()).toBe('error'));
	flushSync();
	expect(img().style.display).toBe('none');
	expect(fallback()).not.toBeNull();
	expect(loadedAvatarPictures.has(src)).toBe(false);
	await unmount(instance);
});

test('no src reports error so the fallback shows', async () => {
	const target = makeTarget();
	const { instance, status, fallback } = mountImage(target, undefined);
	flushSync();
	expect(status()).toBe('error');
	expect(fallback()).not.toBeNull();
	await unmount(instance);
});
