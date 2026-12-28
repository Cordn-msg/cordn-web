<script lang="ts">
	import { Button } from '$lib/components/ui/button';
	import { DropdownMenuItem } from '$lib/components/ui/dropdown-menu';
	import { Input } from '$lib/components/ui/input';
	import CustomEmoji from './CustomEmoji.svelte';
	import { nameOfWholeShortcode } from '$lib/chat/emoji';
	import { packEmojiByName } from '$lib/services/chatEmojiPacks.svelte';
	import {
		QUICK_REACTIONS,
		getSavedChatReactions,
		normalizeCustomReaction,
		persistCustomReaction
	} from './reactionPicker.svelte';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import Plus from '@lucide/svelte/icons/plus';
	import Smile from '@lucide/svelte/icons/smile';

	let {
		onReact,
		onOpenCustomEmoji = () => {},
		collapsible = false,
		expanded = $bindable(false)
	}: {
		onReact: (reaction: string) => void | Promise<void>;
		onOpenCustomEmoji?: () => void;
		collapsible?: boolean;
		expanded?: boolean;
	} = $props();

	let customReaction = $state('');
	const localPackEmoji = $derived(packEmojiByName());
	const availableReactions = $derived.by(() => {
		const saved = getSavedChatReactions();
		return [
			...QUICK_REACTIONS,
			...saved.filter(
				(reaction) => !QUICK_REACTIONS.includes(reaction as (typeof QUICK_REACTIONS)[number])
			)
		];
	});

	function localReactionDisplay(value: string) {
		const name = nameOfWholeShortcode(value);
		return name ? localPackEmoji.get(name) : undefined;
	}

	async function submitCustomReaction() {
		const reaction = normalizeCustomReaction(customReaction);
		if (!reaction) return;
		persistCustomReaction(reaction);
		customReaction = '';
		await onReact(reaction);
	}
</script>

{#snippet reactionItem(reaction: string, itemClass: string)}
	{@const display = localReactionDisplay(reaction)}
	<DropdownMenuItem onSelect={() => void onReact(reaction)} class={itemClass}>
		{#if display}
			<CustomEmoji {display} gateAutoLoad={false} sizeClass="size-5" />
		{:else}
			{reaction}
		{/if}
	</DropdownMenuItem>
{/snippet}

<div class="flex w-full flex-col gap-2">
	{#if collapsible && !expanded}
		<div class="flex items-center gap-1">
			<div
				class="no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
				role="group"
				aria-label="Quick reactions"
			>
				{#each availableReactions as reaction (reaction)}
					{@render reactionItem(
						reaction,
						'flex size-9 shrink-0 items-center justify-center rounded-xl p-0 text-xl leading-none'
					)}
				{/each}
			</div>
			<Button
				type="button"
				variant="ghost"
				size="icon"
				class="size-8 shrink-0 rounded-xl text-muted-foreground hover:text-foreground"
				onclick={() => (expanded = true)}
				aria-label="More reactions"
				title="More reactions"
			>
				<ChevronDown class="size-4" />
			</Button>
		</div>
	{:else}
		<div
			class="no-scrollbar grid max-h-[8.5rem] grid-cols-6 gap-1.5 overflow-y-auto"
			role="group"
			aria-label="Quick reactions"
		>
			{#each availableReactions as reaction (reaction)}
				{@render reactionItem(
					reaction,
					'flex aspect-square w-full items-center justify-center rounded-xl p-0 text-xl leading-none'
				)}
			{/each}
		</div>
		<div class="flex flex-col gap-1 border-t border-border/70 pt-2">
			{#if localPackEmoji.size > 0}
				<DropdownMenuItem onSelect={onOpenCustomEmoji} class="gap-2.5 px-2 py-2">
					<Smile class="size-4 text-muted-foreground" />
					<span class="flex-1">Custom emoji</span>
				</DropdownMenuItem>
			{/if}
			<form
				class="flex items-center gap-1.5"
				onsubmit={(event) => {
					event.preventDefault();
					void submitCustomReaction();
				}}
			>
				<Input
					bind:value={customReaction}
					class="h-10 min-w-0 flex-1 rounded-xl border border-border/70 bg-background px-3 text-left text-sm placeholder:text-muted-foreground"
					placeholder="Add reaction…"
					maxlength={40}
					aria-label="Custom reaction"
					oninput={() => {
						customReaction = normalizeCustomReaction(customReaction);
					}}
				/>
				<Button
					type="submit"
					variant="secondary"
					size="icon"
					class="size-10 shrink-0 rounded-xl"
					aria-label="Add custom reaction"
					title="Add custom reaction"
				>
					<Plus class="size-4" />
				</Button>
			</form>
		</div>
	{/if}
</div>
