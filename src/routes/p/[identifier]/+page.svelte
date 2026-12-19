<script lang="ts">
	import { untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { groupRouteId } from '$lib/services/chatGroupLinks.svelte';
	import ChatGroupListItem from '$lib/components/chat/ChatGroupListItem.svelte';
	import ChatMobileSidebarButton from '$lib/components/chat/ChatMobileSidebarButton.svelte';
	import AccountLoginDialog from '$lib/components/AccountLoginDialog.svelte';
	import ProfileCard from '$lib/components/ProfileCard.svelte';
	import PetnameEditor from '$lib/components/PetnameEditor.svelte';
	import * as Card from '$lib/components/ui/card';
	import { Button } from '$lib/components/ui/button';
	import { Spinner } from '$lib/components/ui/spinner';
	import { DEFAULT_CHAT_COORDINATOR_PUBKEY } from '$lib/constants/chat';
	import { queryClient } from '$lib/query-client';
	import { chatQueryKeys } from '$lib/queries/chatQueryKeys';
	import {
		availableKeyPackagesQueryOptions,
		fetchCoordinatorAvailableKeyPackages
	} from '$lib/queries/chatKeyPackageQueries';
	import { createQuery } from '@tanstack/svelte-query';
	import {
		decodeProfileIdentifier,
		profileIdentifierQueryOptions
	} from '$lib/queries/profileIdentifierQueries';
	import { ensureProfileLoaded, ensureUserRelayListLoaded } from '$lib/queries/chatProfileQueries';
	import * as InputGroup from '$lib/components/ui/input-group';
	import { activeAccount, logout } from '$lib/services/accountManager.svelte';
	import {
		getDefaultChatCoordinator,
		markCoordinatorUsed,
		upsertChatCoordinator
	} from '$lib/services/chatCoordinators.svelte';
	import { listChatGroupMembers, listChatGroups } from '$lib/services/chatGroups.svelte';
	import { startChatWithKeyPackageAction } from '$lib/services/chatUiActions.svelte';
	import { metadataRelays, relayPool } from '$lib/services/relay-pool';
	import { eventStore } from '$lib/services/eventStore';
	import { getUserRelayListFromStore } from '$lib/services/loaders.svelte';
	import { cleanupActiveAccountChatData } from '$lib/services/chatSession.svelte';
	import { DIALOG_IDS, dialogState } from '$lib/stores/dialog-state.svelte';
	import { normalizePubKey } from '$lib/utils';
	import { decodeCoordinatorQueryParam } from '$lib/utils/groupShareLink';
	import ArrowLeft from '@lucide/svelte/icons/arrow-left';
	import MessageCirclePlus from '@lucide/svelte/icons/message-circle-plus';
	import LogOut from '@lucide/svelte/icons/log-out';
	import Pencil from '@lucide/svelte/icons/pencil';
	import Save from '@lucide/svelte/icons/save';
	import UserRound from '@lucide/svelte/icons/user-round';
	import { ProfileModel } from 'applesauce-core/models';
	import { nip19 } from 'nostr-tools';
	import { Metadata } from 'nostr-tools/kinds';
	import { useProfileHints } from '$lib/services/useProfileHints.svelte';
	import { getChatPetname } from '$lib/services/chatPetnames.svelte';
	import { isBotProfile, profileDisplayName as resolveProfileName } from '$lib/utils/profileName';

	let { params } = $props();

	const syncDecodedIdentifier = $derived(decodeProfileIdentifier(params.identifier));
	// NIP-05 / shortname resolution is a remote read, so it goes through Svelte
	// Query (AGENTS.md). The options function re-evaluates reactively as
	// params.identifier changes; sync-decodable identifiers (hex/npub/nprofile)
	// disable the query and read straight from syncDecodedIdentifier.
	const profileIdentifierQuery = createQuery(() =>
		profileIdentifierQueryOptions(params.identifier)
	);
	const profilePubkey = $derived.by(() => {
		if (syncDecodedIdentifier) return syncDecodedIdentifier.pubkey;
		return profileIdentifierQuery.data?.pubkey ?? '';
	});
	const resolvingProfileIdentifier = $derived.by(() => {
		if (syncDecodedIdentifier) return false;
		return profileIdentifierQuery.isLoading;
	});
	const profileIdentifierError = $derived.by(() => {
		if (syncDecodedIdentifier) return '';
		const query = profileIdentifierQuery;
		if (query.isError) {
			return query.error instanceof Error
				? query.error.message
				: 'Failed to resolve the profile identifier.';
		}
		// Query resolved but matched nothing → not a usable identifier.
		if (query.isSuccess && !query.data) {
			return 'Profile identifier must be a hex pubkey, npub, nprofile, or NIP-05 address.';
		}
		return '';
	});
	const profile = $derived(eventStore.model(ProfileModel, profilePubkey));
	const sharedGroups = $derived.by(() => {
		if (!profilePubkey) return [];
		const targetPubkey = profilePubkey;
		return listChatGroups().filter((group) =>
			listChatGroupMembers(group.id).some(
				(member) => normalizePubKey(member.stablePubkey) === targetPubkey
			)
		);
	});
	const sharedGroupCount = $derived.by(() => sharedGroups.length);
	const isSelf = $derived.by(() => {
		if (!$activeAccount) return false;
		return normalizePubKey($activeAccount.pubkey) === profilePubkey;
	});
	// Default to the public coordinator ONLY when no `c=` is present, so
	// profiles on the default coordinator keep short links. A present-but-
	// malformed `c=` must not silently default — surface it instead.
	const coordinatorParam = $derived(page.url.searchParams.get('c')?.trim() ?? '');
	const coordinatorQuery = $derived(
		coordinatorParam ? decodeCoordinatorQueryParam(coordinatorParam) : null
	);
	const selectedCoordinatorKey = $derived(
		!coordinatorParam ? DEFAULT_CHAT_COORDINATOR_PUBKEY : (coordinatorQuery?.coordinatorKey ?? '')
	);
	const coordinatorError = $derived(
		coordinatorParam && !coordinatorQuery ? 'This profile link has a malformed coordinator.' : ''
	);

	// Auto-register unknown coordinators from share links
	$effect(() => {
		if (!coordinatorQuery) return;
		untrack(() => {
			upsertChatCoordinator({
				pubkey: coordinatorQuery.coordinatorKey,
				relays: coordinatorQuery.relays
			});
			markCoordinatorUsed(coordinatorQuery.coordinatorKey);
		});
	});
	const defaultCoordinator = $derived.by(() => getDefaultChatCoordinator());
	const npub = $derived.by(() => (profilePubkey ? nip19.npubEncode(profilePubkey) : ''));
	const displayName = $derived(resolveProfileName($profile, profilePubkey) ?? npub.slice(0, 16));
	// Key-package availability is a remote read → Svelte Query (AGENTS.md): the
	// same cached/deduped path the chat routes use, served by a registry client
	// that participates in the coordinator keepalive/health/probe lifecycle.
	// Disabled when logged out — the button only opens the login dialog then,
	// and the listing fetches the moment an account exists. This replaces the
	// old per-visit throwaway client that sat outside all of that machinery.
	const keyPackagesQuery = createQuery(() => ({
		...availableKeyPackagesQueryOptions(
			$activeAccount?.pubkey ?? '',
			selectedCoordinatorKey,
			profilePubkey ? [profilePubkey] : []
		),
		enabled:
			Boolean($activeAccount) &&
			Boolean(selectedCoordinatorKey) &&
			Boolean(profilePubkey) &&
			!isSelf
	}));
	const availableKeyPackages = $derived(keyPackagesQuery.data ?? []);
	const loadingAvailableKeyPackages = $derived(keyPackagesQuery.isPending);
	const availableKeyPackagesError = $derived.by(() => {
		if (!keyPackagesQuery.isError) return '';
		return keyPackagesQuery.error instanceof Error
			? keyPackagesQuery.error.message
			: 'Failed to load coordinator key packages.';
	});

	// Explicit user intent probes now, bypassing the passive read backoff —
	// the same force seam as refreshWelcomeNotificationsAction. The forced
	// result lands under the same query key, so the card re-renders from it.
	async function retryKeyPackages() {
		const account = $activeAccount;
		if (!account || !selectedCoordinatorKey || !profilePubkey) return;
		await queryClient
			.fetchQuery({
				queryKey: chatQueryKeys.availableKeyPackages(account.pubkey, selectedCoordinatorKey, [
					profilePubkey
				]),
				queryFn: () =>
					fetchCoordinatorAvailableKeyPackages(selectedCoordinatorKey, {
						force: true,
						search: [profilePubkey]
					}),
				staleTime: 0
			})
			.catch(() => undefined);
	}
	const profileKeyPackage = $derived.by(() =>
		availableKeyPackages.find((entry) => normalizePubKey(entry.pk) === profilePubkey)
	);
	const startChatDisabled = $derived.by(
		() =>
			Boolean(profileIdentifierError) ||
			isSelf ||
			(Boolean($activeAccount) && (loadingAvailableKeyPackages || !profileKeyPackage))
	);
	const checkingAvailability = $derived(
		Boolean($activeAccount) && loadingAvailableKeyPackages && !isSelf
	);
	const loadedProfileRelays = $derived.by(() => getUserRelayListFromStore(profilePubkey));
	// Relay hints embedded in the identifier (nprofile relays, NIP-05 `relays`
	// map). Empty for hex/npub. Passed to `ensureProfileLoaded` as a bootstrap so
	// an nprofile/NIP-05 link can find the profile's kind:0 even before its
	// authoritative 10002 relay list loads.
	const profileIdentifierRelayHints = $derived.by(() => {
		if (syncDecodedIdentifier) return syncDecodedIdentifier.relayHints;
		return profileIdentifierQuery.data?.relayHints ?? [];
	});
	const profilePublishRelays = $derived.by(() => loadedProfileRelays);
	const sharedGroupPubkeys = $derived.by(() => {
		if (!profilePubkey) return [] as string[];
		return [
			...new Set(
				sharedGroups.flatMap((group) =>
					listChatGroupMembers(group.id, $activeAccount?.pubkey)
						.map((member) => normalizePubKey(member.stablePubkey))
						.filter((pubkey) => pubkey && pubkey !== profilePubkey)
				)
			)
		];
	});
	const sharedGroupProfileHints = useProfileHints(() => sharedGroupPubkeys, {
		relays: metadataRelays
	});
	let editingProfile = $state(false);
	let editingPetname = $state(false);
	let profileName = $state('');
	let profileDisplayName = $state('');
	let profileAbout = $state('');
	let profilePicture = $state('');
	let profileBanner = $state('');
	let profileNip05 = $state('');
	let profileWebsite = $state('');
	let profileRelayList = $state('');
	let submittingProfile = $state(false);
	let profileError = $state('');
	let logoutCleaning = $state(false);
	let startingChat = $state(false);
	let startChatError = $state('');
	let startChatAfterLogin = $state(false);
	let initializedEditorForPubkey = $state('');

	// The petname form is transient like the profile editor: leaving this profile or
	// switching identity closes it, so a save can never land on another subject.
	$effect(() => {
		void profilePubkey;
		void $activeAccount?.id;
		editingPetname = false;
	});

	// Deduped via Svelte Query: a repeat visit within the stale window does no
	// network work and paints straight from the eventStore cache.
	$effect(() => {
		if (!profilePubkey) return;
		ensureUserRelayListLoaded(profilePubkey);
		ensureProfileLoaded(profilePubkey, profileIdentifierRelayHints);
	});

	$effect(() => {
		if (!isSelf) {
			editingProfile = false;
			initializedEditorForPubkey = '';
			return;
		}

		if (initializedEditorForPubkey === profilePubkey && editingProfile) {
			return;
		}

		if (initializedEditorForPubkey !== profilePubkey) {
			resetProfileEditor();
			initializedEditorForPubkey = profilePubkey;
		}
	});

	$effect(() => {
		if (!startChatAfterLogin || !$activeAccount || isSelf || startingChat) {
			return;
		}
		// Wait for the key-package listing instead of consuming the flag into a
		// silent no-op: handleStartChat only runs once it can start (or report why
		// it can't).
		if (keyPackagesQuery.isPending) {
			return;
		}

		startChatAfterLogin = false;
		void handleStartChat();
	});

	function getGroupHref(groupId: string) {
		return resolve('/chat/[id]', { id: groupRouteId(groupId) });
	}

	function resetProfileEditor() {
		profileName = $profile?.name ?? '';
		profileDisplayName = $profile?.display_name ?? '';
		profileAbout = $profile?.about ?? '';
		profilePicture = $profile?.picture ?? '';
		profileBanner = $profile?.banner ?? '';
		profileNip05 = $profile?.nip05 ?? '';
		profileWebsite = $profile?.website ?? '';
		profileRelayList = profilePublishRelays.join('\n');
		profileError = '';
	}

	function parseRelayList(value: string): string[] {
		return [
			...new Set(
				value
					.split(/\r?\n/)
					.map((entry) => entry.trim())
					.filter(Boolean)
			)
		];
	}

	const enteredProfileRelayCount = $derived.by(() => parseRelayList(profileRelayList).length);

	const profileDirty = $derived.by(
		() =>
			profileName !== ($profile?.name ?? '') ||
			profileDisplayName !== ($profile?.display_name ?? '') ||
			profileAbout !== ($profile?.about ?? '') ||
			profilePicture !== ($profile?.picture ?? '') ||
			profileBanner !== ($profile?.banner ?? '') ||
			profileNip05 !== ($profile?.nip05 ?? '') ||
			profileWebsite !== ($profile?.website ?? '') ||
			profileRelayList !== profilePublishRelays.join('\n')
	);

	function startEditingProfile() {
		resetProfileEditor();
		editingProfile = true;
	}

	function cancelEditingProfile() {
		resetProfileEditor();
		editingProfile = false;
	}

	async function saveProfile(event: Event) {
		event.preventDefault();
		if (!$activeAccount) return;

		submittingProfile = true;
		profileError = '';

		try {
			const content = JSON.stringify({
				name: profileName.trim() || undefined,
				display_name: profileDisplayName.trim() || undefined,
				about: profileAbout.trim() || undefined,
				picture: profilePicture.trim() || undefined,
				banner: profileBanner.trim() || undefined,
				nip05: profileNip05.trim() || undefined,
				website: profileWebsite.trim() || undefined,
				bot: isBotProfile($profile) || undefined
			});

			const unsignedEvent = {
				kind: Metadata,
				created_at: Math.floor(Date.now() / 1000),
				tags: [],
				content,
				pubkey: $activeAccount.pubkey
			};

			const signer = (
				$activeAccount as {
					signer?: {
						signEvent?: (
							event: typeof unsignedEvent
						) => Promise<typeof unsignedEvent & { id: string; sig: string }>;
					};
				}
			).signer;

			if (!signer?.signEvent) {
				throw new Error('Active account signer does not support metadata signing');
			}

			const nextEvent = await signer.signEvent(unsignedEvent);

			let relays = parseRelayList(profileRelayList) || metadataRelays;
			if (relays.length === 0) {
				relays = metadataRelays;
			}

			for (const relay of relays) {
				await relayPool.relay(relay).publish(nextEvent);
			}

			eventStore.add(nextEvent);
			editingProfile = false;
		} catch (error) {
			profileError = error instanceof Error ? error.message : 'Failed to save profile metadata';
		} finally {
			submittingProfile = false;
		}
	}

	async function cleanAndLogout() {
		logoutCleaning = true;
		try {
			await cleanupActiveAccountChatData();
			logout();
			await goto(resolve('/chat'));
		} finally {
			logoutCleaning = false;
		}
	}

	async function handleStartChat() {
		if (isSelf || !profilePubkey) return;

		if (!$activeAccount) {
			startChatAfterLogin = true;
			dialogState.dialogId = DIALOG_IDS.LOGIN;
			return;
		}

		if (!profileKeyPackage) {
			startChatError =
				availableKeyPackagesError || 'This person has no key package on this coordinator yet.';
			return;
		}

		try {
			startingChat = true;
			startChatError = '';

			const coordinatorKey = profileKeyPackage.coordinatorKey;

			if (!defaultCoordinator || defaultCoordinator.pubkey !== coordinatorKey) {
				// No label: keeps any existing user label; only the seeded default
				// coordinator gets a name, matching first-run seeding.
				upsertChatCoordinator({
					pubkey: coordinatorKey,
					label:
						coordinatorKey === DEFAULT_CHAT_COORDINATOR_PUBKEY ? 'Default coordinator' : undefined
				});
			}

			const groupId = await startChatWithKeyPackageAction({
				kp_ref: profileKeyPackage.kp_ref,
				coordinatorKey,
				pk: profileKeyPackage.pk
			});
			await goto(resolve('/chat/[id]', { id: groupRouteId(groupId) }));
		} catch (error) {
			startChatError = error instanceof Error ? error.message : 'Failed to start chat';
		} finally {
			startingChat = false;
		}
	}
</script>

<svelte:head>
	<title>{(resolveProfileName($profile, profilePubkey) ?? 'Profile') + ' | Cordn'}</title>
	<meta name="description" content="Cordn profile page with shared local groups." />
</svelte:head>

<div class="flex h-full min-h-0 flex-col bg-background text-foreground">
	<header class="border-b border-border bg-background/95 px-4 pt-safe pb-3 backdrop-blur md:px-6">
		<div class="flex items-center justify-between gap-4">
			<div class="flex min-w-0 items-center gap-3">
				<ChatMobileSidebarButton />
				<div
					class="flex h-10 w-10 items-center justify-center rounded-xl border border-border bg-card"
				>
					<UserRound class="size-4" />
				</div>
				<div class="min-w-0">
					<p class="text-xs tracking-[0.2em] text-muted-foreground uppercase">Profile</p>
					<h1 class="truncate text-lg font-semibold tracking-tight">
						{isSelf ? 'Your profile' : 'User profile'}
					</h1>
				</div>
			</div>

			<Button href={resolve('/chat')} variant="outline" class="hidden md:inline-flex">
				<ArrowLeft class="mr-2 size-4" />
				Back to chat
			</Button>
		</div>
	</header>

	<div class="flex-1 overflow-y-auto px-4 py-6 md:px-6 md:py-8">
		<div class="mx-auto flex max-w-5xl flex-col gap-6">
			<div class="hidden">
				<AccountLoginDialog context="After you sign in, we'll start the chat." />
			</div>

			{#if profileIdentifierError}
				<Card.Root>
					<Card.Header>
						<Card.Title>Invalid profile identifier</Card.Title>
						<Card.Description>This profile link could not be resolved.</Card.Description>
					</Card.Header>
					<Card.Content>
						<div class="space-y-4">
							<p
								class="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
							>
								{profileIdentifierError}
							</p>
							<p class="text-sm text-muted-foreground">
								Use a hex pubkey, npub, nprofile, NIP-05 address (user@domain), or a cordn.net
								shortname.
							</p>
						</div>
					</Card.Content>
				</Card.Root>
			{:else if resolvingProfileIdentifier}
				<Card.Root>
					<Card.Content>
						<div class="flex items-center gap-3 py-6 text-sm text-muted-foreground">
							<Spinner class="size-4" />
							Resolving profile…
						</div>
					</Card.Content>
				</Card.Root>
			{:else}
				<Card.Root>
					<Card.Header>
						<div class="flex flex-wrap items-start justify-between gap-3">
							<div>
								<Card.Title>{isSelf ? 'Identity' : 'Profile overview'}</Card.Title>
							</div>

							{#if isSelf}
								<div class="flex flex-wrap gap-2">
									<Button type="button" variant="outline" onclick={startEditingProfile}>
										<Pencil class="mr-2 size-4" />
										Edit profile
									</Button>
									<Button type="button" variant="outline" onclick={logout}>
										<LogOut class="mr-2 size-4" />
										Log out
									</Button>
									<Button
										type="button"
										variant="ghost"
										onclick={cleanAndLogout}
										disabled={logoutCleaning}
									>
										{logoutCleaning ? 'Cleaning…' : 'Log out and clean data'}
									</Button>
								</div>
							{:else if $activeAccount && !editingPetname}
								<!-- Same affordance as "Edit profile", one step smaller: your own label
								     for somebody else never leaves this device. -->
								<Button type="button" variant="outline" onclick={() => (editingPetname = true)}>
									<Pencil class="mr-2 size-4" />
									{getChatPetname(profilePubkey) ? 'Edit petname' : 'Add petname'}
								</Button>
							{/if}
						</div>
					</Card.Header>
					<Card.Content>
						{#if isSelf && editingProfile}
							<form class="space-y-4" onsubmit={saveProfile}>
								<InputGroup.Root>
									<InputGroup.Input bind:value={profileName} placeholder="Name" />
									<InputGroup.Addon>
										<InputGroup.Text>Name</InputGroup.Text>
									</InputGroup.Addon>
								</InputGroup.Root>

								<InputGroup.Root>
									<InputGroup.Input bind:value={profileDisplayName} placeholder="Display name" />
									<InputGroup.Addon>
										<InputGroup.Text>Display</InputGroup.Text>
									</InputGroup.Addon>
								</InputGroup.Root>

								<InputGroup.Root>
									<InputGroup.Input
										bind:value={profilePicture}
										placeholder="https://example.com/avatar.png"
									/>
									<InputGroup.Addon>
										<InputGroup.Text>Picture</InputGroup.Text>
									</InputGroup.Addon>
								</InputGroup.Root>

								<InputGroup.Root>
									<InputGroup.Input
										bind:value={profileBanner}
										placeholder="https://example.com/banner.png"
									/>
									<InputGroup.Addon>
										<InputGroup.Text>Banner</InputGroup.Text>
									</InputGroup.Addon>
								</InputGroup.Root>

								<InputGroup.Root>
									<InputGroup.Input bind:value={profileNip05} placeholder="name@example.com" />
									<InputGroup.Addon>
										<InputGroup.Text>NIP-05</InputGroup.Text>
									</InputGroup.Addon>
								</InputGroup.Root>

								<InputGroup.Root>
									<InputGroup.Input bind:value={profileWebsite} placeholder="https://example.com" />
									<InputGroup.Addon>
										<InputGroup.Text>Website</InputGroup.Text>
									</InputGroup.Addon>
								</InputGroup.Root>

								<InputGroup.Root>
									<InputGroup.Textarea
										bind:value={profileAbout}
										placeholder="Tell people about yourself"
										class="min-h-28"
									/>
									<InputGroup.Addon align="block-start">
										<InputGroup.Text>About</InputGroup.Text>
									</InputGroup.Addon>
								</InputGroup.Root>

								<InputGroup.Root>
									<InputGroup.Textarea
										bind:value={profileRelayList}
										placeholder=""
										class="min-h-24"
									/>
									<InputGroup.Addon align="block-start">
										<InputGroup.Text>Relays</InputGroup.Text>
									</InputGroup.Addon>
								</InputGroup.Root>

								<div class="rounded-xl bg-muted/40 p-3 text-sm text-muted-foreground">
									<p>
										Publishing to {enteredProfileRelayCount} relay{enteredProfileRelayCount === 1
											? ''
											: 's'}.
									</p>
									<p class="mt-1 text-xs">
										{#if loadedProfileRelays.length > 0}
											Loaded from the profile 10002 relay list event and used for metadata
											publishing.
										{:else}
											No profile 10002 relay list was found yet. Add user relays before saving.
										{/if}
									</p>
								</div>

								{#if profileError}
									<div
										class="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
									>
										{profileError}
									</div>
								{/if}

								<div class="flex flex-wrap justify-end gap-2">
									<Button type="button" variant="ghost" onclick={cancelEditingProfile}
										>Cancel</Button
									>
									<Button type="submit" disabled={submittingProfile || !profileDirty}>
										{#if submittingProfile}
											<Spinner class="mr-2 size-4" />
										{:else}
											<Save class="mr-2 size-4" />
										{/if}
										{submittingProfile ? 'Saving…' : 'Save profile'}
									</Button>
								</div>
							</form>
						{:else if editingPetname && $activeAccount}
							<PetnameEditor pubkey={profilePubkey} onClose={() => (editingPetname = false)} />
						{:else}
							<div class="flex w-full flex-col items-center gap-3">
								<ProfileCard pubkey={profilePubkey} mode="extended" />
								<div class="flex w-full max-w-sm flex-col items-stretch gap-2">
									<Button
										type="button"
										onclick={handleStartChat}
										disabled={startChatDisabled || startingChat}
									>
										{#if startingChat || checkingAvailability}
											<Spinner class="mr-2 size-4" />
										{:else}
											<MessageCirclePlus class="mr-2 size-4" />
										{/if}
										{startingChat
											? 'Starting chat…'
											: checkingAvailability
												? 'Checking availability…'
												: 'Start chat'}
									</Button>
									{#if coordinatorError}
										<p class="text-sm text-destructive">{coordinatorError}</p>
									{:else if startChatError}
										<p class="text-sm text-destructive">{startChatError}</p>
									{:else if availableKeyPackagesError}
										<p class="text-sm text-destructive">{availableKeyPackagesError}</p>
										<Button variant="outline" onclick={retryKeyPackages}>Retry</Button>
									{:else if $activeAccount && !loadingAvailableKeyPackages && !profileKeyPackage}
										<p class="text-sm text-muted-foreground">
											This person has no key package on this coordinator yet.
										</p>
									{/if}
								</div>
							</div>
						{/if}
					</Card.Content>
				</Card.Root>
				{#if sharedGroups.length}
					<Card.Root>
						<Card.Header>
							<Card.Title>Groups in common</Card.Title>
							<Card.Description>
								{#if isSelf}
									Your local groups on this device.
								{:else}
									Local groups where this profile appears in the current membership list.
								{/if}
							</Card.Description>
						</Card.Header>
						<Card.Content>
							<div class="space-y-3">
								<div class="rounded-2xl border border-border bg-card/40 px-4 py-4">
									<p class="text-xs tracking-[0.2em] text-muted-foreground uppercase">
										{displayName}
									</p>
									<p class="text-2xl font-semibold tracking-tight">{sharedGroupCount}</p>
									<p class="text-sm text-muted-foreground">
										{sharedGroupCount === 1 ? 'Shared local group' : 'Shared local groups'}
									</p>
								</div>

								{#each sharedGroups as group (group.id)}
									<ChatGroupListItem
										{group}
										href={getGroupHref(group.id)}
										preview={group.metadata?.description || 'Coordinator-assisted messaging'}
										profileHints={sharedGroupProfileHints}
									/>
								{/each}
							</div>
						</Card.Content>
					</Card.Root>
				{/if}
			{/if}
		</div>
	</div>
</div>
