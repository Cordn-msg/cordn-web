<script lang="ts">
	import { getAltText } from '$lib/chat/kinds';
	import { cn } from '$lib/utils';
	import type { ChatMessage } from '$lib/components/chat/chat.types';
	import { MESSAGE_TEXT_WRAP_CLASS } from '$lib/chat/messageTextClasses';

	let { message }: { message: ChatMessage } = $props();

	// Only unknown kinds land here, and only shown ones (`isShownMessage`), so
	// the NIP-31 summary is present; `content` may not be text.
	const alt = $derived(getAltText(message.tags) ?? '');
</script>

<p class={cn('max-w-full min-w-0 italic opacity-80', MESSAGE_TEXT_WRAP_CLASS)}>{alt}</p>
