<script lang="ts">
	import { SvelteSet } from 'svelte/reactivity';
	import VirtualKeyPackageList from '$lib/components/chat/VirtualKeyPackageList.svelte';
	import { matchesKeyPackageSearch } from '$lib/components/chat/keyPackageSearch';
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

	type Props = {
		onStartChat: (entry: AvailableKeyPackageWithCoordinator) => void | Promise<void>;
		startingRef?: string;
		/** Include the active account's own packages (shown with a "You" badge). */
		includeSelf?: boolean;
		/** Show the "N people · M key packages · M yours" count line. */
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

	const activePubkey = $derived($activeAccount ? normalizePubKey($activeAccount.pubkey) : '');
	// Per-coordinator queries (AGENTS.md): every coordinator resolves
	// independently and the list below is a derived merge — a faulty
	// coordinator is a leg that contributes nothing, never a gate.
	const directoryCoordinatorKeys = $derived.by(() =>
		coordinatorKey ? [normalizePubKey(coordinatorKey)] : [...new Set(listKnownCoordinatorKeys())]
	);
	const availableKeyPackagesQueries = createQueries(() => ({
		queries: directoryCoordinatorKeys.map((key) =>
			availableKeyPackagesQueryOptions($activeAccount?.pubkey ?? '', key)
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

	// Grouping is the last derived step: coordinator-filter, search and scope
	// filters stay package-level, so a person whose only hit on a coordinator
	// is the replicated last-resort still shows — once, as one row.
	const personRows = $derived(mergeKeyPackagesPerPubkey(filteredKeyPackages));

	// ponytail: coordinators are derived from the actual data so the filter
	// only lists coordinators that currently expose key packages.
	const coordinatorFilterOptions = $derived.by(() => {
		const options: { pubkey: string; label: string; color: string }[] = [];
		for (const entry of remoteKeyPackages) {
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
	// Count line: leads with the person unit the rows now show, keeps the
	// package counts the old line carried ("Showing N key packages · M yours").
	const countLine = $derived(
		`${personRows.length} ${personRows.length === 1 ? 'person' : 'people'} · ${filteredKeyPackages.length} key package${filteredKeyPackages.length === 1 ? '' : 's'}`
	);
	const showCoordinatorBorder = $derived(showCoordinatorFilter && coordinatorFilter === 'all');

	const items = $derived(
		personRows.map((row) => {
			const isOwn = row.pubkey === activePubkey;
			// Highlight on any of the person's packages matching the starting
			// ref — robust to which entry ended up the representative.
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

		<Input
			bind:value={search}
			placeholder="Search by name or key"
			aria-label="Search available key packages"
		/>

		{#if isFetchingKeyPackages && scopedKeyPackages.length === 0}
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
