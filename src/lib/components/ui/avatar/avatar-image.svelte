<script lang="ts">
	import { getContext } from 'svelte';
	import type { HTMLImgAttributes } from 'svelte/elements';
	import { cn, type WithElementRef } from '$lib/utils.js';
	import {
		AVATAR_STATUS_KEY,
		loadedAvatarPictures,
		type AvatarStatusContext
	} from './avatar-context.js';

	let {
		ref = $bindable(null),
		src = undefined,
		class: className,
		style = undefined,
		...restProps
	}: WithElementRef<HTMLImgAttributes> = $props();

	const avatar = getContext<AvatarStatusContext>(AVATAR_STATUS_KEY);

	// The visible <img> is the only proof of pixels: the warm set must not hide
	// the fallback early (an evicted bitmap would leave a blank disc until it
	// re-decodes). `complete` covers a same-src remount that decoded before the
	// effect ran; otherwise the img's own load/error events drive the status.
	// The picture itself is never gated on that status: it sits over the fallback
	// and paints the moment the browser has pixels for it (decoded in the same
	// frame, so a warm remount shows no fallback flash at all).
	$effect(() => {
		const currentSrc = src;
		if (!currentSrc) {
			avatar.set('error');
			return;
		}
		const image = ref as HTMLImageElement | null;
		if (!image) return;
		if (image.complete) {
			avatar.set(image.naturalWidth > 0 ? 'loaded' : 'error');
		} else {
			avatar.set('loading');
		}
	});
</script>

<img
	bind:this={ref}
	{src}
	data-slot="avatar-image"
	data-status={avatar.status}
	style:display={avatar.status === 'error' ? 'none' : undefined}
	{style}
	class={cn('absolute inset-0 rounded-full object-cover', className)}
	decoding="sync"
	onload={(event) => {
		const loadedSrc = event.currentTarget.getAttribute('src');
		if (loadedSrc) loadedAvatarPictures.add(loadedSrc);
		avatar.set('loaded');
	}}
	onerror={(event) => {
		// A warm src can still die later (expired link, deleted avatar): drop it so
		// the fallback shows and the next mount re-probes instead of trusting it.
		const failedSrc = event.currentTarget.getAttribute('src');
		if (failedSrc) loadedAvatarPictures.delete(failedSrc);
		avatar.set('error');
	}}
	{...restProps}
/>
