<script lang="ts">
	import { untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { groupRouteId } from '$lib/services/chatGroupLinks.svelte';
	import ChatMobileSidebarButton from '$lib/components/chat/ChatMobileSidebarButton.svelte';
	import ChatPubkeyMultiSelect from '$lib/components/chat/ChatPubkeyMultiSelect.svelte';
	import { createQuery } from '@tanstack/svelte-query';
	import {
		availableKeyPackagesQueryOptions,
		type AvailableKeyPackageWithCoordinator
	} from '$lib/queries/chatKeyPackageQueries';
	import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
	import * as Collapsible from '$lib/components/ui/collapsible';
	import * as InputGroup from '$lib/components/ui/input-group';
	import { Button } from '$lib/components/ui/button';
	import { Spinner } from '$lib/components/ui/spinner';
	import { activeAccount } from '$lib/services/accountManager.svelte';
	import {
		getDefaultChatCoordinator,
		getChatCoordinator,
		getCoordinatorColor,
		getCoordinatorLabel,
		listChatCoordinators,
		upsertChatCoordinator
	} from '$lib/services/chatCoordinators.svelte';
	import { listChatKeyPackages } from '$lib/services/chatKeyPackages.svelte';
	import { createChatGroup, inviteChatGroupMembers } from '$lib/services/chatGroups.svelte';
	import { errorMessage, safeNormalizePubKey } from '$lib/utils';
	import { MIN_PEOPLE_SEARCH_LENGTH, PEOPLE_SEARCH_RELAYS } from '$lib/chat/peopleSearch';
	import {
		mergeMemberOptions,
		retainSelectedMemberOptions,
		type GroupMemberOption
	} from '$lib/chat/groupMemberSelection';
	import { searchReachablePeople } from '$lib/services/chatPeopleSearch';
	import { DEFAULT_COORDINATOR_PAGE_LIMIT } from '$lib/services/coordinatorPagination';
	import { toast } from 'svelte-sonner';
	import AccountLoginDialog from '$lib/components/AccountLoginDialog.svelte';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import KeyRound from '@lucide/svelte/icons/key-round';
	import Plus from '@lucide/svelte/icons/plus';
	import Info from '@lucide/svelte/icons/info';
	import { isHexKey } from 'applesauce-core/helpers';

	let name = $state('');
	let description = $state('');
	let icon = $state('');
	let imageUrl = $state('');
	// Seed from ?coordinator= (the "Create group" buttons on coordinator cards
	// and the detail page), else the flagged default. One-shot at mount — a
	// reactive seed would clobber manual edits.
	function resolveInitialCoordinatorKey() {
		const fromUrl = safeNormalizePubKey(page.url.searchParams.get('coordinator') ?? '');
		if (fromUrl) return fromUrl;
		return getDefaultChatCoordinator()?.pubkey ?? listChatCoordinators()[0]?.pubkey ?? '';
	}
	let coordinatorKey = $state(resolveInitialCoordinatorKey());
	let selectedKeyPackageRef = $state('');
	let selectedMemberPubkeys = $state<string[]>([]);
	let selectedAdminPubkeys = $state<string[]>([]);
	let advancedOpen = $state(false);
	let loading = $state(false);
	let error = $state('');
	let peopleSearch = $state('');
	let peopleSearching = $state(false);
	let peopleSearchError = $state('');
	let peopleSearchHits = $state<AvailableKeyPackageWithCoordinator[]>([]);
	let peopleSearchRanFor = $state('');
	let peopleSearchRequest = 0;
	let selectedMemberOptions = $state<Record<string, GroupMemberOption>>({});
	const peopleSearchHosts = PEOPLE_SEARCH_RELAYS.map((relay) => new URL(relay).host).join(', ');
	const coordinators = $derived.by(() => listChatCoordinators());
	// Match the selected pubkey against stored coordinators so the field can show
	// the friendly label + color dot (like the sidebar) instead of the raw hex.
	const selectedCoordinator = $derived(
		isHexKey(coordinatorKey.trim()) ? getChatCoordinator(coordinatorKey) : undefined
	);
	// Resolve through getCoordinatorLabel so a saved coordinator with the
	// auto-default label falls back to the server-announced name, matching the
	// sidebar/detail pages. While typing an unsaved pubkey, keep the raw value.
	const coordinatorDisplay = $derived(
		selectedCoordinator ? getCoordinatorLabel(coordinatorKey) : coordinatorKey
	);

	function onCoordinatorInput(event: Event) {
		coordinatorKey = (event.currentTarget as HTMLInputElement).value;
	}
	const availableKeyPackages = $derived.by(() => listChatKeyPackages($activeAccount?.pubkey));
	const querySafeCoordinatorKey = $derived.by(() => {
		const pubkey = coordinatorKey.trim();
		return pubkey && /^[0-9a-f]{64}$/i.test(pubkey) ? pubkey : undefined;
	});
	// Remote key packages for the selected coordinator, via the shared Svelte
	// Query cache — same source as the Start-chat directory and the ChatHeader
	// invite dropdown (AGENTS.md). Tightening `enabled` to require a valid
	// single coordinator prevents falling through to “fetch all coordinators”.
	// One bounded page per coordinator, same as the directory; the network search
	// below finds people outside that page by name.
	const coordinatorKeyPackagesQuery = createQuery(() => {
		const coordinatorKey = querySafeCoordinatorKey;
		const base = availableKeyPackagesQueryOptions(
			$activeAccount?.pubkey ?? '',
			coordinatorKey,
			undefined,
			DEFAULT_COORDINATOR_PAGE_LIMIT
		);
		return { ...base, enabled: base.enabled && coordinatorKey !== undefined };
	});
	const baseCoordinatorMemberOptions = $derived.by((): GroupMemberOption[] => {
		if (!querySafeCoordinatorKey) return [];
		const entries = [...(coordinatorKeyPackagesQuery.data ?? []), ...peopleSearchHits]
			.filter((entry) => entry.pk !== $activeAccount?.pubkey)
			.map((entry) => ({
				pubkey: entry.pk,
				description: `${entry.last_resort ? 'Last resort' : 'Standard'} · ${entry.kp_ref}`
			}));

		return Array.from(new Map(entries.map((entry) => [entry.pubkey, entry])).values());
	});
	// Selections survive a new search even when its results no longer include them.
	const coordinatorMemberOptions = $derived(
		mergeMemberOptions(baseCoordinatorMemberOptions, selectedMemberOptions)
	);
	$effect(() => {
		const retained = untrack(() => selectedMemberOptions);
		selectedMemberOptions = retainSelectedMemberOptions(
			baseCoordinatorMemberOptions,
			selectedMemberPubkeys,
			retained
		);
	});
	// A changed query invalidates its results and status, but never the selections.
	$effect(() => {
		void peopleSearch;
		peopleSearchRequest += 1;
		peopleSearchHits = [];
		peopleSearchError = '';
		peopleSearchRanFor = '';
		peopleSearching = false;
	});
	// A coordinator or account change invalidates hits, selections and the search.
	$effect(() => {
		void querySafeCoordinatorKey;
		void $activeAccount?.pubkey;
		peopleSearch = '';
		peopleSearchRequest += 1;
		peopleSearchHits = [];
		peopleSearchError = '';
		peopleSearchRanFor = '';
		peopleSearching = false;
		selectedMemberOptions = {};
		selectedMemberPubkeys = [];
		selectedAdminPubkeys = [];
	});

	async function searchMembersOnNetwork(query: string) {
		const coordinatorKey = querySafeCoordinatorKey;
		if (!coordinatorKey || query.trim().length < MIN_PEOPLE_SEARCH_LENGTH || peopleSearching)
			return;
		const request = (peopleSearchRequest += 1);
		peopleSearching = true;
		peopleSearchError = '';
		peopleSearchHits = [];
		peopleSearchRanFor = '';
		try {
			const result = await searchReachablePeople({
				query,
				stablePubkey: $activeAccount?.pubkey ?? '',
				coordinatorKeys: [coordinatorKey],
				onHits: (entries) => {
					if (request !== peopleSearchRequest) return;
					peopleSearchHits = [...peopleSearchHits, ...entries];
				}
			});
			if (request !== peopleSearchRequest) return;
			peopleSearchError = result.searchError || result.coordinatorError;
			if (result.candidates > 0 || !result.searchError) peopleSearchRanFor = query.trim();
		} catch (searchError) {
			if (request === peopleSearchRequest) peopleSearchError = errorMessage(searchError);
		} finally {
			if (request === peopleSearchRequest) peopleSearching = false;
		}
	}
	const loadingCoordinatorMembers = $derived(
		querySafeCoordinatorKey !== undefined &&
			coordinatorKeyPackagesQuery.isFetching &&
			(coordinatorKeyPackagesQuery.data ?? []).length === 0
	);

	function samePubkeys(left: string[], right: string[]) {
		return left.length === right.length && left.every((value, index) => value === right[index]);
	}

	function selectCoordinator(pubkey: string) {
		coordinatorKey = pubkey;
	}

	function saveTypedCoordinator() {
		if (!coordinatorKey.trim()) return;
		upsertChatCoordinator({
			pubkey: coordinatorKey.trim()
		});
	}

	$effect(() => {
		const allowedPubkeys = new Set(coordinatorMemberOptions.map((entry) => entry.pubkey));
		const nextSelectedMembers = selectedMemberPubkeys.filter((pubkey) =>
			allowedPubkeys.has(pubkey)
		);
		const nextSelectedAdmins = selectedAdminPubkeys.filter(
			(pubkey) => nextSelectedMembers.includes(pubkey) && allowedPubkeys.has(pubkey)
		);

		if (!samePubkeys(selectedMemberPubkeys, nextSelectedMembers)) {
			selectedMemberPubkeys = nextSelectedMembers;
		}

		if (!samePubkeys(selectedAdminPubkeys, nextSelectedAdmins)) {
			selectedAdminPubkeys = nextSelectedAdmins;
		}
	});

	async function handleSubmit(event: Event) {
		event.preventDefault();
		if (!$activeAccount) {
			error = 'Log in before creating a group';
			return;
		}
		try {
			loading = true;
			error = '';
			const adminPubkeys = selectedAdminPubkeys.length
				? Array.from(new Set([$activeAccount.pubkey, ...selectedAdminPubkeys]))
				: [];
			const group = await createChatGroup({
				name,
				description,
				icon,
				imageUrl,
				coordinatorKey,
				keyPackageRef: selectedKeyPackageRef || undefined,
				adminPubkeys
			});
			// Single batch invite: one Commit + one Welcome for every member
			// (RFC 9420 §12.4). Unreachable members are reported via toast and the
			// group is still created, same UX as the per-member loop this replaced.
			const { failures } = await inviteChatGroupMembers({
				groupId: group.id,
				targets: selectedMemberPubkeys.map((pubkey) => ({
					identifier: pubkey,
					expectedStablePubkey: pubkey
				}))
			});
			if (failures.length) {
				toast.error(
					`Group created, but ${failures.length} of ${selectedMemberPubkeys.length} invite${
						failures.length === 1 ? '' : 's'
					} failed. Make sure each member has published a key package on this coordinator, then add them from the group's info page.`
				);
			}
			await goto(resolve('/chat/[id]', { id: groupRouteId(group.id) }));
		} catch (err) {
			error = err instanceof Error ? err.message : 'Failed to create group';
		} finally {
			loading = false;
		}
	}
</script>

<svelte:head>
	<meta name="description" content="Create a new Cordn group." />
</svelte:head>

<div class="flex h-full min-h-0 flex-col bg-background text-foreground">
	<header class="border-b border-border bg-background/95 px-4 py-3 backdrop-blur md:px-6">
		<div class="flex items-center gap-3">
			<ChatMobileSidebarButton />
			<div
				class="flex h-10 w-10 items-center justify-center rounded-xl border border-border bg-card"
			>
				<Plus class="size-4" />
			</div>
			<div class="min-w-0">
				<h1 class="text-lg font-semibold tracking-tight">Create group</h1>
				<p class="truncate text-sm text-muted-foreground">
					Your messages are end-to-end encrypted.
				</p>
			</div>
		</div>
	</header>

	<div class="flex-1 overflow-y-auto px-4 py-6 md:px-6 md:py-8">
		<div class="mx-auto max-w-2xl rounded-2xl border border-border bg-card p-6 shadow-sm">
			{#if !$activeAccount}
				<div class="space-y-4">
					<p class="text-sm text-muted-foreground">
						Log in first so the group can be created with your Nostr identity.
					</p>
					<AccountLoginDialog />
				</div>
			{:else}
				<form class="space-y-5" onsubmit={handleSubmit}>
					<InputGroup.Root>
						<InputGroup.Input bind:value={name} placeholder="Group name" />
						<InputGroup.Addon>
							<InputGroup.Text>Name</InputGroup.Text>
						</InputGroup.Addon>
					</InputGroup.Root>

					<div class="grid gap-5 sm:grid-cols-2">
						<InputGroup.Root>
							<InputGroup.Input bind:value={icon} placeholder="🪢" />
							<InputGroup.Addon>
								<InputGroup.Text>Icon</InputGroup.Text>
							</InputGroup.Addon>
						</InputGroup.Root>

						<InputGroup.Root>
							<InputGroup.Input bind:value={imageUrl} placeholder="https://example.com/group.png" />
							<InputGroup.Addon>
								<InputGroup.Text>Image</InputGroup.Text>
							</InputGroup.Addon>
						</InputGroup.Root>
					</div>

					<InputGroup.Root>
						<InputGroup.Textarea
							bind:value={description}
							placeholder="Describe the group"
							class="min-h-28"
						/>
						<InputGroup.Addon align="block-start">
							<InputGroup.Text>Description</InputGroup.Text>
						</InputGroup.Addon>
					</InputGroup.Root>

					<div class="space-y-5">
						<ChatPubkeyMultiSelect
							bind:search={peopleSearch}
							label="Members"
							helperText="Only people reachable on the hosting coordinator are listed. Search the network to find people beyond the latest loaded page."
							placeholder="Search available members…"
							emptyLabel={coordinatorKey.trim()
								? loadingCoordinatorMembers
									? 'Loading available members…'
									: peopleSearching
										? 'Searching the network…'
										: 'No matching people loaded. Try Search network.'
								: 'Select a coordinator to see available members.'}
							options={coordinatorMemberOptions}
							bind:selectedPubkeys={selectedMemberPubkeys}
							onSearchNetwork={searchMembersOnNetwork}
							networkSearching={peopleSearching}
							networkSearchDisabled={!querySafeCoordinatorKey}
						/>
						{#if peopleSearchError}
							<p class="text-sm text-destructive">{peopleSearchError}</p>
						{:else if peopleSearchRanFor && peopleSearchHits.length === 0}
							<p class="text-xs text-muted-foreground">
								No one found on {peopleSearchHosts} is reachable on this coordinator.
							</p>
						{/if}

						<ChatPubkeyMultiSelect
							label="Admins"
							helperText="Pick admins from the selected members. If you choose any admins, your active account is also included automatically. Leave empty to keep the group egalitarian."
							placeholder="Search selected members…"
							emptyLabel="Select members first to choose admins."
							options={coordinatorMemberOptions.filter((option) =>
								selectedMemberPubkeys.includes(option.pubkey)
							)}
							bind:selectedPubkeys={selectedAdminPubkeys}
						/>
					</div>

					<Collapsible.Root bind:open={advancedOpen}>
						<Collapsible.Trigger>
							{#snippet child({ props })}
								<button
									{...props}
									type="button"
									class="flex w-full items-center justify-between gap-3 rounded-2xl border border-border px-4 py-3 text-left font-medium transition-colors hover:bg-muted/30"
								>
									<span class="flex min-w-0 items-center gap-2">
										{#if selectedCoordinator}
											<span
												class="size-2.5 shrink-0 rounded-full border border-border"
												style={`background-color: ${getCoordinatorColor(selectedCoordinator)};`}
												aria-hidden="true"
											></span>
										{/if}
										<span class="truncate">Hosting on {coordinatorDisplay || 'no coordinator'}</span
										>
									</span>
									<span class="shrink-0 text-sm font-normal text-muted-foreground">
										{advancedOpen ? 'Hide' : 'Change'}
										<ChevronDown
											class="ml-1 inline size-4 align-[-3px] transition-transform [[data-state=open]_&]:rotate-180"
										/>
									</span>
								</button>
							{/snippet}
						</Collapsible.Trigger>
						<Collapsible.Content>
							<div class="mt-4 space-y-5">
								<InputGroup.Root>
									<InputGroup.Input
										value={coordinatorDisplay}
										oninput={onCoordinatorInput}
										readonly={!!selectedCoordinator}
										placeholder="64-char coordinator pubkey"
										class={selectedCoordinator ? '' : 'font-mono'}
									/>
									<InputGroup.Addon>
										<InputGroup.Text>Coordinator</InputGroup.Text>
									</InputGroup.Addon>
									<InputGroup.Addon align="inline-end">
										<DropdownMenu.Root>
											<DropdownMenu.Trigger>
												{#snippet child({ props })}
													<InputGroup.Button {...props} variant="ghost" class="!pe-1.5 text-xs">
														Use saved <ChevronDown class="size-3" />
													</InputGroup.Button>
												{/snippet}
											</DropdownMenu.Trigger>
											<DropdownMenu.Content align="end">
												{#if coordinators.length === 0}
													<DropdownMenu.Item disabled>No saved coordinators</DropdownMenu.Item>
												{:else}
													{#each coordinators as coordinator (coordinator.pubkey)}
														<DropdownMenu.Item
															onSelect={() => selectCoordinator(coordinator.pubkey)}
														>
															<span
																class="size-2.5 shrink-0 rounded-full border border-border"
																style={`background-color: ${getCoordinatorColor(coordinator)};`}
																aria-hidden="true"
															></span>
															{getCoordinatorLabel(coordinator.pubkey)}
														</DropdownMenu.Item>
													{/each}
												{/if}
												{#if coordinatorKey.trim() && !selectedCoordinator}
													<DropdownMenu.Item onSelect={saveTypedCoordinator}
														>Save current value</DropdownMenu.Item
													>
												{/if}
												<DropdownMenu.Item onSelect={() => selectCoordinator('')}
													>Clear</DropdownMenu.Item
												>
											</DropdownMenu.Content>
										</DropdownMenu.Root>
									</InputGroup.Addon>
									<InputGroup.Addon align="inline-end">
										<Info class="size-4 text-muted-foreground" />
									</InputGroup.Addon>
								</InputGroup.Root>

								<InputGroup.Root>
									<InputGroup.Input
										value={selectedKeyPackageRef
											? availableKeyPackages.find(
													(entry) => entry.keyPackageRef === selectedKeyPackageRef
												)?.label || selectedKeyPackageRef
											: 'Generate a new key package'}
										readonly
										placeholder="Select an existing key package or generate a new one"
									/>
									<InputGroup.Addon>
										<InputGroup.Text>Key package</InputGroup.Text>
									</InputGroup.Addon>
									<InputGroup.Addon align="inline-end">
										<DropdownMenu.Root>
											<DropdownMenu.Trigger>
												{#snippet child({ props })}
													<InputGroup.Button {...props} variant="ghost" class="!pe-1.5 text-xs">
														Choose <ChevronDown class="size-3" />
													</InputGroup.Button>
												{/snippet}
											</DropdownMenu.Trigger>
											<DropdownMenu.Content align="end">
												<DropdownMenu.Item onSelect={() => (selectedKeyPackageRef = '')}>
													Generate new key package
												</DropdownMenu.Item>
												{#each availableKeyPackages as keyPackage (keyPackage.keyPackageRef)}
													<DropdownMenu.Item
														onSelect={() => (selectedKeyPackageRef = keyPackage.keyPackageRef)}
													>
														{keyPackage.label}
													</DropdownMenu.Item>
												{/each}
											</DropdownMenu.Content>
										</DropdownMenu.Root>
									</InputGroup.Addon>
									<InputGroup.Addon align="inline-end">
										<KeyRound class="size-4 text-muted-foreground" />
									</InputGroup.Addon>
								</InputGroup.Root>
							</div>
						</Collapsible.Content>
					</Collapsible.Root>

					{#if error}
						<p class="text-sm text-destructive">{error}</p>
					{/if}

					<div class="flex justify-end">
						<Button type="submit" disabled={loading || !name.trim() || !coordinatorKey.trim()}>
							{#if loading}
								<Spinner class="mr-2 size-4" />
							{/if}
							{loading ? 'Creating…' : 'Create group'}
						</Button>
					</div>
				</form>
			{/if}
		</div>
	</div>
</div>
