<script lang="ts">
	import {
		DropdownMenuContent,
		DropdownMenuRoot,
		DropdownMenuTrigger
	} from '$lib/components/ui/dropdown-menu';
	import ChatReactionPicker from './ChatReactionPicker.svelte';

	let {
		collapsible = false,
		onReact = () => {}
	}: {
		collapsible?: boolean;
		onReact?: (reaction: string) => void | Promise<void>;
	} = $props();

	let open = $state(false);

	export function getOpen() {
		return open;
	}
</script>

<DropdownMenuRoot bind:open>
	<DropdownMenuTrigger>Open</DropdownMenuTrigger>
	<DropdownMenuContent class="w-72 max-w-[calc(100vw-1rem)] p-2">
		<ChatReactionPicker {collapsible} {onReact} />
	</DropdownMenuContent>
</DropdownMenuRoot>
