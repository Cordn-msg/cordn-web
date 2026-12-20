<script lang="ts">
	import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
	import { Button } from '$lib/components/ui/button';
	import Plus from '@lucide/svelte/icons/plus';
	import Camera from '@lucide/svelte/icons/camera';
	import Video from '@lucide/svelte/icons/video';
	import ImageIcon from '@lucide/svelte/icons/image';
	import FileText from '@lucide/svelte/icons/file-text';
	import ImagePlay from '@lucide/svelte/icons/image-play';
	import BarChart3 from '@lucide/svelte/icons/bar-chart-3';
	import CalendarPlus from '@lucide/svelte/icons/calendar-plus';
	import Smile from '@lucide/svelte/icons/smile';
	import { isNativePlatform } from '$lib/services/nativeShims';

	/** Composer actions menu — the `+` next to the composer. Camera capture (photo on all platforms,
	 * video native-only), image/document/GIF pickers, and the poll composer. A discrete, exported
	 * component so further non-media actions (payments, etc.) can be appended to the same dropdown
	 * later without touching the composer. */
	let {
		onTakePhoto = () => {},
		onTakeVideo = () => {},
		onPickImage = () => {},
		onPickDocument = () => {},
		onPickGif = () => {},
		onCreatePoll = () => {},
		onCreateEvent = () => {},
		onPickEmoji = () => {}
	}: {
		onTakePhoto?: () => void;
		onTakeVideo?: () => void;
		onPickImage?: () => void;
		onPickDocument?: () => void;
		onPickGif?: () => void;
		onCreatePoll?: () => void;
		onCreateEvent?: () => void;
		onPickEmoji?: () => void;
	} = $props();
</script>

<DropdownMenu.Root>
	<DropdownMenu.Trigger>
		{#snippet child({ props })}
			<Button
				{...props}
				type="button"
				variant="ghost"
				size="icon"
				class="size-10 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
				aria-label="Add attachment or emoji"
				title="Add attachment or emoji"
			>
				<Plus class="size-5" />
			</Button>
		{/snippet}
	</DropdownMenu.Trigger>
	<DropdownMenu.Content align="start" side="top" class="w-48">
		<DropdownMenu.Item onclick={onTakePhoto} class="gap-2">
			<Camera class="size-4" />
			<span>Take Photo</span>
		</DropdownMenu.Item>
		{#if isNativePlatform()}
			<DropdownMenu.Item onclick={onTakeVideo} class="gap-2">
				<Video class="size-4" />
				<span>Record Video</span>
			</DropdownMenu.Item>
		{/if}
		<DropdownMenu.Item onclick={onPickImage} class="gap-2">
			<ImageIcon class="size-4" />
			<span>Image</span>
		</DropdownMenu.Item>
		<DropdownMenu.Item onclick={onPickGif} class="gap-2">
			<ImagePlay class="size-4" />
			<span>GIF</span>
		</DropdownMenu.Item>
		<DropdownMenu.Item onclick={onPickEmoji} class="gap-2">
			<Smile class="size-4" />
			<span>Custom emoji</span>
		</DropdownMenu.Item>
		<DropdownMenu.Item onclick={onPickDocument} class="gap-2">
			<FileText class="size-4" />
			<span>Document</span>
		</DropdownMenu.Item>
		<DropdownMenu.Item onclick={onCreatePoll} class="gap-2">
			<BarChart3 class="size-4" />
			<span>Poll</span>
		</DropdownMenu.Item>
		<DropdownMenu.Item onclick={onCreateEvent} class="gap-2">
			<CalendarPlus class="size-4" />
			<span>Event</span>
		</DropdownMenu.Item>
	</DropdownMenu.Content>
</DropdownMenu.Root>
