<script lang="ts">
	import { browser } from '$app/environment';
	import { untrack } from 'svelte';
	import { Spinner } from '$lib/components/ui/spinner';
	import {
		cancelMediaUpload,
		peekMessageMedia,
		peekResolvedMedia,
		resolveMessageMedia,
		getMediaAutoLoad,
		mediaUploadProgress,
		isMessageMediaLoaded,
		isMessageMediaFailed,
		markMessageMediaLoaded,
		markMessageMediaFailed,
		clearMessageMediaFailure,
		type ResolvedMedia
	} from '$lib/services/chatMediaStorage.svelte';
	import { openMediaLightbox } from '$lib/services/chatMediaLightbox.svelte';
	import {
		blurFocusedEditable,
		cn,
		downloadObjectUrl,
		formatBytes,
		mediaExtLabel
	} from '$lib/utils';
	import AlertTriangle from '@lucide/svelte/icons/alert-triangle';
	import Download from '@lucide/svelte/icons/download';
	import FileText from '@lucide/svelte/icons/file-text';
	import ImageIcon from '@lucide/svelte/icons/image';
	import X from '@lucide/svelte/icons/x';
	import VoiceNotePlayer from './VoiceNotePlayer.svelte';
	import type { ChatMessage } from './chat.types';

	/**
	 * Structural slice of a message that this view reads. Loose on purpose so
	 * both the chat-bubble render model (ChatMessage, keyed by `eventId`) and the
	 * rich/sidebar model (StoredChatMessage, keyed by `id`) can render media
	 * without an adapter — they only need tags + the stashed per-epoch key.
	 */
	type MediaViewMessage = Pick<
		ChatMessage,
		'media' | 'tags' | 'mediaKeyBase64' | 'deliveryState'
	> & {
		eventId?: string;
		id?: string;
		isOwn?: boolean;
	};

	/**
	 * Renders a message's media attachment. Two sources:
	 *  - Optimistic (`media`): the sender's just-picked file, shown from a local
	 *    plaintext preview URL with an in-item upload spinner.
	 *  - Confirmed (`imeta` in `tags` + stashed `mediaKeyBase64`): the encrypted
	 *    blob, fetched + decrypted lazily on mount and cached.
	 *
	 * Isolated from ChatMessageItem so the resolve/effect lifecycle doesn't weigh
	 * down the virtualized row; the storage cache (keyed by plaintext hash) makes
	 * remounts cheap. Shared with the message-info sidebar (DefaultRich).
	 */
	let { message }: { message: MediaViewMessage } = $props();

	const optimistic = $derived(message.media);
	const ref = $derived(message.tags ? peekMessageMedia(message.tags) : null);
	const messageId = $derived(message.eventId ?? message.id ?? '');

	// Seed from the session media cache so a remounted row paints its picture on
	// the first frame — no spinner flash or row-height shift while the effect
	// below re-resolves what we already hold. Same gates as that effect: this
	// runs before the first paint, an effect could not.
	let resolved = $state<ResolvedMedia | null>(
		untrack(() => {
			if (optimistic || !ref || !message.mediaKeyBase64) return null;
			if (!getMediaAutoLoad() && !isMessageMediaLoaded(messageId)) return null;
			if (isMessageMediaFailed(ref.plaintextHashHex)) return null;
			return peekResolvedMedia(ref.plaintextHashHex);
		})
	);
	let loading = $state(false);
	let failed = $state(false);
	// The `<img>` failed to decode the bytes (e.g. a HEIC from old sends that
	// predate truthful labeling): fall back to the generic file card instead of
	// a silent blank — the blob still downloads and opens in a native viewer.
	let imageDecodeFailed = $state(false);

	// Resolve only confirmed media (optimistic items show the local preview).
	$effect(() => {
		if (!browser) return;
		if (optimistic) {
			resolved = null;
			loading = false;
			failed = false;
			return;
		}
		const currentRef = ref;
		const key = message.mediaKeyBase64;
		if (!currentRef || !key || !message.tags) {
			resolved = null;
			loading = false;
			return;
		}
		// Auto-load gates the fetch/decrypt. The override lives in module scope
		// (survives row remounts) so scroll-away-and-back keeps media loaded.
		if (!getMediaAutoLoad() && !isMessageMediaLoaded(messageId)) {
			resolved = null;
			loading = false;
			return;
		}
		// A remembered failure settles straight on the error card — no re-fetch on
		// row remounts or messages-array identity churn (the blink loop). Reading
		// the set here also re-runs this effect when a retry tap clears the mark.
		if (isMessageMediaFailed(currentRef.plaintextHashHex)) {
			resolved = null;
			loading = false;
			failed = true;
			return;
		}
		// Churn guard (playing media): the messages array rebuilds with fresh
		// ChatMessage objects on every groups-store write — same tags refs, but the
		// new identities re-run this effect, and flipping `loading` unmounts a
		// playing <video>/<VoiceNotePlayer> (playback resets to 0:00). The cache is
		// keyed by plaintext hash, so an unchanged hash means `resolved` is still
		// current: keep it mounted and skip the no-op re-resolve.
		if (resolved && resolved.plaintextHashHex === currentRef.plaintextHashHex) return;
		loading = true;
		failed = false;
		let cancelled = false;
		resolveMessageMedia({
			messageId,
			tags: message.tags,
			mediaKeyBase64: key
		})
			.then((r) => {
				if (cancelled) return;
				resolved = r;
				loading = false;
			})
			.catch(() => {
				if (cancelled) return;
				markMessageMediaFailed(currentRef.plaintextHashHex);
				failed = true;
				loading = false;
			});
		return () => {
			cancelled = true;
		};
	});

	const hasMedia = $derived(Boolean(optimistic || ref));
	const isOptimisticAudio = $derived(Boolean(optimistic?.mime.startsWith('audio/')));
	const showingImage = $derived(
		optimistic ? optimistic.mime.startsWith('image/') : Boolean(ref?.mime.startsWith('image/'))
	);
	// Upload progress lives in the `mediaUploadProgress` registry, NOT the message
	// object — so a per-tick progress update re-renders only this bubble, never the
	// virtualized list (the source of the upload flicker). Presence of an entry = uploading.
	const uploadState = $derived(optimistic ? mediaUploadProgress[messageId] : undefined);
	const uploading = $derived(Boolean(uploadState));
	const uploadProgress = $derived(uploadState?.percent ?? null);
	const uploadPhase = $derived(uploadState?.phase);
	const isFailed = $derived(Boolean(message.deliveryState === 'error') || failed);
	const mediaLabel = $derived(mediaExtLabel(ref?.filename, ref?.mime));
</script>

{#if hasMedia}
	<div class={cn('mb-2', showingImage ? 'w-full' : 'max-w-[16rem] sm:max-w-[20rem]')}>
		{#if optimistic}
			<div class="relative">
				{#if isOptimisticAudio}
					<div class="rounded-2xl border border-border/60 bg-background/50 px-3 py-2.5">
						<VoiceNotePlayer
							url={optimistic.previewUrl ?? ''}
							durationMs={optimistic.durationMs}
							waveform={optimistic.waveform ?? []}
							isOwn={message.isOwn}
							id={messageId}
						/>
					</div>
				{:else if optimistic.previewUrl && showingImage && !imageDecodeFailed}
					<button
						type="button"
						class="block max-h-64 w-full overflow-hidden rounded-2xl"
						aria-label="Open image"
						onclick={() =>
							optimistic.previewUrl &&
							openMediaLightbox({
								url: optimistic.previewUrl,
								filename: optimistic.filename,
								mime: optimistic.mime
							})}
					>
						<img
							src={optimistic.previewUrl}
							alt={optimistic.filename}
							class="max-h-64 w-full cursor-zoom-in object-cover"
							onerror={() => (imageDecodeFailed = true)}
						/>
					</button>
				{:else}
					<div
						class="flex items-center gap-2 rounded-xl border border-border/60 bg-background/50 px-2.5 py-2"
					>
						<FileText class="size-4 shrink-0 text-muted-foreground" />
						<div class="min-w-0 flex-1">
							<p class="truncate text-xs">{optimistic.filename}</p>
							{#if optimistic.sizeBytes}
								<p class="text-[10px] text-muted-foreground tabular-nums">
									{formatBytes(optimistic.sizeBytes)}
								</p>
							{/if}
						</div>
					</div>
				{/if}
				{@render uploadOverlay()}
			</div>
		{:else if loading}
			<div
				class="flex h-24 w-48 items-center justify-center rounded-2xl border border-dashed border-border/50"
			>
				<Spinner class="size-5 text-muted-foreground" />
			</div>
		{:else if resolved && resolved.mime.startsWith('image/') && !imageDecodeFailed}
			<button
				type="button"
				class="block max-h-64 w-full overflow-hidden rounded-2xl"
				aria-label="Open image"
				onclick={() =>
					resolved &&
					openMediaLightbox({
						url: resolved.url,
						filename: resolved.filename,
						mime: resolved.mime
					})}
			>
				<img
					src={resolved.url}
					alt={ref?.alt ?? ref?.filename}
					class="max-h-64 w-full cursor-zoom-in object-cover transition-transform hover:scale-[1.02]"
					onerror={() => (imageDecodeFailed = true)}
				/>
			</button>
		{:else if resolved && resolved.mime.startsWith('video/')}
			<!-- ponytail: mirrors InlineMediaUrl's video branch; captions aren't synthesized for arbitrary media. -->
			<!-- svelte-ignore a11y_media_has_caption -->
			<video
				src={resolved.url}
				controls
				preload="metadata"
				onpointerdown={blurFocusedEditable}
				class="max-h-64 w-full rounded-2xl"
			></video>
		{:else if resolved && resolved.mime.startsWith('audio/')}
			<div class="rounded-2xl border border-border/60 bg-background/50 px-3 py-2.5">
				<VoiceNotePlayer
					url={resolved.url}
					durationMs={ref?.durationMs}
					waveform={ref?.waveform ?? []}
					isOwn={message.isOwn}
					id={messageId}
				/>
			</div>
		{:else if resolved}
			<button
				type="button"
				onclick={() => {
					if (resolved) downloadObjectUrl(resolved.url, resolved.filename);
				}}
				class="flex items-center gap-2 rounded-xl border border-border/60 bg-background/50 px-2.5 py-2 transition-colors hover:bg-background"
			>
				<FileText class="size-4 shrink-0 text-muted-foreground" />
				<span class="min-w-0 flex-1 truncate text-xs">{resolved.filename}</span>
				<Download class="size-4 shrink-0 text-muted-foreground" />
			</button>
		{:else if isFailed}
			{#if failed}
				<!-- Load failure (dead store link): a plain error that stays an error fed the
				 remount re-fetch blink loop — the card itself is the retry affordance. -->
				<button
					type="button"
					class={cn(
						'flex items-center gap-2 rounded-xl px-2.5 py-2 text-xs transition-colors',
						message.isOwn
							? 'text-primary-foreground/80'
							: 'text-muted-foreground hover:bg-background/50'
					)}
					title="Retry loading media"
					aria-label="Retry loading media"
					onclick={() => {
						if (!ref) return;
						failed = false;
						clearMessageMediaFailure(ref.plaintextHashHex);
					}}
				>
					<AlertTriangle class="size-4 shrink-0" />
					<span>Couldn't load media</span>
					<span class="opacity-60">· Retry</span>
				</button>
			{:else}
				<div
					class={cn(
						'flex items-center gap-2 rounded-xl px-2.5 py-2 text-xs',
						message.isOwn ? 'text-primary-foreground/80' : 'text-muted-foreground'
					)}
				>
					<AlertTriangle class="size-4 shrink-0" />
					<span>Couldn't load media</span>
				</div>
			{/if}
		{:else}
			<button
				type="button"
				class={cn(
					'flex items-center gap-2 rounded-xl border border-dashed px-2.5 py-2 text-xs transition-colors hover:bg-background/50',
					message.isOwn
						? 'border-primary-foreground/40 text-primary-foreground/80'
						: 'border-border/50 text-muted-foreground'
				)}
				onclick={() => markMessageMediaLoaded(messageId)}
			>
				<ImageIcon class="size-4 shrink-0" />
				Load media
				{#if mediaLabel}<span class="opacity-60">{mediaLabel}</span>{/if}
			</button>
		{/if}
	</div>
{/if}

{#snippet uploadOverlay()}
	{#if uploading}
		<div
			class="absolute inset-0 flex items-center justify-center rounded-2xl bg-background/40 backdrop-blur-[1px]"
		>
			<div class="flex w-2/3 flex-col items-center gap-1">
				{#if uploadProgress === null}
					<Spinner class="size-5" />
				{:else}
					<div class="h-1.5 w-full overflow-hidden rounded-full bg-foreground/20">
						<div
							class="h-full rounded-full bg-foreground transition-[width] duration-200 ease-out"
							style={`width: ${uploadProgress}%`}
						></div>
					</div>
				{/if}
				{#if uploadPhase}
					<span class="text-[10px] text-foreground/80">{uploadPhase}</span>
				{/if}
			</div>
		</div>
		<button
			type="button"
			class="absolute top-2 right-2 z-10 inline-flex size-7 items-center justify-center rounded-full bg-background/90 text-foreground shadow-sm backdrop-blur-sm transition-colors hover:bg-background"
			aria-label="Cancel upload"
			title="Cancel upload"
			onclick={() => cancelMediaUpload(messageId)}
		>
			<X class="size-4" />
		</button>
	{/if}
{/snippet}
