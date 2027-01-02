<script lang="ts">
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import ChatMobileSidebarButton from '$lib/components/chat/ChatMobileSidebarButton.svelte';
	import GroupAvatarFallback from '$lib/components/chat/GroupAvatarFallback.svelte';
	import ChatPubkeyMultiSelect from '$lib/components/chat/ChatPubkeyMultiSelect.svelte';
	import { Avatar, AvatarFallback, AvatarImage } from '$lib/components/ui/avatar';
	import ProfileCard from '$lib/components/ProfileCard.svelte';
	import { Button } from '$lib/components/ui/button';
	import { Spinner } from '$lib/components/ui/spinner';
	import * as Card from '$lib/components/ui/card';
	import * as Collapsible from '$lib/components/ui/collapsible';
	import * as Dialog from '$lib/components/ui/dialog';
	import * as InputGroup from '$lib/components/ui/input-group';
	import * as ScrollArea from '$lib/components/ui/scroll-area';
	import { Switch } from '$lib/components/ui/switch';
	import { Textarea } from '$lib/components/ui/textarea';
	import { Label } from '$lib/components/ui/label';
	import { activeAccount } from '$lib/services/accountManager.svelte';
	import { isGroupAdmin } from '$lib/services/chatAdminPolicy';
	import { getNewestHealthySnapshot } from '$lib/services/chatGroupSnapshots';
	import {
		clearChatGroupSyncIssues,
		decodeStoredGroupState,
		getChatGroup,
		getChatGroupUnopened,
		healChatGroupUnopened,
		isChatGroupPoisoned,
		isChatGroupRemoved,
		listChatGroupMembers,
		listChatGroupSyncIssues,
		listChatGroups
	} from '$lib/services/chatGroups.svelte';
	import {
		chatGroupInfoActionsStore,
		checkChatGroupMessagesAction,
		deleteGroupAction,
		recoverPoisonedGroupAction,
		repairChatGroupAction,
		refreshJoinRequestsAction,
		requestGroupRepairAction,
		removeGroupMemberAction,
		updateGroupMetadataAction
	} from '$lib/services/chatUiActions.svelte';
	import { getChatGroupDisplayTitle } from '$lib/components/chat/chatGroupDisplay';
	import { getCoordinatorLabel } from '$lib/services/chatCoordinators.svelte';
	import { hasJoinRequestBeenSent } from '$lib/services/chatJoinRequests.svelte';
	import { isMultiDeviceActive } from '$lib/services/multiDevice.svelte';
	import {
		getAutoApproveCap,
		isAutoApproveEnabled,
		setAutoApproveCap,
		setAutoApproveEnabled
	} from '$lib/services/chatAutoApprove.svelte';
	import { AUTO_APPROVE_CAP_CHOICES } from '$lib/services/chatAutoApprovePolicy';
	import {
		MAX_GREETING_LENGTH,
		getGreetCustomText,
		isGreetEnabled,
		resolveGreetingText,
		setGreetEnabled,
		setGreetText
	} from '$lib/services/chatGreet.svelte';
	import { normalizePubKey } from '$lib/utils';
	import { copyText, saveBlob } from '$lib/services/nativeShims';
	import { toast } from 'svelte-sonner';
	import {
		collectGroupSyncDiagnostics,
		formatGroupSyncDiagnosticsText
	} from '$lib/services/groupDiagnostics';
	import Copy from '@lucide/svelte/icons/copy';
	import Download from '@lucide/svelte/icons/download';
	import ArrowLeft from '@lucide/svelte/icons/arrow-left';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import Pencil from '@lucide/svelte/icons/pencil';
	import Save from '@lucide/svelte/icons/save';
	import Eye from '@lucide/svelte/icons/eye';
	import EyeOff from '@lucide/svelte/icons/eye-off';
	import Crown from '@lucide/svelte/icons/crown';
	import Shield from '@lucide/svelte/icons/shield';
	import ShieldAlert from '@lucide/svelte/icons/shield-alert';
	import Trash2 from '@lucide/svelte/icons/trash-2';
	import UserRoundX from '@lucide/svelte/icons/user-round-x';
	import { resolveGroupLocator } from '$lib/utils/groupShareLink';
	import { groupRouteId } from '$lib/services/chatGroupLinks.svelte';
	import { getUnconfirmedAccountPubkeys } from '$lib/services/chatAccountIdentityProof';

	let { params } = $props();

	const gid = $derived(resolveGroupLocator(params.id, page.url.searchParams).gid);
	const group = $derived.by(() => (gid ? getChatGroup(gid) : undefined) ?? listChatGroups()[0]);
	const members = $derived.by(() => (group ? listChatGroupMembers(group.id) : []));
	const unconfirmedPubkeys = $derived.by(() => {
		if (!group) return new Set<string>();
		try {
			return getUnconfirmedAccountPubkeys(decodeStoredGroupState(group));
		} catch {
			return new Set<string>();
		}
	});
	const canManageMembers = $derived.by(() => {
		if (!$activeAccount || !group) return false;
		return isGroupAdmin({ metadata: group.metadata, stablePubkey: $activeAccount.pubkey });
	});
	const isRemoved = $derived.by(() => isChatGroupRemoved(group));
	const isPoisoned = $derived.by(() => isChatGroupPoisoned(group));
	const unopened = $derived.by(() => (group ? getChatGroupUnopened(group.id) : undefined));
	const unopenedCursor = $derived(unopened?.cursor);
	const unopenedVerdict = $derived(unopened?.verdict);
	// Only this group's own check: the route is reused when the id changes.
	const catchUpResult = $derived(
		chatGroupInfoActionsStore.catchUpGroupId === group?.id
			? chatGroupInfoActionsStore.catchUpResult
			: null
	);
	const repairResult = $derived(
		chatGroupInfoActionsStore.repairGroupId === group?.id
			? chatGroupInfoActionsStore.repairResult
			: null
	);
	const hasHealthySnapshot = $derived.by(() => {
		if (!group) return false;
		return getNewestHealthySnapshot(group.snapshots ?? []) !== undefined;
	});
	const repairRequested = $derived.by(() => (group ? hasJoinRequestBeenSent(group.id) : false));
	const multiDeviceSyncOn = $derived(
		$activeAccount ? isMultiDeviceActive($activeAccount.pubkey) : false
	);
	// Only this group's own attempt: the route is reused when the id changes.
	const recoveryResult = $derived(
		chatGroupInfoActionsStore.recoveryGroupId === group?.id
			? chatGroupInfoActionsStore.recoveryResult
			: null
	);
	const adminPubkeys = $derived.by(() =>
		(group?.metadata?.adminPubkeys ?? []).map((pubkey) => normalizePubKey(pubkey))
	);
	const memberAdminOptions = $derived.by(() =>
		members.map((member) => ({
			pubkey: normalizePubKey(member.stablePubkey),
			description: `Leaf index ${member.leafIndex}`
		}))
	);
	const displayTitle = $derived.by(() => {
		if (!group) return '';
		return getChatGroupDisplayTitle({
			group,
			activePubkey: $activeAccount?.pubkey,
			memberPubkeys: members.map((m) => m.stablePubkey)
		});
	});
	let metadataName = $state('');
	let metadataDescription = $state('');
	let metadataIcon = $state('');
	let metadataImageUrl = $state('');
	let metadataAdminPubkeys = $state<string[]>([]);
	let metadataFormOpen = $state(false);
	let lastMetadataSignature = $state('');
	let showDeleteGroupDialog = $state(false);
	let pendingRemovePubkey = $state<string | null>(null);
	let editingGreeting = $state<string | null>(null);
	let showGroupId = $state(false);
	let flushingIssues = $state(false);
	let diagnosticsBusy = $state(false);
	let diagnosticsPreview = $state<string | null>(null);

	const currentEpoch = $derived.by(() => {
		if (!group) return null;
		try {
			const state = decodeStoredGroupState(group);
			return state.groupContext.epoch;
		} catch {
			return null;
		}
	});

	const syncIssues = $derived.by(() => {
		if (!group) return [];
		return listChatGroupSyncIssues(group.id);
	});
	const snapshots = $derived.by(() => group?.snapshots ?? []);

	const messageCount = $derived.by(() => group?.messages.length ?? 0);
	// Same source as the rendered list (deduped per cursor) so the count can't
	// disagree with the rows below it.
	const issueCount = $derived(syncIssues.length);
	const snapshotCount = $derived.by(() => snapshots.length);

	async function flushSyncIssues() {
		if (!group) return;
		flushingIssues = true;
		try {
			clearChatGroupSyncIssues(group.id);
		} finally {
			flushingIssues = false;
		}
	}

	function buildDiagnosticsReport() {
		const targetId = group?.id;
		if (!targetId) throw new Error('Group is not loaded');
		return collectGroupSyncDiagnostics(targetId, {
			catchUp: catchUpResult,
			repair: repairResult,
			recovery: recoveryResult,
			repairRequested,
			multiDeviceActive: multiDeviceSyncOn
		});
	}

	async function toggleDiagnosticsPreview() {
		if (diagnosticsPreview !== null) {
			diagnosticsPreview = null;
			return;
		}
		diagnosticsBusy = true;
		try {
			diagnosticsPreview = formatGroupSyncDiagnosticsText(await buildDiagnosticsReport());
		} catch {
			toast.error('Could not build diagnostics');
		} finally {
			diagnosticsBusy = false;
		}
	}

	async function handleCopyDiagnostics() {
		if (!group || diagnosticsBusy) return;
		diagnosticsBusy = true;
		try {
			const text = formatGroupSyncDiagnosticsText(await buildDiagnosticsReport());
			await copyText(text);
			diagnosticsPreview = text;
			toast.success('Sync diagnostics copied');
		} catch {
			toast.error('Could not copy — try Export JSON');
		} finally {
			diagnosticsBusy = false;
		}
	}

	async function handleExportDiagnostics() {
		if (!group || diagnosticsBusy) return;
		diagnosticsBusy = true;
		try {
			const report = await buildDiagnosticsReport();
			const stamp = new Date().toISOString().slice(0, 19).replace('T', '-').replaceAll(':', '-');
			const filename = `cordn-sync-diagnostics-${report.group.idPrefix}-${stamp}.json`;
			// String, not Blob: keeps native Save-as off the base64 re-encode path.
			const saved = await saveBlob(JSON.stringify(report, null, 2), filename, 'application/json');
			if (saved) toast.success('Diagnostics exported');
			else toast.error('Diagnostics were not saved');
		} catch {
			toast.error('Could not export diagnostics');
		} finally {
			diagnosticsBusy = false;
		}
	}

	function syncMetadataForm() {
		if (!group) return;
		metadataName = group.metadata?.name ?? '';
		metadataDescription = group.metadata?.description ?? '';
		metadataIcon = group.metadata?.icon ?? '';
		metadataImageUrl = group.metadata?.imageUrl ?? '';
		metadataAdminPubkeys = (group.metadata?.adminPubkeys ?? []).map((pubkey) =>
			normalizePubKey(pubkey)
		);
	}

	$effect(() => {
		if (!group) return;
		const signature = JSON.stringify({
			id: group.id,
			name: group.metadata?.name ?? '',
			description: group.metadata?.description ?? '',
			icon: group.metadata?.icon ?? '',
			imageUrl: group.metadata?.imageUrl ?? '',
			adminPubkeys: group.metadata?.adminPubkeys ?? []
		});
		if (lastMetadataSignature === signature) return;
		lastMetadataSignature = signature;
		// This component is reused when the [id] param changes: an open greeting
		// editor must never carry one group's text into another.
		editingGreeting = null;
		syncMetadataForm();
	});

	const metadataDirty = $derived.by(() => {
		if (!group) return false;
		const currentAdminPubkeys = (group.metadata?.adminPubkeys ?? []).map((pubkey) =>
			normalizePubKey(pubkey)
		);
		return (
			metadataName.trim() !== (group.metadata?.name ?? '') ||
			metadataDescription.trim() !== (group.metadata?.description ?? '') ||
			metadataIcon.trim() !== (group.metadata?.icon ?? '') ||
			metadataImageUrl.trim() !== (group.metadata?.imageUrl ?? '') ||
			JSON.stringify(metadataAdminPubkeys) !== JSON.stringify(currentAdminPubkeys)
		);
	});

	async function removeMember(pubkey: string) {
		if (!group) return;
		await removeGroupMemberAction(group.id, pubkey);
		pendingRemovePubkey = null;
	}

	async function deleteGroup() {
		if (!group) return;
		showDeleteGroupDialog = false;
		await deleteGroupAction(group.id);
	}

	async function saveMetadata(event: Event) {
		event.preventDefault();
		if (!group) return;
		const saved = await updateGroupMetadataAction(group.id, {
			name: metadataName.trim(),
			description: metadataDescription.trim() || undefined,
			icon: metadataIcon.trim() || undefined,
			imageUrl: metadataImageUrl.trim() || undefined,
			adminPubkeys: metadataAdminPubkeys
		});
		if (saved) {
			metadataFormOpen = false;
		}
	}

	function cancelMetadataEdit() {
		syncMetadataForm();
		chatGroupInfoActionsStore.error = '';
		metadataFormOpen = false;
	}

	function formatSnapshotStatus(status: string) {
		return status === 'healthy' ? 'Healthy' : 'Tentative';
	}
</script>

<svelte:head>
	<meta name="description" content="Inspect Cordn group metadata and membership." />
</svelte:head>

{#if group}
	<div class="flex h-full min-h-0 flex-col bg-background text-foreground">
		<header class="border-b border-border bg-background/95 px-4 py-3 backdrop-blur md:px-6">
			<div class="flex items-start justify-between gap-4">
				<div class="flex min-w-0 items-center gap-3">
					<ChatMobileSidebarButton />
					<Avatar class="h-12 w-12 border border-border bg-card">
						{#if group.metadata?.imageUrl}
							<AvatarImage
								src={group.metadata.imageUrl}
								alt={displayTitle || group.id}
								class="object-cover"
							/>
						{/if}
						<AvatarFallback class="bg-card text-lg">
							<GroupAvatarFallback icon={group.metadata?.icon} />
						</AvatarFallback>
					</Avatar>
					<div class="min-w-0">
						<p class="text-xs tracking-[0.2em] text-muted-foreground uppercase">Group details</p>
						<h1 class="truncate text-xl font-semibold tracking-tight">
							{displayTitle || group.id}
						</h1>
					</div>
				</div>

				<Button
					href={resolve('/chat/[id]', { id: groupRouteId(group.id) })}
					variant="outline"
					class="hidden md:inline-flex"
				>
					<ArrowLeft class="mr-2 size-4" />
					Back to chat
				</Button>
			</div>
		</header>

		<!-- pb-inset: conversation routes hide the tab bar, so this page must own the nav-bar
		     clearance itself (0px on web). -->
		<ScrollArea.Root class="min-h-0 flex-1 pb-inset">
			<div class="mx-auto flex max-w-5xl flex-col gap-6 px-4 py-6 md:px-6 md:py-8">
				{#if isRemoved}
					<div
						class="rounded-2xl border border-destructive/30 bg-destructive/5 px-4 py-4 text-sm text-destructive"
					>
						<p class="font-semibold">This group is inactive on this device</p>
						<p class="mt-1 text-xs">
							Sending and live watching are disabled here. Your local messages stay on this device.
							{#if multiDeviceSyncOn}
								If one of your other devices is still in the group, syncing from it can restore this
								device without asking an admin. Otherwise you can ask an admin to let you back in.
							{:else}
								You can ask a group admin to let this device back in.
							{/if}
						</p>
						<div class="mt-3 flex flex-wrap gap-2">
							{#if multiDeviceSyncOn}
								<Button
									type="button"
									variant="outline"
									size="sm"
									disabled={chatGroupInfoActionsStore.repairSubmitting}
									onclick={() => repairChatGroupAction(group.id)}
								>
									{#if chatGroupInfoActionsStore.repairSubmitting && chatGroupInfoActionsStore.repairGroupId === group.id}
										<Spinner class="mr-2 size-4" />
										Checking…
									{:else}
										Sync from my other device
									{/if}
								</Button>
							{/if}
							{#if repairRequested}
								<span class="self-center text-xs">Rejoin requested</span>
								<Button
									type="button"
									variant="ghost"
									size="sm"
									disabled={chatGroupInfoActionsStore.recoverySubmitting}
									onclick={() => requestGroupRepairAction(group.id, { force: true })}
								>
									Send again
								</Button>
							{:else}
								<Button
									type="button"
									variant="outline"
									size="sm"
									disabled={chatGroupInfoActionsStore.recoverySubmitting}
									onclick={() => requestGroupRepairAction(group.id)}
								>
									Ask to rejoin
								</Button>
							{/if}
						</div>
					</div>
				{/if}

				{#if isPoisoned}
					<div
						class="rounded-2xl border border-destructive/30 bg-destructive/5 px-4 py-4 text-sm text-destructive"
					>
						<p class="font-semibold">This group is in an unhealthy state</p>
						<p class="mt-1 text-xs">
							MLS decryption failed and the group cannot send or receive messages. This usually
							happens when the local state diverged from the coordinator history.
						</p>
						{#if hasHealthySnapshot}
							<div class="mt-3 flex gap-2">
								<Button
									type="button"
									variant="outline"
									size="sm"
									disabled={chatGroupInfoActionsStore.recoverySubmitting}
									onclick={() => recoverPoisonedGroupAction(group.id)}
								>
									{#if chatGroupInfoActionsStore.recoverySubmitting}
										<Spinner class="mr-2 size-4" />
										Recovering…
									{:else}
										Attempt recovery
									{/if}
								</Button>
							</div>
							{#if recoveryResult === 'success'}
								<p class="mt-2 text-xs text-green-600 dark:text-green-400">
									Recovery successful. The group is now healthy.
								</p>
							{:else if recoveryResult === 'failure'}
								<p class="mt-2 text-xs">
									Recovery failed. Ask to rejoin below, or delete this group locally.
								</p>
							{/if}
						{:else}
							<p class="mt-2 text-xs">No usable recovery snapshot is available.</p>
						{/if}
						{#if !hasHealthySnapshot || recoveryResult === 'failure'}
							<div class="mt-3">
								{#if repairRequested}
									<p class="text-xs">
										Rejoin requested. Your messages stay here while you wait for an admin.
									</p>
									<Button
										type="button"
										variant="ghost"
										size="sm"
										class="mt-1"
										disabled={chatGroupInfoActionsStore.recoverySubmitting}
										onclick={() => requestGroupRepairAction(group.id, { force: true })}
									>
										Send again
									</Button>
								{:else}
									<Button
										type="button"
										variant="outline"
										size="sm"
										disabled={chatGroupInfoActionsStore.recoverySubmitting}
										onclick={() => requestGroupRepairAction(group.id)}
									>
										Ask to rejoin
									</Button>
									<p class="mt-2 text-xs">
										An admin can replace this device's access. Nothing local is deleted while you
										wait.
									</p>
								{/if}
							</div>
						{/if}
						{#if chatGroupInfoActionsStore.error}
							<p class="mt-2 text-xs">{chatGroupInfoActionsStore.error}</p>
						{/if}
					</div>
				{/if}

				{#if !isRemoved && !isPoisoned && unopenedVerdict === 'foreign-keys' && unopenedCursor !== undefined}
					<div class="rounded-2xl border border-border px-4 py-4 text-sm">
						<p class="font-semibold">Some older messages could not be opened here</p>
						<p class="mt-1 text-xs text-muted-foreground">
							Messages up to cursor {unopenedCursor} were sealed with keys this device does not hold.
							The group has moved on and everything this device can read is up to date. Marking this as
							resolved stops reporting it; a new failure shows up again on its own.
						</p>
						<div class="mt-3">
							<Button
								type="button"
								variant="outline"
								size="sm"
								onclick={() => healChatGroupUnopened(group.id)}
							>
								Mark as resolved
							</Button>
						</div>
					</div>
				{:else if !isRemoved && !isPoisoned && unopenedVerdict && unopenedCursor !== undefined}
					<div class="rounded-2xl border border-amber-500/30 bg-amber-500/5 px-4 py-4 text-sm">
						<p class="font-semibold">
							{unopenedVerdict === 'catch-up'
								? 'Some earlier messages are still missing'
								: 'This device may have missed a group change'}
						</p>
						<p class="mt-1 text-xs text-muted-foreground">
							{#if unopenedVerdict === 'catch-up'}
								This device has the current group state. Check its saved states to recover earlier
								messages without changing that state.
							{:else}
								Messages from cursor {unopenedCursor} could not be opened, so this device may be behind.
								Repair checks the group history and updates this device only if it can follow the group
								again. Your messages stay here.
							{/if}
						</p>
						<div class="mt-3 flex flex-wrap gap-2">
							{#if unopenedVerdict === 'behind'}
								<Button
									type="button"
									size="sm"
									disabled={chatGroupInfoActionsStore.repairSubmitting ||
										chatGroupInfoActionsStore.catchUpSubmitting}
									onclick={() => repairChatGroupAction(group.id)}
								>
									{#if chatGroupInfoActionsStore.repairSubmitting && chatGroupInfoActionsStore.repairGroupId === group.id}
										<Spinner class="mr-2 size-4" />
										Repairing…
									{:else}
										Repair this chat
									{/if}
								</Button>
							{/if}
							<Button
								type="button"
								variant={unopenedVerdict === 'behind' ? 'ghost' : 'outline'}
								size="sm"
								disabled={chatGroupInfoActionsStore.catchUpSubmitting ||
									chatGroupInfoActionsStore.repairSubmitting}
								onclick={() => checkChatGroupMessagesAction(group.id)}
							>
								{#if chatGroupInfoActionsStore.catchUpSubmitting && chatGroupInfoActionsStore.catchUpGroupId === group.id}
									<Spinner class="mr-2 size-4" />
									Checking…
								{:else}
									{unopenedVerdict === 'catch-up'
										? 'Recover messages'
										: 'Check for missing messages'}
								{/if}
							</Button>
						</div>
						{#if catchUpResult}
							{#if catchUpResult.failedSnapshots > 0}
								<p class="mt-2 text-xs text-destructive">
									Could not check {catchUpResult.failedSnapshots} of {catchUpResult.snapshots} saved states.
								</p>
							{/if}
							{#if catchUpResult.snapshots === 0}
								<p class="mt-2 text-xs">No saved state is available to check against.</p>
							{:else if catchUpResult.recovered > 0}
								<p class="mt-2 text-xs">
									Recovered {catchUpResult.recovered}
									{catchUpResult.recovered === 1 ? 'message' : 'messages'} from a saved state. This device's
									current state was not changed.
								</p>
							{:else if catchUpResult.failedSnapshots === 0}
								<p class="mt-2 text-xs">
									Checked {catchUpResult.checked}
									{catchUpResult.checked === 1 ? 'message' : 'messages'} from cursor
									{catchUpResult.fromCursor}: nothing these saved states can recover is missing.
								</p>
							{/if}
						{/if}
						{#if chatGroupInfoActionsStore.error && (chatGroupInfoActionsStore.catchUpGroupId === group.id || chatGroupInfoActionsStore.repairGroupId === group.id)}
							<p class="mt-2 text-xs text-destructive">{chatGroupInfoActionsStore.error}</p>
						{/if}
					</div>
				{/if}

				{#if group && !isRemoved && !isPoisoned && !unopenedVerdict && (group.snapshots?.length ?? 0) > 0}
					<div class="flex flex-col gap-2 rounded-2xl border border-border px-4 py-3 text-xs">
						<div>
							<Button
								type="button"
								variant="ghost"
								size="sm"
								disabled={chatGroupInfoActionsStore.catchUpSubmitting ||
									chatGroupInfoActionsStore.repairSubmitting}
								onclick={() => checkChatGroupMessagesAction(group.id)}
							>
								{#if chatGroupInfoActionsStore.catchUpSubmitting && chatGroupInfoActionsStore.catchUpGroupId === group.id}
									<Spinner class="mr-2 size-4" />
									Checking…
								{:else}
									Check for missing messages
								{/if}
							</Button>
						</div>
						{#if catchUpResult}
							{#if catchUpResult.recovered > 0}
								<p class="text-muted-foreground">
									Recovered {catchUpResult.recovered}
									{catchUpResult.recovered === 1 ? 'message' : 'messages'} from saved states; current
									state unchanged.
								</p>
							{:else if catchUpResult.failedSnapshots > 0}
								<p class="text-destructive">
									Could not check {catchUpResult.failedSnapshots} of {catchUpResult.snapshots} saved states.
								</p>
							{:else}
								<p class="text-muted-foreground">
									Checked {catchUpResult.checked}
									{catchUpResult.checked === 1 ? 'message' : 'messages'}: nothing these saved states
									can recover is missing.
								</p>
							{/if}
						{:else if chatGroupInfoActionsStore.error && chatGroupInfoActionsStore.catchUpGroupId === group.id}
							<p class="text-destructive">{chatGroupInfoActionsStore.error}</p>
						{/if}
					</div>
				{/if}

				{#if group && repairResult}
					<div
						class="rounded-2xl border px-4 py-4 text-sm {repairResult.repaired &&
						!repairResult.removed
							? 'border-green-500/30 bg-green-500/5'
							: 'border-amber-500/30 bg-amber-500/5'}"
					>
						{#if repairResult.removed}
							<p class="font-semibold">You're no longer a member of this group</p>
							<p class="mt-1 text-xs text-muted-foreground">
								The group history shows that this membership was removed. Ask a group admin to let
								you back in. Your local messages stay here.
							</p>
						{:else if repairResult.repaired}
							<p class="font-semibold text-green-700 dark:text-green-400">You're caught up</p>
							{#if repairResult.viaDocument}
								<p class="mt-1 text-xs text-muted-foreground">
									Updated from your other device. This device is now at epoch {repairResult.newEpoch}.
									Sending is available again.
								</p>
							{:else}
								<p class="mt-1 text-xs text-muted-foreground">
									Recovered {repairResult.recovered}
									{repairResult.recovered === 1 ? 'message' : 'messages'}. This device is now at
									epoch
									{repairResult.newEpoch}. Sending is available again.
								</p>
							{/if}
							<p class="mt-1 text-xs text-muted-foreground">
								Messages sent while this chat was out of sync may still be unreadable to other
								members. They stay in your history here.
							</p>
						{:else}
							<p class="font-semibold">This device couldn't repair itself</p>
							<p class="mt-1 text-xs text-muted-foreground">
								Ask a group admin to let this device back in. Nothing local is deleted while you
								wait.
							</p>
						{/if}
						{#if !repairResult.repaired || repairResult.removed}
							{#if repairRequested}
								<p class="mt-2 text-xs">
									Rejoin requested. Your messages stay here while you wait for an admin.
								</p>
								<Button
									type="button"
									variant="ghost"
									size="sm"
									class="mt-1"
									disabled={chatGroupInfoActionsStore.recoverySubmitting}
									onclick={() => requestGroupRepairAction(group.id, { force: true })}
								>
									Send again
								</Button>
							{:else}
								<Button
									type="button"
									variant="outline"
									size="sm"
									class="mt-2"
									disabled={chatGroupInfoActionsStore.recoverySubmitting}
									onclick={() => requestGroupRepairAction(group.id)}
								>
									Ask to rejoin
								</Button>
							{/if}
						{/if}
					</div>
				{/if}

				<Card.Root>
					<Card.Header>
						<Card.Title>Metadata</Card.Title>
						<Card.Description>Visible group properties carried in MLS metadata.</Card.Description>
					</Card.Header>
					<Card.Content class="space-y-6">
						{#if group.metadata?.imageUrl}
							<img
								src={group.metadata.imageUrl}
								alt={displayTitle || group.id}
								class="max-h-64 w-full rounded-2xl border border-border object-cover"
							/>
						{/if}

						{#if group.metadata?.description}
							<div class="rounded-2xl border border-border p-4">
								<p class="text-xs tracking-wide text-muted-foreground uppercase">Description</p>
								<p class="mt-2 text-sm whitespace-pre-wrap text-muted-foreground">
									{group.metadata.description}
								</p>
							</div>
						{/if}

						<div class="grid gap-4 md:grid-cols-2">
							<div class="rounded-2xl border border-border p-4">
								<div class="flex items-center justify-between gap-3">
									<p class="text-xs tracking-wide text-muted-foreground uppercase">Group id</p>
									<Button
										type="button"
										variant="ghost"
										size="sm"
										class="h-8 px-2"
										onclick={() => (showGroupId = !showGroupId)}
									>
										{#if showGroupId}
											<EyeOff class="mr-1 size-4" />Hide
										{:else}
											<Eye class="mr-1 size-4" />Show
										{/if}
									</Button>
								</div>
								<p class="mt-2 font-mono text-xs break-all text-muted-foreground">
									{showGroupId ? group.id : 'Hidden until revealed'}
								</p>
							</div>
							<div class="rounded-2xl border border-border p-4">
								<p class="text-xs tracking-wide text-muted-foreground uppercase">Coordinator</p>
								<p class="mt-2 text-sm">{getCoordinatorLabel(group.coordinatorKey)}</p>
								<p class="mt-1 font-mono text-xs break-all text-muted-foreground">
									{group.coordinatorKey}
								</p>
							</div>
							<div class="rounded-2xl border border-border p-4">
								<p class="text-xs tracking-wide text-muted-foreground uppercase">Created</p>
								<p class="mt-2 text-sm">{new Date(group.createdAt).toLocaleString()}</p>
							</div>
							<div class="rounded-2xl border border-border p-4">
								<p class="text-xs tracking-wide text-muted-foreground uppercase">Current epoch</p>
								<p class="mt-2 font-mono text-sm">
									{#if currentEpoch !== null}
										{currentEpoch.toString()}
									{:else}
										Unavailable
									{/if}
								</p>
							</div>
						</div>

						{#if canManageMembers}
							<Collapsible.Root bind:open={metadataFormOpen}>
								<Collapsible.Trigger>
									{#snippet child({ props })}
										<Button {...props} type="button" variant="outline" class="gap-2 self-start">
											<Pencil class="size-4" />
											{metadataFormOpen ? 'Hide editor' : 'Edit metadata'}
											<ChevronDown
												class={`size-4 transition-transform ${metadataFormOpen ? 'rotate-180' : ''}`}
											/>
										</Button>
									{/snippet}
								</Collapsible.Trigger>

								<Collapsible.Content>
									<form class="space-y-4 border-t border-border p-4" onsubmit={saveMetadata}>
										<InputGroup.Root>
											<InputGroup.Input bind:value={metadataName} placeholder="Group name" />
											<InputGroup.Addon>
												<InputGroup.Text>Name</InputGroup.Text>
											</InputGroup.Addon>
										</InputGroup.Root>

										<InputGroup.Root>
											<InputGroup.Input bind:value={metadataIcon} placeholder="🪢" />
											<InputGroup.Addon>
												<InputGroup.Text>Icon</InputGroup.Text>
											</InputGroup.Addon>
										</InputGroup.Root>

										<InputGroup.Root>
											<InputGroup.Input
												bind:value={metadataImageUrl}
												placeholder="https://example.com/group.png"
											/>
											<InputGroup.Addon>
												<InputGroup.Text>Image</InputGroup.Text>
											</InputGroup.Addon>
										</InputGroup.Root>

										<InputGroup.Root>
											<InputGroup.Textarea
												bind:value={metadataDescription}
												placeholder="Describe the group"
												class="min-h-28"
											/>
											<InputGroup.Addon align="block-start">
												<InputGroup.Text>Description</InputGroup.Text>
											</InputGroup.Addon>
										</InputGroup.Root>

										<ChatPubkeyMultiSelect
											label="Admins"
											helperText="Choose admins from the current group members. Leave empty to keep the group egalitarian."
											placeholder="Search group members…"
											emptyLabel="No eligible members available."
											options={memberAdminOptions}
											bind:selectedPubkeys={metadataAdminPubkeys}
											showRawPubkey={true}
										/>

										<div
											class="flex flex-col gap-3 rounded-xl bg-muted/40 p-3 text-sm text-muted-foreground sm:flex-row sm:items-center sm:justify-between"
										>
											<p>
												Changes are committed to the MLS group and become visible to participants
												after sync.
											</p>
											<div class="flex gap-2 self-end sm:self-auto">
												<Button type="button" variant="ghost" onclick={cancelMetadataEdit}>
													Cancel
												</Button>
												<Button
													type="submit"
													disabled={chatGroupInfoActionsStore.metadataSubmitting || !metadataDirty}
												>
													{#if chatGroupInfoActionsStore.metadataSubmitting}
														<Spinner class="mr-2 size-4" />
													{:else}
														<Save class="mr-2 size-4" />
													{/if}
													{chatGroupInfoActionsStore.metadataSubmitting
														? 'Saving…'
														: 'Save metadata'}
												</Button>
											</div>
										</div>
									</form>
								</Collapsible.Content>
							</Collapsible.Root>
						{/if}
					</Card.Content>
				</Card.Root>

				<Card.Root>
					<Card.Header>
						<Card.Title>Admins</Card.Title>
						<Card.Description>
							Configured admin identities. Empty means the group is egalitarian.
						</Card.Description>
					</Card.Header>
					<Card.Content>
						{#if adminPubkeys.length === 0}
							<div
								class="rounded-2xl border border-dashed border-border p-4 text-sm text-muted-foreground"
							>
								This group is egalitarian. Every current member can perform admin actions.
							</div>
						{:else}
							<div class="space-y-3">
								{#each adminPubkeys as pubkey (pubkey)}
									<div class="flex items-center gap-3 rounded-2xl border border-border p-4">
										<div
											class="flex h-10 w-10 items-center justify-center rounded-full border border-border bg-card"
										>
											<Crown class="size-4" />
										</div>
										<div class="min-w-0 flex-1">
											<ProfileCard {pubkey} />
										</div>
									</div>
								{/each}
							</div>
						{/if}
					</Card.Content>
				</Card.Root>

				{#if canManageMembers}
					<Card.Root>
						<Card.Header>
							<Card.Title>Join requests</Card.Title>
							<Card.Description>
								Approve requests automatically, in batches of up to 15, while this device is online.
								Requests already waiting are approved too; requests from people you removed are not.
							</Card.Description>
						</Card.Header>
						<Card.Content>
							<div
								class="flex items-center justify-between gap-4 rounded-2xl border border-border p-4"
							>
								<Label for="auto-approve-join-requests" class="text-sm font-normal">
									Auto-approve join requests
								</Label>
								<Switch
									id="auto-approve-join-requests"
									checked={isAutoApproveEnabled(group.id)}
									onCheckedChange={(checked) => {
										setAutoApproveEnabled(group.id, checked);
										// Approve what is already waiting now instead of on the next poll.
										if (checked) void refreshJoinRequestsAction().catch(() => {});
									}}
								/>
							</div>
							{#if isAutoApproveEnabled(group.id)}
								<div
									class="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-border p-4"
								>
									<div class="min-w-0">
										<Label for="auto-approve-cap" class="text-sm font-normal">Hourly limit</Label>
										<p class="text-xs text-muted-foreground">
											Past this many people an hour, requests wait for you to approve.
										</p>
									</div>
									<select
										id="auto-approve-cap"
										class="h-10 rounded-md border border-input bg-background px-3 text-sm ring-offset-background focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
										value={getAutoApproveCap(group.id)}
										onchange={(event) =>
											setAutoApproveCap(group.id, Number(event.currentTarget.value))}
									>
										{#each AUTO_APPROVE_CAP_CHOICES as cap (cap)}
											<option value={cap}>{cap} an hour</option>
										{/each}
									</select>
								</div>
							{/if}
						</Card.Content>
					</Card.Root>

					<Card.Root>
						<Card.Header>
							<Card.Title>Greet new people</Card.Title>
							<Card.Description>
								When this device adds new members, send one message welcoming them. Members re-added
								as a repair are not greeted.
							</Card.Description>
						</Card.Header>
						<Card.Content class="space-y-4">
							<div
								class="flex items-center justify-between gap-4 rounded-2xl border border-border p-4"
							>
								<Label for="greet-new-people" class="text-sm font-normal">Greet new people</Label>
								<Switch
									id="greet-new-people"
									checked={isGreetEnabled(group.id)}
									onCheckedChange={(checked) => setGreetEnabled(group.id, checked)}
								/>
							</div>
							{#if isGreetEnabled(group.id)}
								<div class="space-y-3 rounded-2xl border border-border p-4">
									{#if editingGreeting !== null}
										<Textarea
											bind:value={editingGreeting}
											maxlength={MAX_GREETING_LENGTH}
											rows={3}
										/>
										<div class="flex gap-2">
											<Button
												size="sm"
												onclick={() => {
													setGreetText(group.id, editingGreeting ?? '');
													editingGreeting = null;
												}}
											>
												Save
											</Button>
											<Button
												size="sm"
												variant="ghost"
												onclick={() => {
													setGreetText(group.id, '');
													editingGreeting = null;
												}}
											>
												Use default
											</Button>
										</div>
									{:else}
										<p class="text-sm text-muted-foreground">
											{resolveGreetingText(group.id, group.metadata?.name ?? '')}
										</p>
										<Button
											size="sm"
											variant="outline"
											onclick={() => {
												editingGreeting =
													getGreetCustomText(group.id) ||
													resolveGreetingText(group.id, group.metadata?.name ?? '');
											}}
										>
											Edit
										</Button>
									{/if}
								</div>
							{/if}
						</Card.Content>
					</Card.Root>
				{/if}

				<Card.Root>
					<Card.Header>
						<Card.Title>Participants</Card.Title>
						<Card.Description>
							Current MLS membership with local admin context and removal controls.
						</Card.Description>
					</Card.Header>
					<Card.Content class="space-y-4">
						{#if chatGroupInfoActionsStore.error}
							<p class="text-sm text-destructive">{chatGroupInfoActionsStore.error}</p>
						{/if}

						<div class="space-y-3">
							{#each members as member (member.stablePubkey)}
								<div
									class="flex flex-col gap-3 rounded-2xl border border-border p-4 md:flex-row md:items-center md:justify-between"
								>
									<div class="min-w-0 flex-1">
										<div class="flex flex-wrap items-center gap-2">
											<div class="flex min-w-0 flex-1 items-center gap-1.5">
												<ProfileCard pubkey={member.stablePubkey} />
												{#if unconfirmedPubkeys.has(member.stablePubkey)}
													<span
														title="Key not confirmed: this member's group key has no confirmed link to their Nostr account yet"
													>
														<ShieldAlert
															class="size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
															aria-label="Key not confirmed"
														/>
													</span>
												{/if}
											</div>
											{#if member.isAdmin}
												<span
													class="inline-flex items-center gap-1 rounded-full border border-border px-2 py-1 text-xs text-muted-foreground"
												>
													<Shield class="size-3" /> Admin
												</span>
											{/if}
											{#if member.isSelf}
												<span
													class="inline-flex rounded-full border border-border px-2 py-1 text-xs text-muted-foreground"
												>
													You
												</span>
											{/if}
										</div>
										<p class="mt-2 text-xs text-muted-foreground">Leaf index {member.leafIndex}</p>
										<p class="mt-1 font-mono text-xs break-all text-muted-foreground">
											{member.stablePubkey}
										</p>
									</div>

									{#if canManageMembers && !member.isSelf}
										{@const isRemovingMember =
											chatGroupInfoActionsStore.removeSubmitting === member.stablePubkey}
										<Button
											type="button"
											variant="outline"
											onclick={() => (pendingRemovePubkey = member.stablePubkey)}
											disabled={isRemovingMember}
										>
											{#if isRemovingMember}
												<Spinner class="mr-2 size-4" />
											{:else}
												<UserRoundX class="mr-2 size-4" />
											{/if}
											{isRemovingMember ? 'Removing…' : 'Remove'}
										</Button>
									{/if}
								</div>
							{/each}
						</div>

						{#if !canManageMembers}
							<p class="text-sm text-muted-foreground">
								Only configured admins can remove members from restricted groups.
							</p>
						{/if}
					</Card.Content>
				</Card.Root>

				<Collapsible.Root>
					<Collapsible.Trigger>
						{#snippet child({ props })}
							<button
								{...props}
								type="button"
								class="flex w-full min-w-0 items-center justify-between gap-3 rounded-2xl border px-4 py-3 text-left font-medium transition-colors hover:bg-muted/30"
							>
								<span class="min-w-0 flex-1">Advanced</span>
								<ChevronDown
									class="size-4 shrink-0 transition-transform [[data-state=open]_&]:rotate-180"
								/>
							</button>
						{/snippet}
					</Collapsible.Trigger>
					<Collapsible.Content>
						<div class="mt-6 space-y-6">
							<Card.Root>
								<Card.Header>
									<Card.Title>Group state</Card.Title>
									<Card.Description>
										Internal diagnostic fields for this saved group.
									</Card.Description>
								</Card.Header>
								<Card.Content>
									<div class="grid gap-4 md:grid-cols-2">
										<div class="rounded-2xl border border-border p-4">
											<p class="text-xs tracking-wide text-muted-foreground uppercase">
												Join epoch
											</p>
											<p class="mt-2 font-mono text-sm">
												{group.joinEpoch !== undefined ? group.joinEpoch.toString() : 'N/A'}
											</p>
										</div>
										<div class="rounded-2xl border border-border p-4">
											<p class="text-xs tracking-wide text-muted-foreground uppercase">
												Last cursor
											</p>
											<p class="mt-2 font-mono text-sm">{group.lastCursor}</p>
										</div>
										<div class="rounded-2xl border border-border p-4">
											<p class="text-xs tracking-wide text-muted-foreground uppercase">
												Fetch cursor
											</p>
											<p class="mt-2 font-mono text-sm">{group.fetchCursor}</p>
										</div>
										<div class="rounded-2xl border border-border p-4">
											<p class="text-xs tracking-wide text-muted-foreground uppercase">Messages</p>
											<p class="mt-2 font-mono text-sm">{messageCount} stored</p>
										</div>
									</div>
								</Card.Content>
							</Card.Root>

							<Card.Root>
								<Card.Header>
									<Card.Title>MLS snapshots</Card.Title>
									<Card.Description>
										{snapshotCount}
										{snapshotCount === 1 ? 'snapshot' : 'snapshots'} saved for local state recovery.
									</Card.Description>
								</Card.Header>
								<Card.Content>
									{#if snapshots.length === 0}
										<p class="text-sm text-muted-foreground">
											No MLS state snapshots are available for this group.
										</p>
									{:else}
										<div class="space-y-2">
											{#each snapshots as snapshot (`${snapshot.status}-${snapshot.epoch}-${snapshot.cursor}-${snapshot.createdAt}`)}
												<div class="rounded-xl border border-border p-3 text-sm">
													<div class="flex flex-wrap items-center justify-between gap-2">
														<span
															class={`rounded-full px-2 py-0.5 text-xs font-medium ${snapshot.status === 'healthy' ? 'bg-green-500/10 text-green-700 dark:text-green-300' : 'bg-amber-500/10 text-amber-700 dark:text-amber-300'}`}
														>
															{formatSnapshotStatus(snapshot.status)}
														</span>
														<span class="text-xs text-muted-foreground">
															{new Date(snapshot.createdAt).toLocaleString()}
														</span>
													</div>
													<div
														class="mt-3 grid gap-2 font-mono text-xs text-muted-foreground md:grid-cols-3"
													>
														<p>Epoch {snapshot.epoch}</p>
														<p>Cursor {snapshot.cursor}</p>
														<p>Trigger {snapshot.triggerCursor ?? 'N/A'}</p>
													</div>
												</div>
											{/each}
										</div>
									{/if}
								</Card.Content>
							</Card.Root>

							<Card.Root>
								<Card.Header>
									<Card.Title>Sync issues</Card.Title>
									<Card.Description>
										{#if issueCount > 0}
											{issueCount}
											{issueCount === 1 ? 'message' : 'messages'} could not be processed during catch-up.
											Flushing clears these local records without recovering messages and can dismiss
											the missing-message notice.
										{:else}
											No messages have failed processing during catch-up on this device.
										{/if}
									</Card.Description>
								</Card.Header>
								<Card.Content class="space-y-4">
									{#if issueCount > 0}
										<div class="max-h-64 space-y-2 overflow-y-auto">
											{#each syncIssues as issue (issue.cursor)}
												<div class="rounded-xl border border-border p-3 text-sm">
													<div class="flex items-center justify-between gap-2">
														<span class="font-mono text-xs text-muted-foreground">
															Cursor {issue.cursor}
														</span>
														<span class="text-xs text-muted-foreground">
															{new Date(issue.createdAt).toLocaleString()}
														</span>
													</div>
													<p class="mt-1 text-xs break-all text-muted-foreground">
														{issue.detail.length > 200
															? issue.detail.slice(0, 200) + '…'
															: issue.detail}
													</p>
												</div>
											{/each}
										</div>
										<Button
											type="button"
											variant="outline"
											onclick={flushSyncIssues}
											disabled={flushingIssues}
										>
											{#if flushingIssues}
												<Spinner class="mr-2 size-4" />
											{:else}
												<Trash2 class="mr-2 size-4" />
											{/if}
											{flushingIssues ? 'Flushing…' : 'Flush sync issues'}
										</Button>
									{:else}
										<p class="text-xs text-muted-foreground">
											Any messages that fail to process during catch-up will be listed here with
											their cursor and error.
										</p>
									{/if}
								</Card.Content>
							</Card.Root>

							<Card.Root>
								<Card.Header>
									<Card.Title>Sync diagnostics</Card.Title>
									<Card.Description>
										Sync state, cursors, coordinator health and sanitized error details for bug
										reports. Never includes message text, group names or member IDs; group and owner
										IDs are shortened.
									</Card.Description>
								</Card.Header>
								<Card.Content class="space-y-4">
									<div class="flex flex-wrap gap-2">
										<Button
											type="button"
											variant="outline"
											onclick={handleCopyDiagnostics}
											disabled={diagnosticsBusy}
										>
											<Copy class="mr-2 size-4" />
											Copy diagnostics
										</Button>
										<Button
											type="button"
											variant="outline"
											onclick={handleExportDiagnostics}
											disabled={diagnosticsBusy}
										>
											<Download class="mr-2 size-4" />
											Export JSON
										</Button>
										<Button
											type="button"
											variant="ghost"
											onclick={toggleDiagnosticsPreview}
											disabled={diagnosticsBusy}
										>
											{#if diagnosticsPreview !== null}
												<EyeOff class="mr-2 size-4" />
												Hide preview
											{:else}
												<Eye class="mr-2 size-4" />
												Preview
											{/if}
										</Button>
									</div>
									{#if diagnosticsPreview !== null}
										<p class="text-xs text-muted-foreground">
											Preview snapshot — Copy and Export always use fresh data.
										</p>
										<pre
											class="max-h-64 overflow-auto rounded-xl border border-border bg-muted/40 p-3 font-mono text-xs break-all whitespace-pre-wrap">{diagnosticsPreview}</pre>
									{/if}
								</Card.Content>
							</Card.Root>

							<Card.Root>
								<Card.Header>
									<Card.Title>Local actions</Card.Title>
									<Card.Description
										>Device-only cleanup actions for this saved group.</Card.Description
									>
								</Card.Header>
								<Card.Content class="space-y-4">
									<p class="text-sm text-muted-foreground">
										{isRemoved
											? 'This group is no longer active for your account. Delete the local copy to clean up the app state.'
											: 'Deleting here only removes the local saved copy from this browser.'}
									</p>
									<Button
										type="button"
										variant="destructive"
										onclick={() => (showDeleteGroupDialog = true)}
										disabled={chatGroupInfoActionsStore.deleteSubmitting}
									>
										{#if chatGroupInfoActionsStore.deleteSubmitting}
											<Spinner class="mr-2 size-4" />
										{:else}
											<Trash2 class="mr-2 size-4" />
										{/if}
										{chatGroupInfoActionsStore.deleteSubmitting ? 'Deleting…' : 'Delete group'}
									</Button>
								</Card.Content>
							</Card.Root>
						</div>
					</Collapsible.Content>
				</Collapsible.Root>
			</div>
		</ScrollArea.Root>

		<Dialog.Root
			open={pendingRemovePubkey !== null}
			onOpenChange={(open) => {
				if (!open && chatGroupInfoActionsStore.removeSubmitting !== pendingRemovePubkey) {
					pendingRemovePubkey = null;
				}
			}}
		>
			<Dialog.Content class="sm:max-w-[425px]">
				<Dialog.Header>
					<Dialog.Title>Remove this member?</Dialog.Title>
					<Dialog.Description>
						They will lose access to this group. You can add them back later.
					</Dialog.Description>
				</Dialog.Header>
				{#if pendingRemovePubkey}
					<div class="rounded-2xl border border-border p-3">
						<ProfileCard pubkey={pendingRemovePubkey} />
					</div>
				{/if}
				<Dialog.Footer>
					<Button
						variant="outline"
						onclick={() => (pendingRemovePubkey = null)}
						disabled={Boolean(
							pendingRemovePubkey &&
							chatGroupInfoActionsStore.removeSubmitting === pendingRemovePubkey
						)}
					>
						Cancel
					</Button>
					<Button
						variant="destructive"
						onclick={() => pendingRemovePubkey && removeMember(pendingRemovePubkey)}
						disabled={Boolean(
							pendingRemovePubkey &&
							chatGroupInfoActionsStore.removeSubmitting === pendingRemovePubkey
						)}
					>
						{#if pendingRemovePubkey && chatGroupInfoActionsStore.removeSubmitting === pendingRemovePubkey}
							<Spinner class="mr-2 size-4" />
						{/if}
						Remove
					</Button>
				</Dialog.Footer>
			</Dialog.Content>
		</Dialog.Root>

		<Dialog.Root bind:open={showDeleteGroupDialog}>
			<Dialog.Content class="sm:max-w-[425px]">
				<Dialog.Header>
					<Dialog.Title>Delete group?</Dialog.Title>
					<Dialog.Description>
						This only removes the saved copy of this group from this browser. Messages and group
						membership on other devices or coordinators are not affected.
					</Dialog.Description>
				</Dialog.Header>
				<Dialog.Footer>
					<Button
						variant="outline"
						onclick={() => (showDeleteGroupDialog = false)}
						disabled={chatGroupInfoActionsStore.deleteSubmitting}
					>
						Cancel
					</Button>
					<Button
						variant="destructive"
						onclick={deleteGroup}
						disabled={chatGroupInfoActionsStore.deleteSubmitting}
					>
						{#if chatGroupInfoActionsStore.deleteSubmitting}
							<Spinner class="mr-2 size-4" />
						{/if}
						{chatGroupInfoActionsStore.deleteSubmitting ? 'Deleting…' : 'Delete group'}
					</Button>
				</Dialog.Footer>
			</Dialog.Content>
		</Dialog.Root>
	</div>
{/if}
