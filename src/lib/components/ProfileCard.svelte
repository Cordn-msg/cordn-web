<script lang="ts">
	import { ensureProfileLoaded } from '$lib/queries/chatProfileQueries';
	import { useProfile } from '$lib/services/useProfile.svelte';
	import Button, { type ButtonVariant } from './ui/button/button.svelte';
	import * as Dialog from '$lib/components/ui/dialog/index.js';
	import LogOut from '@lucide/svelte/icons/log-out';
	import { logout } from '$lib/services/accountManager.svelte';
	import { cleanupActiveAccountChatData } from '$lib/services/chatSession.svelte';
	import { nip19 } from 'nostr-tools';
	import { copyToClipboard } from '$lib/utils';
	import { profileDisplayName } from '$lib/utils/profileName';
	import { getChatPetname } from '$lib/services/chatPetnames.svelte';
	import PetnameMark from './PetnameMark.svelte';
	import BotMark from './BotMark.svelte';
	import { resolve } from '$app/paths';
	import { getLoadAvatars } from '$lib/services/chatMediaStorage.svelte';
	import Avatar from './Avatar.svelte';

	let {
		pubkey,
		mode = 'compact',
		showLogout = false,
		showName = true,
		showInlineAvatar = false,
		logoutButtonVariant = 'ghost',
		profileLink = true,
		avatarSize = 'h-8 w-8'
	}: {
		pubkey: string;
		mode?: 'compact' | 'extended' | 'inline' | 'avatar';
		showLogout?: boolean;
		showName?: boolean;
		showInlineAvatar?: boolean;
		logoutButtonVariant?: ButtonVariant;
		profileLink?: boolean;
		/** Avatar class for `mode="avatar"` — the picture alone, for tiles and placeholders. */
		avatarSize?: string;
	} = $props();

	let showLogoutDialog = $state(false);
	let logoutCleaning = $state(false);

	const isExtended = $derived(mode === 'extended');
	const isInline = $derived(mode === 'inline');
	const isAvatar = $derived(mode === 'avatar');
	const canShowLogout = $derived(mode === 'compact' && showLogout);

	const profileState = useProfile(() => pubkey);
	const profile = $derived(profileState.current);
	const npub = $derived(nip19.npubEncode(pubkey));
	const displayName = $derived(profileDisplayName(profile, pubkey) ?? pubkey);
	// A petname is the label the account holder chose, so it leads; the profile's
	// own name stays visible underneath so the card still says who this really is.
	const petname = $derived(getChatPetname(pubkey));
	const selfDeclaredName = $derived.by(() => {
		const name = profile?.name || profile?.display_name;
		return name && name !== petname ? name : undefined;
	});
	const showImages = $derived(getLoadAvatars());

	async function copyPubkey() {
		await copyToClipboard(npub);
	}

	const profileHref = $derived.by(() => resolve('/p/[identifier]', { identifier: npub }));

	async function cleanAndLogout() {
		logoutCleaning = true;
		try {
			await cleanupActiveAccountChatData();
			showLogoutDialog = false;
		} finally {
			logoutCleaning = false;
		}
	}
	$effect(() => {
		if (profile) return;
		ensureProfileLoaded(pubkey);
	});
</script>

{#snippet pfp(pubkey: string, pfp?: string, sizeClass = 'h-8 w-8')}
	{#if profileLink}
		<a href={profileHref} class="shrink-0" aria-label={`Open profile for ${displayName}`}>
			<Avatar {pubkey} picture={pfp} size={sizeClass} alt="pfp" />
		</a>
	{:else}
		<span class="shrink-0" aria-hidden="true">
			<Avatar {pubkey} picture={pfp} size={sizeClass} alt="pfp" />
		</span>
	{/if}
{/snippet}
{#if isExtended}
	<div class="w-full overflow-hidden rounded-lg border border-border bg-card">
		{#if profile?.banner && showImages}
			<img src={profile.banner} alt="" class="h-32 w-full object-cover" />
		{/if}

		<div class="p-4">
			<div class="flex items-start gap-3">
				{@render pfp(pubkey, profile?.picture, 'h-16 w-16')}
				<div class="min-w-0 flex-1 pt-1">
					<button
						type="button"
						class="flex w-full cursor-pointer items-center gap-1.5 text-left"
						onclick={copyPubkey}
					>
						{#if profileLink}
							<a
								href={profileHref}
								class="block min-w-0 truncate text-lg font-semibold hover:underline"
								onclick={(event) => event.stopPropagation()}
							>
								{displayName}
							</a>
						{:else}
							<span class="block min-w-0 truncate text-lg font-semibold">{displayName}</span>
						{/if}
						<PetnameMark {pubkey} />
						<BotMark {profile} />
					</button>
					{#if petname && selfDeclaredName}
						<p class="text-xs text-muted-foreground">also known as {selfDeclaredName}</p>
					{/if}
					{#if profile?.nip05}
						<p class="text-xs text-muted-foreground">{profile.nip05}</p>
					{/if}
				</div>

				{#if showLogout}
					<Button
						variant={logoutButtonVariant}
						size="icon"
						onclick={() => (showLogoutDialog = true)}
						aria-label="Logout"
					>
						<LogOut class="h-4 w-4" />
					</Button>
				{/if}
			</div>

			<p class="mt-4 text-sm wrap-anywhere whitespace-pre-wrap text-muted-foreground">
				{profile?.about || 'No profile description available.'}
			</p>
		</div>
	</div>
{:else if isInline}
	<!-- min-w-0 through the chain + truncate: without it a squeezed chip (narrow
	     bubble, embed header row) wraps the name one character per line. -->
	<span
		class="inline-flex max-w-full min-w-0 items-center gap-1.5 align-baseline text-sm font-medium text-current"
	>
		{#if showInlineAvatar}
			{@render pfp(pubkey, profile?.picture, 'h-6 w-6 shrink-0')}
		{/if}
		{#if profileLink}
			<a href={profileHref} class="min-w-0 truncate text-left hover:underline">{displayName}</a>
		{:else}
			<span class="min-w-0 truncate text-left">{displayName}</span>
		{/if}
		<PetnameMark {pubkey} class="size-3" />
		<BotMark {profile} class="size-3" />
	</span>
{:else if isAvatar}
	{@render pfp(pubkey, profile?.picture, avatarSize)}
{:else}
	<div class="flex items-center gap-2">
		{@render pfp(pubkey, profile?.picture)}
		{#if showName}
			<div class="min-w-0 flex-1">
				<div class="flex min-w-0 flex-wrap items-center gap-2">
					{#if profileLink}
						<a href={profileHref} class="block truncate text-lg font-semibold hover:underline">
							{displayName}
						</a>
					{:else}
						<span class="block truncate text-lg font-semibold">{displayName}</span>
					{/if}
					<PetnameMark {pubkey} />
					<BotMark {profile} />
				</div>
				{#if profile?.nip05}
					<p class="text-xs text-muted-foreground">{profile.nip05}</p>
				{/if}
			</div>
		{/if}

		{#if canShowLogout}
			<Button
				variant={logoutButtonVariant}
				size="icon"
				class={showName ? '' : 'shrink-0'}
				onclick={() => (showLogoutDialog = true)}
				aria-label="Logout"
			>
				<LogOut class="h-4 w-4" />
			</Button>
		{/if}
	</div>
{/if}

<Dialog.Root bind:open={showLogoutDialog}>
	<Dialog.Content class="sm:max-w-[425px]">
		<Dialog.Header>
			<Dialog.Title>Log out?</Dialog.Title>
			<Dialog.Description>
				Log out keeps this account and its local chat data on this device. Use the cleanup option to
				remove local chat data for this account before logging out.
			</Dialog.Description>
		</Dialog.Header>
		<Dialog.Footer>
			<Button variant="outline" onclick={() => (showLogoutDialog = false)}>Cancel</Button>
			<Button variant="outline" onclick={cleanAndLogout} disabled={logoutCleaning}>
				Log out and clean data
			</Button>
			<Button
				variant="destructive"
				onclick={() => {
					showLogoutDialog = false;
					logout();
				}}
				disabled={logoutCleaning}
			>
				Log out
			</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
