<script lang="ts">
	import { Button } from '$lib/components/ui/button';
	import {
		DropdownMenuRoot,
		DropdownMenuContent,
		DropdownMenuItem,
		DropdownMenuTrigger
	} from '$lib/components/ui/dropdown-menu';
	import EmojiPicker from './EmojiPicker.svelte';
	import ChatReactionPicker from './ChatReactionPicker.svelte';
	import { persistCustomReaction } from './reactionPicker.svelte';
	import type { ChatMessage } from './chat.types';
	import Copy from '@lucide/svelte/icons/copy';
	import CornerUpLeft from '@lucide/svelte/icons/corner-up-left';
	import Download from '@lucide/svelte/icons/download';
	import Ellipsis from '@lucide/svelte/icons/ellipsis';
	import Info from '@lucide/svelte/icons/info';
	import Pencil from '@lucide/svelte/icons/pencil';
	import Pin from '@lucide/svelte/icons/pin';
	import SmilePlus from '@lucide/svelte/icons/smile-plus';
	import Trash2 from '@lucide/svelte/icons/trash-2';
	import X from '@lucide/svelte/icons/x';

	let {
		count,
		single = null,
		canCopy = false,
		deletableCount = 0,
		canReact = false,
		canReply = false,
		canPin = false,
		canDownload = false,
		canEdit = false,
		canEditEvent = false,
		canCancelEvent = false,
		deleting = false,
		onCancel,
		onCopy,
		onDelete,
		onReply = () => {},
		onReact = () => {},
		onPin = () => {},
		onInfo = () => {},
		onEdit = () => {},
		onEditEvent = () => {},
		onCancelEvent = () => {},
		onDownload = () => {}
	}: {
		count: number;
		single?: ChatMessage | null;
		canCopy?: boolean;
		deletableCount?: number;
		canReact?: boolean;
		canReply?: boolean;
		canPin?: boolean;
		canDownload?: boolean;
		canEdit?: boolean;
		canEditEvent?: boolean;
		canCancelEvent?: boolean;
		deleting?: boolean;
		onCancel: () => void;
		onCopy: () => void | Promise<void>;
		onDelete: () => void;
		onReply?: () => void;
		onReact?: (reaction: string) => void | Promise<void>;
		onPin?: () => void | Promise<void>;
		onInfo?: () => void;
		onEdit?: () => void;
		onEditEvent?: () => void;
		onCancelEvent?: () => void;
		onDownload?: () => void | Promise<void>;
	} = $props();

	let reactionMenuOpen = $state(false);
	let emojiPickerOpen = $state(false);
	const deleteTitle = $derived(
		deletableCount < count ? `Delete ${deletableCount} of ${count} messages` : 'Delete'
	);

	async function chooseReaction(reaction: string) {
		reactionMenuOpen = false;
		await onReact(reaction);
	}

	function openCustomEmoji() {
		reactionMenuOpen = false;
		emojiPickerOpen = true;
	}
</script>

<header
	class="border-b border-border bg-background/95 backdrop-blur supports-backdrop-filter:bg-background/80"
>
	<div class="flex items-center justify-between gap-2 px-4 py-3 md:px-6">
		<div class="flex min-w-0 flex-1 items-center gap-3">
			<Button
				type="button"
				variant="outline"
				size="icon"
				class="h-10 w-10 shrink-0 rounded-xl"
				disabled={deleting}
				onclick={onCancel}
				aria-label="Cancel selection"
				title="Cancel selection"
			>
				<X class="size-5" />
			</Button>
			<p class="min-w-0 truncate text-lg font-semibold tracking-tight" aria-live="polite">
				{deleting ? 'Deleting…' : `${count} selected`}
			</p>
		</div>

		<div class="flex shrink-0 items-center gap-0.5">
			{#if !deleting && canReply}
				<Button
					type="button"
					variant="ghost"
					size="icon"
					class="size-10 rounded-xl text-muted-foreground hover:text-foreground"
					onclick={onReply}
					aria-label="Reply"
					title="Reply"
				>
					<CornerUpLeft class="size-4" />
				</Button>
			{/if}

			{#if !deleting && canReact}
				<DropdownMenuRoot bind:open={reactionMenuOpen}>
					<DropdownMenuTrigger>
						{#snippet child({ props })}
							<Button
								{...props}
								type="button"
								variant="ghost"
								size="icon"
								class="size-10 rounded-xl text-muted-foreground hover:text-foreground"
								aria-label="Add reaction"
								title="Add reaction"
							>
								<SmilePlus class="size-4" />
							</Button>
						{/snippet}
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" sideOffset={8} class="w-72 max-w-[calc(100vw-1rem)] p-2">
						<ChatReactionPicker
							onReact={(reaction) => chooseReaction(reaction)}
							onOpenCustomEmoji={openCustomEmoji}
						/>
					</DropdownMenuContent>
				</DropdownMenuRoot>
			{/if}

			<Button
				type="button"
				variant="ghost"
				size="icon"
				class="size-10 rounded-xl text-muted-foreground hover:text-foreground"
				disabled={deleting || !canCopy}
				onclick={() => void onCopy()}
				aria-label="Copy"
				title={canCopy ? 'Copy' : 'Nothing to copy'}
			>
				<Copy class="size-4" />
			</Button>

			{#if deletableCount > 0}
				<Button
					type="button"
					variant="ghost"
					size="icon"
					class="size-10 rounded-xl text-destructive hover:bg-destructive/10 hover:text-destructive"
					disabled={deleting}
					onclick={onDelete}
					aria-label="Delete"
					title={deleteTitle}
				>
					<Trash2 class="size-4" />
				</Button>
			{/if}

			{#if single}
				<DropdownMenuRoot>
					<DropdownMenuTrigger>
						{#snippet child({ props })}
							<Button
								{...props}
								type="button"
								variant="ghost"
								size="icon"
								class="size-10 rounded-xl text-muted-foreground hover:text-foreground"
								disabled={deleting}
								aria-label="More message actions"
								title="More"
							>
								<Ellipsis class="size-4" />
							</Button>
						{/snippet}
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" sideOffset={8} class="w-52 rounded-xl">
						{#if canPin}
							<DropdownMenuItem onSelect={onPin} class="gap-2">
								<Pin class="size-4" />
								<span>{single.pinned ? 'Unpin' : 'Pin'}</span>
							</DropdownMenuItem>
						{/if}
						{#if canDownload}
							<DropdownMenuItem onSelect={() => void onDownload()} class="gap-2">
								<Download class="size-4" />
								<span>Download</span>
							</DropdownMenuItem>
						{/if}
						<DropdownMenuItem onSelect={onInfo} class="gap-2">
							<Info class="size-4" />
							<span>Message info</span>
						</DropdownMenuItem>
						{#if canEdit}
							<DropdownMenuItem onSelect={onEdit} class="gap-2">
								<Pencil class="size-4" />
								<span>Edit</span>
							</DropdownMenuItem>
						{/if}
						{#if canEditEvent}
							<DropdownMenuItem onSelect={onEditEvent} class="gap-2">
								<Pencil class="size-4" />
								<span>Edit event</span>
							</DropdownMenuItem>
						{/if}
						{#if canCancelEvent}
							<DropdownMenuItem onSelect={onCancelEvent} class="gap-2 text-destructive">
								<Trash2 class="size-4" />
								<span>Cancel event</span>
							</DropdownMenuItem>
						{/if}
					</DropdownMenuContent>
				</DropdownMenuRoot>
			{/if}
		</div>
	</div>
</header>

<EmojiPicker
	bind:open={emojiPickerOpen}
	onPick={(code) => {
		persistCustomReaction(code);
		void chooseReaction(code);
	}}
/>
