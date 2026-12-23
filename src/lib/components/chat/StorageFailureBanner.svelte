<script lang="ts">
	import HardDrive from '@lucide/svelte/icons/hard-drive';
	import { Button } from '$lib/components/ui/button';
	import { Spinner } from '$lib/components/ui/spinner';
	import { chatStorageStatusStore } from '$lib/services/chatStorageStatus.svelte';
	import { retryFailedChatGroupPersists } from '$lib/services/chatGroups.svelte';

	let retrying = $state(false);

	async function retry() {
		retrying = true;
		try {
			await retryFailedChatGroupPersists();
		} finally {
			retrying = false;
		}
	}
</script>

{#if chatStorageStatusStore.failedGroupIds.length > 0}
	<div
		class="flex flex-col gap-2 border-b border-destructive/40 bg-destructive/10 px-4 py-2.5 text-sm sm:flex-row sm:items-center"
		role="alert"
	>
		<HardDrive class="size-4 shrink-0 text-destructive" />
		<span class="min-w-0 flex-1">
			<span class="font-medium">Not saved on this device.</span>
			<span class="text-muted-foreground">
				Some chat history could not be written to storage — it may be lost on reload.
			</span>
		</span>
		<Button size="sm" variant="outline" onclick={retry} disabled={retrying}>
			{#if retrying}
				<Spinner class="mr-2 size-4" />
			{/if}
			Retry
		</Button>
	</div>
{/if}
