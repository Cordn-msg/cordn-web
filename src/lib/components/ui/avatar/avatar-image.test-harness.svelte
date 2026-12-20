<script lang="ts">
	import Avatar from './avatar.svelte';
	import AvatarFallback from './avatar-fallback.svelte';
	import AvatarImage from './avatar-image.svelte';

	let { src }: { src?: string } = $props();
</script>

<Avatar>
	<AvatarImage {src} />
	<AvatarFallback>fallback</AvatarFallback>
</Avatar>
