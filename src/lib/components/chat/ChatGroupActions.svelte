<script lang="ts">
	import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
	import * as Dialog from '$lib/components/ui/dialog';
	import { Button } from '$lib/components/ui/button';
	import { Spinner } from '$lib/components/ui/spinner';
	import { deleteGroupAction, chatGroupInfoActionsStore } from '$lib/services/chatUiActions.svelte';
	import {
		markChatGroupMentionsRead,
		markChatGroupRead
	} from '$lib/services/chatGroupPresence.svelte';
	import { listChatGroupMembers, type StoredChatGroup } from '$lib/services/chatGroups.svelte';
	import { activeAccount } from '$lib/services/accountManager.svelte';
	import { normalizePubKey } from '$lib/utils';
	import {
		getChatGroupDisplayTitle,
		type ChatGroupProfileHints
	} from '$lib/components/chat/chatGroupDisplay';
	import { metadataRelays } from '$lib/services/relay-pool';
	import { useProfileHints } from '$lib/services/useProfileHints.svelte';
	import EllipsisVertical from '@lucide/svelte/icons/ellipsis-vertical';
	import CheckCheck from '@lucide/svelte/icons/check-check';
	import Pin from '@lucide/svelte/icons/pin';
	import PinOff from '@lucide/svelte/icons/pin-off';
	import Trash2 from '@lucide/svelte/icons/trash-2';
	import Check from '@lucide/svelte/icons/check';
	import FolderPlus from '@lucide/svelte/icons/folder-plus';
	import Bell from '@lucide/svelte/icons/bell';
	import BellOff from '@lucide/svelte/icons/bell-off';
	import { isChatGroupPinned, toggleChatGroupPin } from '$lib/services/chatGroupPins.svelte';
	import {
		listChatGroupFolders,
		toggleChatGroupFolderMembership
	} from '$lib/services/chatGroupFolders.svelte';
	import ChatFolderEditDialog from './ChatFolderEditDialog.svelte';
	import {
		CHAT_GROUP_MUTE_ALWAYS,
		CHAT_GROUP_MUTE_OPTIONS,
		getChatGroupMuteFolderName,
		isChatGroupMuted,
		muteChatGroup,
		unmuteChatGroup
	} from '$lib/services/chatGroupMutes.svelte';
	import { setGroupMuted } from '$lib/services/nativeBridge';
	import { toast } from 'svelte-sonner';
	import type { Snippet } from 'svelte';

	let {
		group,
		title,
		profileHints,
		headerActions,
		triggerClass = 'rounded-lg text-muted-foreground hover:text-foreground'
	}: {
		group: StoredChatGroup;
		title?: string;
		profileHints?: ChatGroupProfileHints;
		/** Route-level actions (info/invite/share) rendered above the local ones. */
		headerActions?: Snippet;
		triggerClass?: string;
	} = $props();

	let showDeleteDialog = $state(false);
	let showMuteDialog = $state(false);
	let showFolderDialog = $state(false);
	const submitting = $derived(chatGroupInfoActionsStore.deleteSubmitting);
	const pinned = $derived(isChatGroupPinned(group.id));
	const muted = $derived(isChatGroupMuted(group.id));
	const muteFolderName = $derived(getChatGroupMuteFolderName(group.id));
	const folders = $derived(listChatGroupFolders());

	async function chooseMute(option: (typeof CHAT_GROUP_MUTE_OPTIONS)[number]) {
		showMuteDialog = false;
		const cutoff = muteChatGroup(group.id, option.ms);
		toast.success(
			option.ms === CHAT_GROUP_MUTE_ALWAYS
				? 'Notifications muted'
				: `Notifications muted for ${option.label.toLowerCase()}`
		);
		await setGroupMuted(group.id, cutoff);
	}

	async function unmute() {
		const cutoff = unmuteChatGroup(group.id);
		toast.success('Notifications unmuted');
		await setGroupMuted(group.id, cutoff);
	}

	// Only resolve hints + recompute the title when the caller didn't pass one,
	// so the common case (rendered inside ChatGroupListItem) doesn't double up.
	const memberPubkeys = $derived.by(() =>
		listChatGroupMembers(group.id)
			.map((member) => normalizePubKey(member.stablePubkey))
			.filter((pubkey): pubkey is string => Boolean(pubkey))
	);
	const fallbackHints = useProfileHints(
		() => {
			if (title || profileHints) return [];
			const activePubkey = $activeAccount ? normalizePubKey($activeAccount.pubkey) : '';
			return [...new Set(memberPubkeys.filter((pubkey) => pubkey !== activePubkey))];
		},
		{ relays: metadataRelays }
	);
	const resolvedTitle = $derived(
		title ??
			getChatGroupDisplayTitle({
				group,
				activePubkey: $activeAccount?.pubkey,
				profileHints: profileHints ?? fallbackHints,
				memberPubkeys
			})
	);

	async function handleDelete() {
		showDeleteDialog = false;
		await deleteGroupAction(group.id);
	}
</script>

<div class="shrink-0">
	<DropdownMenu.Root>
		<DropdownMenu.Trigger>
			{#snippet child({ props })}
				<Button
					{...props}
					type="button"
					variant="ghost"
					size="icon-sm"
					class={triggerClass}
					aria-label="Group actions"
					title="Group actions"
				>
					<EllipsisVertical class="size-4" />
				</Button>
			{/snippet}
		</DropdownMenu.Trigger>
		<DropdownMenu.Content align="end" class="w-52">
			{@render headerActions?.()}
			<DropdownMenu.Item
				onclick={() => {
					markChatGroupRead(group.id);
					markChatGroupMentionsRead(group.id);
				}}
				class="gap-2"
			>
				<CheckCheck class="size-4" />
				<span>Mark as read</span>
			</DropdownMenu.Item>
			{#if muted && muteFolderName}
				<DropdownMenu.Item disabled class="gap-2">
					<Bell class="size-4" />
					<span class="truncate">Muted by {muteFolderName}</span>
				</DropdownMenu.Item>
			{:else if muted}
				<DropdownMenu.Item onclick={unmute} class="gap-2">
					<Bell class="size-4" />
					<span>Unmute notifications</span>
				</DropdownMenu.Item>
			{:else}
				<DropdownMenu.Item onclick={() => (showMuteDialog = true)} class="gap-2">
					<BellOff class="size-4" />
					<span>Mute notifications…</span>
				</DropdownMenu.Item>
			{/if}
			<DropdownMenu.Item onclick={() => toggleChatGroupPin(group.id)} class="gap-2">
				{#if pinned}
					<PinOff class="size-4" />
					<span>Unpin from top</span>
				{:else}
					<Pin class="size-4" />
					<span>Pin to top</span>
				{/if}
			</DropdownMenu.Item>
			{#each folders as folder (folder.id)}
				{@const member = folder.groupIds.includes(group.id)}
				<DropdownMenu.Item
					role="menuitemcheckbox"
					aria-checked={member}
					onclick={() => toggleChatGroupFolderMembership(folder.id, group.id)}
					class="gap-2"
				>
					<Check class={`size-4 ${member ? '' : 'invisible'}`} aria-hidden="true" />
					<span class="truncate"
						>{member ? `Remove from ${folder.name}` : `Add to ${folder.name}`}</span
					>
				</DropdownMenu.Item>
			{/each}
			<DropdownMenu.Item onclick={() => (showFolderDialog = true)} class="gap-2">
				<FolderPlus class="size-4" />
				<span>New folder…</span>
			</DropdownMenu.Item>
			<DropdownMenu.Item
				onclick={() => (showDeleteDialog = true)}
				class="gap-2 text-destructive data-[highlighted]:text-destructive"
			>
				<Trash2 class="size-4" />
				<span>Delete group</span>
			</DropdownMenu.Item>
		</DropdownMenu.Content>
	</DropdownMenu.Root>
</div>

{#if showFolderDialog}
	<ChatFolderEditDialog
		bind:open={showFolderDialog}
		preselectGroupId={group.id}
		selectOnCreate={false}
	/>
{/if}

<Dialog.Root bind:open={showDeleteDialog}>
	<Dialog.Content class="sm:max-w-[425px]">
		<Dialog.Header>
			<Dialog.Title>Delete group?</Dialog.Title>
			<Dialog.Description>
				“{resolvedTitle}” will be removed from this browser. Messages and membership on other
				devices or coordinators are not affected.
			</Dialog.Description>
		</Dialog.Header>
		<Dialog.Footer>
			<Button variant="outline" onclick={() => (showDeleteDialog = false)} disabled={submitting}>
				Cancel
			</Button>
			<Button variant="destructive" onclick={handleDelete} disabled={submitting}>
				{#if submitting}<Spinner class="mr-2 size-4" />{/if}
				{submitting ? 'Deleting…' : 'Delete group'}
			</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>

<Dialog.Root bind:open={showMuteDialog}>
	<Dialog.Content class="sm:max-w-[400px]">
		<Dialog.Header>
			<Dialog.Title>Mute notifications</Dialog.Title>
			<Dialog.Description>
				Messages will still arrive and stay unread. Only notifications from this group are paused.
			</Dialog.Description>
		</Dialog.Header>
		<div class="flex flex-col gap-2">
			{#each CHAT_GROUP_MUTE_OPTIONS as option (option.ms)}
				<Button
					type="button"
					variant="outline"
					class="justify-start"
					onclick={() => chooseMute(option)}
				>
					{option.label}
				</Button>
			{/each}
		</div>
		<Dialog.Footer>
			<Button variant="ghost" onclick={() => (showMuteDialog = false)}>Cancel</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
