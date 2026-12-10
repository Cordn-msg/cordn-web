<script lang="ts">
	import { SvelteSet } from 'svelte/reactivity';
	import VirtualKeyPackageList from '$lib/components/chat/VirtualKeyPackageList.svelte';
	import {
		dedupeKeyPackageRows,
		matchesKeyPackageSearch
	} from '$lib/components/chat/keyPackageSearch';
	import { mergeKeyPackagesPerPubkey } from '$lib/components/chat/keyPackageDirectory';
	import { Input } from '$lib/components/ui/input';
	import { Spinner } from '$lib/components/ui/spinner';
	import * as Collapsible from '$lib/components/ui/collapsible';
	import { Button } from '$lib/components/ui/button';
	import { activeAccount } from '$lib/services/accountManager.svelte';
	import {
		availableKeyPackagesQueryOptions,
		type AvailableKeyPackageWithCoordinator
	} from '$lib/queries/chatKeyPackageQueries';
	import { MIN_PEOPLE_SEARCH_LENGTH, PEOPLE_SEARCH_RELAYS } from '$lib/chat/peopleSearch';
	import { searchReachablePeople } from '$lib/services/chatPeopleSearch';
	import { DEFAULT_COORDINATOR_PAGE_LIMIT } from '$lib/services/coordinatorPagination';
	import { createQueries } from '@tanstack/svelte-query';
	import { useProfileHints } from '$lib/services/useProfileHints.svelte';
	import { metadataRelays } from '$lib/services/relay-pool';
	import {
		getChatCoordinator,
		getCoordinatorColor,
		getCoordinatorLabel,
		listKnownCoordinatorKeys
	} from '$lib/services/chatCoordinators.svelte';
	import { areStringArraysEqual, cn, errorMessage, normalizePubKey } from '$lib/utils';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import Filter from '@lucide/svelte/icons/filter';
	import Search from '@lucide/svelte/icons/search';

	type Props = {
		onStartChat: (entry: AvailableKeyPackageWithCoordinator) => void | Promise<void>;
		startingRef?: string;
		/** Include the active account's own packages (shown with a "You" badge). */
		includeSelf?: boolean;
		/** Show the "Showing N key packages" count line. */
		showCount?: boolean;
		/** Show the collapsible coordinator filter pills. */
		showCoordinatorFilter?: boolean;
		/** Restrict the directory to one coordinator (e.g. group invites). */
		coordinatorKey?: string;
		/** Pubkeys hidden from the list (e.g. existing group members). */
		excludePubkeys?: string[];
		/** Row action label ("Start chat", "Invite", …). */
		actionLabel?: string;
		maxHeightClass?: string;
		emptyMessage?: string;
	};

	let {
		onStartChat,
		startingRef = '',
		includeSelf = false,
		showCount = false,
		showCoordinatorFilter = false,
		coordinatorKey = undefined,
		excludePubkeys = [],
		actionLabel = 'Start chat',
		maxHeightClass = 'max-h-[24rem]',
		emptyMessage = 'No public key packages found yet.'
	}: Props = $props();

	let search = $state('');
	let coordinatorFilter = $state<string>('all');
	let filterOpen = $state(false);
	let visibleKeyPackageIds = $state<string[]>([]);
	let networkSearching = $state(false);
	let networkError = $state('');
	let networkHits = $state<AvailableKeyPackageWithCoordinator[]>([]);
	let networkRanFor = $state('');
	let networkFailures = $state<string[]>([]);
	let networkCheckedCount = $state(0);
	let networkRequest = 0;
	const networkHosts = PEOPLE_SEARCH_RELAYS.map((relay) => new URL(relay).host).join(', ');

	const activePubkey = $derived($activeAccount ? normalizePubKey($activeAccount.pubkey) : '');
	// Per-coordinator queries (AGENTS.md): every coordinator resolves
	// independently and the list below is a derived merge — a faulty
	// coordinator is a leg that contributes nothing, never a gate.
	const directoryCoordinatorKeys = $derived.by(() =>
		coordinatorKey ? [normalizePubKey(coordinatorKey)] : [...new Set(listKnownCoordinatorKeys())]
	);
	// One bounded page per coordinator on open: the directory stays useful
	// without draining every continuation, and a full roster stays one explicit
	// refresh away on the key-packages config page.
	const availableKeyPackagesQueries = createQueries(() => ({
		queries: directoryCoordinatorKeys.map((key) =>
			availableKeyPackagesQueryOptions(
				$activeAccount?.pubkey ?? '',
				key,
				undefined,
				DEFAULT_COORDINATOR_PAGE_LIMIT
			)
		)
	}));
	const remoteKeyPackages = $derived(
		availableKeyPackagesQueries.flatMap((query) => query.data ?? []).sort((a, b) => b.at - a.at)
	);
	const isFetchingKeyPackages = $derived(
		availableKeyPackagesQueries.some((query) => query.isFetching)
	);
	// Name the failing coordinator — a raw "Request timed out" with several
	// coordinators configured says nothing about which one is at fault.
	const keyPackagesErrorMessage = $derived.by(() => {
		for (let i = 0; i < availableKeyPackagesQueries.length; i += 1) {
			const error = availableKeyPackagesQueries[i].error;
			if (error) {
				return `${getCoordinatorLabel(directoryCoordinatorKeys[i])}: ${errorMessage(error)}`;
			}
		}
		return undefined;
	});

	// Dialog lists others only (people you can start a chat with); the chat home
	// directory includes your own packages with a "You" badge. Normalized compare
	// so an uppercase/npub active pubkey never leaks your own card into "Start chat".
	const excludedPubkeys = $derived(new Set((excludePubkeys ?? []).map(normalizePubKey)));
	const scopedKeyPackages = $derived(
		remoteKeyPackages.filter((entry) => {
			const pk = normalizePubKey(entry.pk);
			if (pk === activePubkey && !includeSelf) return false;
			if (excludedPubkeys.has(pk)) return false;
			return true;
		})
	);

	const filteredKeyPackages = $derived(
		scopedKeyPackages.filter(
			(entry) =>
				(coordinatorFilter === 'all' || entry.coordinatorKey === coordinatorFilter) &&
				matchesKeyPackageSearch({
					pubkey: entry.pk,
					keyPackageRef: entry.kp_ref,
					isLastResort: entry.last_resort,
					profileHints,
					search
				})
		)
	);
	// Network hits add people the bounded directory has not loaded: a name search
	// finds candidates, this coordinator's exact `search` then proves reachability.
	const directoryKeyPackages = $derived.by(() => {
		const extra = networkHits.filter(
			(entry) =>
				(coordinatorFilter === 'all' || entry.coordinatorKey === coordinatorFilter) &&
				!excludedPubkeys.has(normalizePubKey(entry.pk)) &&
				(includeSelf || normalizePubKey(entry.pk) !== activePubkey)
		);
		return dedupeKeyPackageRows([...filteredKeyPackages, ...extra]).sort((a, b) => b.at - a.at);
	});
	// Grouping is the last derived step: coordinator-filter, search and scope
	// filters stay package-level, so a person whose only hit on a coordinator
	// is the replicated last-resort still shows — once, as one row.
	const personRows = $derived(mergeKeyPackagesPerPubkey(directoryKeyPackages));
	const canSearchNetwork = $derived(search.trim().length >= MIN_PEOPLE_SEARCH_LENGTH);
	const networkRan = $derived(networkRanFor !== '' && networkRanFor === search.trim());

	// A changed query invalidates what the previous one found: stale names must
	// never linger under a different search, and a late response must not paint
	// over the newer one.
	$effect(() => {
		void search;
		networkRequest += 1;
		networkHits = [];
		networkError = '';
		networkRanFor = '';
		networkFailures = [];
		networkCheckedCount = 0;
		networkSearching = false;
	});

	async function searchNetwork() {
		const query = search.trim();
		if (!canSearchNetwork || networkSearching) return;
		const request = (networkRequest += 1);
		const coordinatorKeys = directoryCoordinatorKeys;
		networkSearching = true;
		networkError = '';
		networkHits = [];
		networkFailures = [];
		networkCheckedCount = coordinatorKeys.length;
		try {
			const result = await searchReachablePeople({
				query,
				stablePubkey: $activeAccount?.pubkey ?? '',
				coordinatorKeys,
				onHits: (entries) => {
					if (request !== networkRequest) return;
					networkHits = [...networkHits, ...entries];
				}
			});
			if (request !== networkRequest) return;
			networkFailures = result.failures;
			networkCheckedCount = result.checkedCount;
			// A partial coordinator failure is the amber note, not a red error.
			const allCoordinatorsFailed =
				result.checkedCount > 0 && result.failures.length === result.checkedCount;
			networkError = result.searchError || (allCoordinatorsFailed ? result.coordinatorError : '');
			// No candidates plus a relay failure proves nothing either way; every
			// other outcome is a completed check (possibly with coordinator gaps).
			if (result.candidates > 0 || !result.searchError) networkRanFor = query;
		} catch (error) {
			if (request === networkRequest) networkError = errorMessage(error);
		} finally {
			if (request === networkRequest) networkSearching = false;
		}
	}

	// ponytail: coordinators are derived from the actual data so the filter
	// only lists coordinators that currently expose key packages.
	const coordinatorFilterOptions = $derived.by(() => {
		const options: { pubkey: string; label: string; color: string }[] = [];
		for (const entry of [...remoteKeyPackages, ...networkHits]) {
			if (options.some((o) => o.pubkey === entry.coordinatorKey)) continue;
			const stored = getChatCoordinator(entry.coordinatorKey);
			options.push({
				pubkey: entry.coordinatorKey,
				label: getCoordinatorLabel(entry.coordinatorKey),
				color: getCoordinatorColor(stored ?? { pubkey: entry.coordinatorKey, color: undefined })
			});
		}
		return options;
	});

	const visibleKeyPackagePubkeys = $derived.by(() => {
		const ids = new SvelteSet(visibleKeyPackageIds);
		const pubkeys = new SvelteSet<string>();
		for (const row of personRows) {
			if (ids.has(row.pubkey)) pubkeys.add(row.representative.pk);
		}
		return [...pubkeys];
	});

	const profileHints = useProfileHints(
		() => {
			if (search) return remoteKeyPackages.map((kp) => kp.pk);
			return [...new Set(visibleKeyPackagePubkeys)];
		},
		{ relays: metadataRelays }
	);

	const ownFilteredKeyPackageCount = $derived(
		filteredKeyPackages.filter((entry) => normalizePubKey(entry.pk) === activePubkey).length
	);
	// "Showing" matters: the directory reads one bounded page per coordinator, so
	// these are the counts of what loaded, not of everyone reachable.
	const countLine = $derived(
		`Showing ${personRows.length} ${personRows.length === 1 ? 'person' : 'people'} · ${directoryKeyPackages.length} key package${directoryKeyPackages.length === 1 ? '' : 's'}`
	);
	const showCoordinatorBorder = $derived(showCoordinatorFilter && coordinatorFilter === 'all');

	const items = $derived(
		personRows.map((row) => {
			const isOwn = row.pubkey === activePubkey;
			const isStarting = row.entries.some((entry) => entry.kp_ref === startingRef);
			const coordinatorColor = getCoordinatorColor(
				getChatCoordinator(row.representative.coordinatorKey) ?? {
					pubkey: row.representative.coordinatorKey,
					color: undefined
				}
			);
			const packageLabel = `${row.packageCount} package${row.packageCount === 1 ? '' : 's'}`;
			return {
				id: row.pubkey,
				entry: row.representative,
				pubkey: row.representative.pk,
				badge: isOwn ? `You · ${packageLabel}` : packageLabel,
				actionLabel: isOwn ? undefined : isStarting ? `${actionLabel}…` : actionLabel,
				actionDisabled: isStarting,
				onAction: isOwn ? undefined : () => onStartChat(row.representative),
				className: showCoordinatorBorder ? 'border-l-4 bg-muted/20' : 'bg-muted/20',
				style: showCoordinatorBorder ? `border-left-color: ${coordinatorColor};` : undefined
			};
		})
	);

	function coordinatorPillClass(active: boolean) {
		return cn(
			'inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition-colors',
			active
				? 'border-primary bg-primary/10 text-foreground'
				: 'border-border text-muted-foreground hover:text-foreground'
		);
	}
</script>

{#if !$activeAccount}
	<div
		class="rounded-xl border border-dashed border-border px-4 py-6 text-sm text-muted-foreground"
	>
		Log in to see who you can message.
	</div>
{:else}
	<div class="space-y-3">
		{#if showCount || showCoordinatorFilter}
			<div class="flex flex-wrap items-center justify-between gap-2">
				{#if showCount}
					<p class="text-xs text-muted-foreground">
						{countLine}
						{#if includeSelf && ownFilteredKeyPackageCount > 0}
							<span class="ml-1">· {ownFilteredKeyPackageCount} yours</span>
						{/if}
					</p>
				{/if}
				{#if showCoordinatorFilter}
					<Collapsible.Root bind:open={filterOpen}>
						<Collapsible.Trigger>
							{#snippet child({ props })}
								<Button {...props} variant="ghost" size="sm" class="gap-1.5 text-muted-foreground">
									<Filter class="size-4" />
									{filterOpen ? 'Hide filters' : 'Filter by coordinator'}
									<ChevronDown
										class={`size-4 transition-transform ${filterOpen ? 'rotate-180' : ''}`}
									/>
								</Button>
							{/snippet}
						</Collapsible.Trigger>
						<Collapsible.Content>
							{#if coordinatorFilterOptions.length > 0}
								<div class="flex flex-wrap gap-2 pt-2">
									<button
										type="button"
										onclick={() => (coordinatorFilter = 'all')}
										class={coordinatorPillClass(coordinatorFilter === 'all')}
									>
										All coordinators
									</button>
									{#each coordinatorFilterOptions as option (option.pubkey)}
										<button
											type="button"
											onclick={() => (coordinatorFilter = option.pubkey)}
											class={coordinatorPillClass(coordinatorFilter === option.pubkey)}
										>
											<span class="size-2 rounded-full" style={`background-color: ${option.color};`}
											></span>
											{option.label}
										</button>
									{/each}
								</div>
							{:else}
								<p class="pt-2 text-xs text-muted-foreground">
									No coordinators with key packages yet.
								</p>
							{/if}
						</Collapsible.Content>
					</Collapsible.Root>
				{/if}
			</div>
		{/if}

		<div class="flex flex-wrap items-center gap-2">
			<Input
				bind:value={search}
				placeholder="Search by name or key"
				aria-label="Search available key packages"
				class="min-w-0 flex-1"
			/>
			<Button
				type="button"
				variant="outline"
				size="sm"
				class="shrink-0 gap-1.5"
				disabled={!canSearchNetwork || networkSearching}
				title={`Search ${networkHosts}`}
				onclick={searchNetwork}
			>
				{#if networkSearching}
					<Spinner class="size-4" />
				{:else}
					<Search class="size-4" />
				{/if}
				Search network
			</Button>
		</div>
		{#if canSearchNetwork}
			<p class="text-xs text-muted-foreground">
				{networkHosts} sees what you search for. Results are checked against your coordinators before
				anyone can be added.
			</p>
		{/if}
		{#if networkError}
			<p class="text-sm text-destructive">{networkError}</p>
		{/if}
		{#if networkRan && networkFailures.length > 0 && networkHits.length > 0}
			<p class="text-xs text-amber-600 dark:text-amber-400">
				Partial results: could not check {networkFailures.join(', ')}.
			</p>
		{/if}

		{#if isFetchingKeyPackages && remoteKeyPackages.length === 0 && networkHits.length === 0}
			<div class="flex justify-center py-8">
				<Spinner class="size-6" />
			</div>
		{:else if personRows.length > 0}
			<VirtualKeyPackageList
				{items}
				{maxHeightClass}
				itemHeight={126}
				onVisibleItemsChange={(itemIds) => {
					if (areStringArraysEqual(itemIds, visibleKeyPackageIds)) return;
					visibleKeyPackageIds = itemIds;
				}}
			/>
		{:else if networkRan}
			{#if networkCheckedCount === 0}
				<div
					class="rounded-xl border border-dashed border-border px-4 py-6 text-sm text-muted-foreground"
				>
					No coordinator is configured, so this search could not check who is reachable. Add a
					coordinator first.
				</div>
			{:else if networkFailures.length === networkCheckedCount}
				<div
					class="rounded-xl border border-dashed border-border px-4 py-6 text-sm text-muted-foreground"
				>
					Could not check your coordinators, so this search did not prove anyone is missing. Try
					again.
				</div>
			{:else if networkFailures.length > 0}
				<div
					class="rounded-xl border border-dashed border-border px-4 py-6 text-sm text-muted-foreground"
				>
					No one reachable was found, but {networkFailures.join(', ')} could not be checked.
				</div>
			{:else}
				<div
					class="rounded-xl border border-dashed border-border px-4 py-6 text-sm text-muted-foreground"
				>
					No one found on {networkHosts} is reachable on your coordinators.
				</div>
			{/if}
		{:else if scopedKeyPackages.length > 0}
			<div
				class="rounded-xl border border-dashed border-border px-4 py-6 text-sm text-muted-foreground"
			>
				No key packages match your search.
			</div>
		{:else if keyPackagesErrorMessage}
			<p class="text-sm text-destructive">{keyPackagesErrorMessage}</p>
		{:else}
			<div
				class="rounded-xl border border-dashed border-border px-4 py-6 text-sm text-muted-foreground"
			>
				{emptyMessage}
			</div>
		{/if}
	</div>
{/if}
