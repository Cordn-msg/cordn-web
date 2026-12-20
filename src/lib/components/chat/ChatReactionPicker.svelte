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
	import Plus from '@lucide/svelte/icons/plus';
	import Smile from '@lucide/svelte/icons/smile';

	let {
		onReact,
		onOpenCustomEmoji = () => {}
	}: {
		onReact: (reaction: string) => void | Promise<void>;
		onOpenCustomEmoji?: () => void;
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

<div class="flex w-full flex-col gap-2">
	<div
		class="no-scrollbar grid max-h-[8.5rem] grid-cols-6 gap-1.5 overflow-y-auto"
		role="group"
		aria-label="Quick reactions"
	>
		{#each availableReactions as reaction (reaction)}
			{@const display = localReactionDisplay(reaction)}
			<DropdownMenuItem
				onSelect={() => void onReact(reaction)}
				class="flex aspect-square w-full items-center justify-center rounded-xl p-0 text-xl leading-none"
			>
				{#if display}
					<CustomEmoji {display} gateAutoLoad={false} sizeClass="size-5" />
				{:else}
					{reaction}
				{/if}
			</DropdownMenuItem>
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
</div>
