<script lang="ts">
	import * as Dialog from '$lib/components/ui/dialog';
	import { Button } from '$lib/components/ui/button';
	import { Input } from '$lib/components/ui/input';
	import ChatGroupAvatar from './ChatGroupAvatar.svelte';
	import PetnameMark from '$lib/components/PetnameMark.svelte';
	import BotMark from '$lib/components/BotMark.svelte';
	import { getChatGroupDisplayTitle, getChatGroupTitlePersonPubkey } from './chatGroupDisplay';
	import { listChatGroups, listChatGroupMembers } from '$lib/services/chatGroups.svelte';
	import {
		CHAT_FOLDER_NAME_MAX,
		createChatGroupFolder,
		deleteChatGroupFolder,
		listChatGroupFolders,
		updateChatGroupFolder
	} from '$lib/services/chatGroupFolders.svelte';
	import { useProfileHints } from '$lib/services/useProfileHints.svelte';
	import { metadataRelays } from '$lib/services/relay-pool';
	import { activeAccount } from '$lib/services/accountManager.svelte';
	import { normalizePubKey } from '$lib/utils';
	import {
		CHAT_GROUP_MUTE_ALWAYS,
		CHAT_GROUP_MUTE_OPTIONS,
		getChatGroupFolderMuteLabel,
		isChatGroupFolderMuted,
		muteChatGroupFolder,
		unmuteChatGroupFolder
	} from '$lib/services/chatGroupMutes.svelte';
	import Search from '@lucide/svelte/icons/search';
	import Trash2 from '@lucide/svelte/icons/trash-2';

	/**
	 * Telegram-style folder editor: a name plus a checkbox list of chats.
	 * `folderId` empty = create; `preselectGroupId` pre-checks one chat when
	 * creating from a chat's action menu; `selectOnCreate` switches the list
	 * filter to the fresh folder only when opened from the tab strip's “+”.
	 */
	let {
		open = $bindable(false),
		folderId = '',
		preselectGroupId = '',
		selectOnCreate = true
	}: {
		open?: boolean;
		folderId?: string;
		preselectGroupId?: string;
		selectOnCreate?: boolean;
	} = $props();

	let name = $state('');
	let memberIds = $state<string[]>([]);
	let error = $state('');
	let confirmingDelete = $state(false);
	let query = $state('');
	let muteChoice = $state('none');
	let initialMuteChoice = $state('none');

	// Snapshot the folder once per open (not per keystroke) — otherwise a
	// concurrent folder write would clobber the in-editor edits.
	let wasOpen = false;
	$effect(() => {
		if (open && !wasOpen) {
			const folder = folderId
				? listChatGroupFolders().find((entry) => entry.id === folderId)
				: undefined;
			name = folder?.name ?? '';
			memberIds = folder ? [...folder.groupIds] : preselectGroupId ? [preselectGroupId] : [];
			error = '';
			confirmingDelete = false;
			query = '';
			muteChoice = folderId && isChatGroupFolderMuted(folderId) ? 'current' : 'none';
			initialMuteChoice = muteChoice;
		}
		wasOpen = open;
	});

	const groups = $derived(listChatGroups());

	// DM rows display the other member's name: resolve profiles for every
	// group's non-self members once for the whole list (modal-scoped, like
	// ChatGroupActions does per group).
	const profileHints = useProfileHints(
		() => {
			const activePubkey = $activeAccount ? normalizePubKey($activeAccount.pubkey) : '';
			return [
				...new Set(
					groups.flatMap((group) =>
						listChatGroupMembers(group.id)
							.map((member) => normalizePubKey(member.stablePubkey))
							.filter((pubkey): pubkey is string => Boolean(pubkey) && pubkey !== activePubkey)
					)
				)
			];
		},
		{ relays: metadataRelays }
	);

	// One pass per group: the row label plus the pubkey that owns it (a 1:1
	// title is the peer's name, so it carries the same PetnameMark as the list).
	const rows = $derived.by(() =>
		groups.map((group) => {
			const memberPubkeys = listChatGroupMembers(group.id).map((member) =>
				normalizePubKey(member.stablePubkey)
			);
			return {
				group,
				title: getChatGroupDisplayTitle({
					group,
					activePubkey: $activeAccount?.pubkey,
					profileHints,
					memberPubkeys
				}),
				titlePersonPubkey: getChatGroupTitlePersonPubkey({
					group,
					activePubkey: $activeAccount?.pubkey,
					memberPubkeys
				})
			};
		})
	);

	// Filtering only narrows what is rendered: `memberIds` stays the source of
	// truth, so a chat hidden by the query keeps its selection on save.
	const filteredRows = $derived.by(() => {
		const needle = query.trim().toLowerCase();
		return needle ? rows.filter((row) => row.title.toLowerCase().includes(needle)) : rows;
	});

	function toggleMember(groupId: string) {
		memberIds = memberIds.includes(groupId)
			? memberIds.filter((id) => id !== groupId)
			: [...memberIds, groupId];
	}

	function save() {
		const result = folderId
			? updateChatGroupFolder(folderId, name, memberIds)
			: createChatGroupFolder(name, memberIds, selectOnCreate);
		if (result.error) {
			error = result.error;
			return;
		}
		if (folderId && muteChoice !== initialMuteChoice) {
			if (muteChoice === 'none') {
				unmuteChatGroupFolder(folderId);
			} else {
				const option = CHAT_GROUP_MUTE_OPTIONS.find((entry) => String(entry.ms) === muteChoice);
				if (option) muteChatGroupFolder(folderId, option.ms);
			}
		}
		open = false;
	}

	function remove() {
		deleteChatGroupFolder(folderId);
		open = false;
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content
		class="flex max-h-[90dvh] w-[calc(100vw-1.5rem)] max-w-[26rem] flex-col gap-4 p-4 sm:gap-6 sm:p-6"
	>
		<Dialog.Header class="shrink-0">
			<Dialog.Title>{folderId ? 'Edit folder' : 'New folder'}</Dialog.Title>
			<Dialog.Description>
				Folders are lists of chats. With multi-device on they travel to your linked devices; chats
				are never moved or deleted — they stay in All too.
			</Dialog.Description>
		</Dialog.Header>
		<div class="shrink-0 space-y-1.5">
			<label class="text-sm font-medium" for="chat-folder-name">Name</label>
			<Input
				id="chat-folder-name"
				bind:value={name}
				maxlength={CHAT_FOLDER_NAME_MAX}
				placeholder="Work"
			/>
			{#if error}
				<p class="text-xs text-destructive" role="alert">{error}</p>
			{/if}
		</div>
		{#if folderId}
			<div class="shrink-0 space-y-1.5">
				<label class="text-sm font-medium" for="chat-folder-mute">Mute notifications</label>
				<select
					id="chat-folder-mute"
					class="h-10 w-full rounded-md border border-input bg-background px-3 text-sm ring-offset-background focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
					bind:value={muteChoice}
				>
					{#if initialMuteChoice === 'current'}
						<option value="current">{getChatGroupFolderMuteLabel(folderId) || 'Muted'}</option>
					{/if}
					<option value="none">Not muted</option>
					{#each CHAT_GROUP_MUTE_OPTIONS as option (option.ms)}
						<option value={String(option.ms)}>
							{option.ms === CHAT_GROUP_MUTE_ALWAYS ? 'Until I unmute' : `For ${option.label}`}
						</option>
					{/each}
				</select>
			</div>
		{/if}
		<div class="flex min-h-0 flex-1 flex-col gap-1.5">
			<div class="flex shrink-0 items-center justify-between gap-2">
				<p class="text-sm font-medium">Chats</p>
				{#if memberIds.length > 0}
					<span class="text-xs text-muted-foreground">{memberIds.length} selected</span>
				{/if}
			</div>
			<div class="relative shrink-0">
				<Search
					class="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
				/>
				<Input
					bind:value={query}
					class="pl-9"
					placeholder="Search chats"
					aria-label="Search chats"
				/>
			</div>
			<div class="min-h-0 flex-1 space-y-1 overflow-y-auto">
				{#each filteredRows as { group, title, titlePersonPubkey } (group.id)}
					{@const member = memberIds.includes(group.id)}
					<label
						class={`flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2 text-sm transition-colors ${member ? 'border-primary/60 bg-primary/5' : 'border-border hover:bg-muted/40'}`}
					>
						<input
							type="checkbox"
							class="h-4 w-4 shrink-0 rounded border-border"
							checked={member}
							onchange={() => toggleMember(group.id)}
						/>
						<ChatGroupAvatar {group} class="h-8 w-8" fallbackClass="text-xs font-medium" />
						<span class="flex min-w-0 items-center gap-1">
							<span class="truncate">{title}</span>
							<PetnameMark pubkey={titlePersonPubkey} class="size-3.5 shrink-0" />
							<BotMark
								profile={titlePersonPubkey ? profileHints[titlePersonPubkey] : undefined}
								class="size-3.5 shrink-0"
							/>
						</span>
					</label>
				{:else}
					<p class="px-1 py-2 text-xs text-muted-foreground">No chats match.</p>
				{/each}
			</div>
		</div>
		<Dialog.Footer class="shrink-0 flex-row flex-wrap justify-end">
			{#if folderId}
				{#if confirmingDelete}
					<Button variant="destructive" size="sm" class="mr-auto" onclick={remove}>
						<Trash2 class="mr-1 size-4" />
						Delete folder?
					</Button>
				{:else}
					<Button
						variant="ghost"
						size="sm"
						class="mr-auto text-destructive hover:text-destructive"
						onclick={() => (confirmingDelete = true)}
					>
						<Trash2 class="mr-1 size-4" />
						Delete
					</Button>
				{/if}
			{/if}
			<Button variant="outline" onclick={() => (open = false)}>Cancel</Button>
			<Button onclick={save} disabled={!name.trim()}>
				{folderId ? 'Save' : 'Create'}
			</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
