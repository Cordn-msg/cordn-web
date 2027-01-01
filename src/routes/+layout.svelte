<script lang="ts">
	import './layout.css';
	import * as Tooltip from '$lib/components/ui/tooltip';
	import { Toaster } from 'svelte-sonner';
	import { ModeWatcher } from 'mode-watcher';
	import { QueryClientProvider } from '@tanstack/svelte-query';
	import { queryClient } from '$lib/query-client';
	import AppUpdateBanner from '$lib/components/AppUpdateBanner.svelte';
	import NativeAppUpdateBanner from '$lib/components/NativeAppUpdateBanner.svelte';
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import { initNativeShell } from '$lib/services/nativeBridge';
	import { initAppearance } from '$lib/themes/appearance.svelte';
	import { defineCustomElements } from '@ionic/pwa-elements/loader';

	let { children } = $props();
	// The hidden notification-preview WebView loads this route with no Capacitor
	// bridge and no user-visible UI. Keep the app shell (and every startup side
	// effect it owns) out of that boot.
	const backgroundPreview = $derived(page.url.pathname.startsWith('/background-preview'));

	// Top-center toasts clear chat headers and the composer: bottom-anchored
	// toasts covered the message input on mobile. Safe-area inset included.
	const toastTopOffset = {
		top: 'calc(64px + var(--safe-area-inset-top, env(safe-area-inset-top, 0px)))'
	};

	// Native cold-start lands on /chat via capacitor.config.ts `server.appStartPath` (the
	// WebView's first URL is https://localhost/chat), so no client redirect is needed here.
	// Deep links and notification taps override it via their launch URL.
	onMount(() => {
		if (backgroundPreview) return;
		// Register @ionic/pwa-elements' web components (pwa-camera-modal) once, lazily. @capacitor/camera's
		// web `takePhoto` looks up `pwa-camera-modal` via customElements.get(); without this registration it
		// logs a warning and falls back to a plain file input (which made 'Take Photo' duplicate 'Image' on
		// web). Harmless no-op on native, where takePhoto uses the real camera intent.
		defineCustomElements(window);
		void initNativeShell();
		// Re-apply the stored theme post-hydration (the app.html inline script has
		// already painted it) and run the one-time default migration.
		void initAppearance();
	});
</script>

<svelte:head><link rel="icon" href="/favicon.svg" /></svelte:head>

{#if backgroundPreview}
	{@render children()}
{:else}
	<Toaster position="top-center" offset={toastTopOffset} mobileOffset={toastTopOffset} />
	<ModeWatcher />
	<AppUpdateBanner />
	<NativeAppUpdateBanner />

	<QueryClientProvider client={queryClient}>
		<Tooltip.Provider>
			{@render children()}
		</Tooltip.Provider>
	</QueryClientProvider>
{/if}
