<script lang="ts">
	/**
	 * Renders parsed markdown blocks inside a chat bubble with chat-tailored
	 * styling (headings collapse to bold lines, quotes/list spacing tuned for
	 * bubbles). Consumes pre-parsed blocks from the render cache — no parsing
	 * happens here.
	 */
	import ChatMarkdownInline from './ChatMarkdownInline.svelte';
	import { cn, copyToClipboard } from '$lib/utils';
	import { MESSAGE_TEXT_WRAP_CLASS } from '$lib/chat/messageTextClasses';
	import type { MarkdownBlock } from '$lib/markdown/parseMarkdown';

	let wrappedCodeBlocks = $state<Record<number, boolean>>({});

	let {
		blocks,
		messageId,
		isOwn = false,
		tags,
		mediaKeyBase64
	}: {
		blocks: MarkdownBlock[];
		messageId: string;
		isOwn?: boolean;
		tags?: string[][];
		mediaKeyBase64?: string;
	} = $props();

	// Static strings only: Tailwind generates classes it can see in source.
	const alignClass = (align: 'left' | 'center' | 'right' | undefined) =>
		align === 'center' ? 'text-center' : align === 'right' ? 'text-right' : '';
</script>

<div class="max-w-full min-w-0 space-y-1.5">
	{#each blocks as block, index (index)}
		{#if block.type === 'paragraph'}
			<p class={MESSAGE_TEXT_WRAP_CLASS}>
				<ChatMarkdownInline nodes={block.inline} {messageId} {isOwn} {tags} {mediaKeyBase64} />
			</p>
		{:else if block.type === 'heading'}
			<p class={cn('font-semibold', MESSAGE_TEXT_WRAP_CLASS)}>
				<ChatMarkdownInline nodes={block.inline} {messageId} {isOwn} {tags} {mediaKeyBase64} />
			</p>
		{:else if block.type === 'list'}
			{#if block.ordered}
				<ol class={cn('list-decimal space-y-0.5 pl-5', MESSAGE_TEXT_WRAP_CLASS)}>
					{#each block.items as item, itemIndex (itemIndex)}
						<li class="list-outside">
							<ChatMarkdownInline nodes={item} {messageId} {isOwn} {tags} {mediaKeyBase64} />
						</li>
					{/each}
				</ol>
			{:else}
				<ul class={cn('list-disc space-y-0.5 pl-5', MESSAGE_TEXT_WRAP_CLASS)}>
					{#each block.items as item, itemIndex (itemIndex)}
						<li class="list-outside">
							<ChatMarkdownInline nodes={item} {messageId} {isOwn} {tags} {mediaKeyBase64} />
						</li>
					{/each}
				</ul>
			{/if}
		{:else if block.type === 'code'}
			{@const wrapped = wrappedCodeBlocks[index] !== false}
			<div
				class={cn(
					'max-w-full min-w-0 overflow-hidden rounded-lg',
					isOwn ? 'bg-primary-foreground/10' : 'bg-muted'
				)}
			>
				<div
					class={cn(
						'flex items-center justify-end gap-1 border-b px-1.5 py-1',
						isOwn ? 'border-primary-foreground/15' : 'border-border/60'
					)}
				>
					<button
						type="button"
						class={cn(
							'rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors',
							isOwn
								? 'text-primary-foreground/80 hover:bg-primary-foreground/10 hover:text-primary-foreground'
								: 'text-muted-foreground hover:bg-background/70 hover:text-foreground'
						)}
						onclick={() => void copyToClipboard(block.text)}
					>
						Copy
					</button>
					<button
						type="button"
						class={cn(
							'rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors',
							isOwn
								? 'text-primary-foreground/80 hover:bg-primary-foreground/10 hover:text-primary-foreground'
								: 'text-muted-foreground hover:bg-background/70 hover:text-foreground'
						)}
						onclick={() => (wrappedCodeBlocks = { ...wrappedCodeBlocks, [index]: !wrapped })}
					>
						{wrapped ? 'No wrap' : 'Wrap'}
					</button>
				</div>
				<pre class="max-w-full overflow-x-auto p-2 text-xs leading-relaxed"><code
						class={cn('block', wrapped ? 'break-words whitespace-pre-wrap' : 'whitespace-pre')}
						>{block.text}</code
					></pre>
			</div>
		{:else if block.type === 'table'}
			<!-- overflow-x-auto: wide tables scroll inside the bubble instead of
			     blowing out the row/virtualizer width. -->
			<div class="max-w-full min-w-0 overflow-x-auto">
				<table class="w-full max-w-full border-collapse text-left">
					<thead>
						<tr>
							{#each block.header as cell, cellIndex (cellIndex)}
								<th
									class={cn(
										'border-b px-2 py-1 font-semibold whitespace-nowrap',
										isOwn ? 'border-primary-foreground/30' : 'border-border',
										alignClass(block.aligns[cellIndex])
									)}
								>
									<ChatMarkdownInline nodes={cell} {messageId} {isOwn} {tags} {mediaKeyBase64} />
								</th>
							{/each}
						</tr>
					</thead>
					<tbody>
						{#each block.rows as row, rowIndex (rowIndex)}
							<tr
								class={cn(
									isOwn ? 'border-b border-primary-foreground/15' : 'border-b border-border/60'
								)}
							>
								{#each row as cell, cellIndex (cellIndex)}
									<td class={cn('px-2 py-1 align-top', alignClass(block.aligns[cellIndex]))}>
										<ChatMarkdownInline nodes={cell} {messageId} {isOwn} {tags} {mediaKeyBase64} />
									</td>
								{/each}
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{:else}
			<blockquote
				class={cn(
					'max-w-full border-l-2 pl-2',
					isOwn ? 'border-primary-foreground/40' : 'border-border'
				)}
			>
				<ChatMarkdownInline nodes={block.inline} {messageId} {isOwn} {tags} {mediaKeyBase64} />
			</blockquote>
		{/if}
	{/each}
</div>
