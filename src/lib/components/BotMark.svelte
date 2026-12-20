<script lang="ts">
	import Bot from '@lucide/svelte/icons/bot';
	import type { ProfileContent } from 'applesauce-core/helpers';
	import { isBotProfile } from '$lib/utils/profileName';

	/**
	 * Marks a name whose profile published the NIP-24 `bot` flag. Renders
	 * nothing for a person, so call sites stay a single line.
	 */
	let { profile, class: className = 'size-3.5' }: { profile?: ProfileContent; class?: string } =
		$props();
</script>

{#if isBotProfile(profile)}
	<Bot class={`shrink-0 text-muted-foreground ${className}`} role="img" aria-label="Bot account" />
{/if}
