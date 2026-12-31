<script lang="ts">
	import { resolve } from '$app/paths';
	import { coordinatorRouteParam } from '$lib/utils/coordinatorShare';
	import * as Card from '$lib/components/ui/card';
	import ChatMobileSidebarButton from '$lib/components/chat/ChatMobileSidebarButton.svelte';
	import * as InputGroup from '$lib/components/ui/input-group';
	import * as Collapsible from '$lib/components/ui/collapsible';
	import { Button } from '$lib/components/ui/button';
	import { Spinner } from '$lib/components/ui/spinner';
	import { Switch } from '$lib/components/ui/switch';
	import { toast } from 'svelte-sonner';
	import AccountLoginDialog from '$lib/components/AccountLoginDialog.svelte';
	import KeyPackageCard from '$lib/components/chat/KeyPackageCard.svelte';
	import ProfileCard from '$lib/components/ProfileCard.svelte';
	import {
		availableKeyPackagesQueryOptions,
		type AvailableKeyPackageWithCoordinator
	} from '$lib/queries/chatKeyPackageQueries';
	import { activeAccount } from '$lib/services/accountManager.svelte';
	import { listChatGroups } from '$lib/services/chatGroups.svelte';
	import { refreshAvailableKeyPackagesAction } from '$lib/services/chatUiActions.svelte';
	import {
		createChatKeyPackage,
		ensureLastResortPublished,
		getAutoPublishKeyPackages,
		getKeyPackageLifetimeDays,
		getLastResortKeyPackageRef,
		KEY_PACKAGE_LIFETIME_DAY_CHOICES,
		listChatKeyPackages,
		listZombieKeyPackageRefs,
		pruneZombieKeyPackages,
		publishChatKeyPackage,
		removeChatKeyPackage,
		removeOrphanedLastResortPackage,
		retractLastResortFromCoordinator,
		rotateLastResort,
		setAutoPublishKeyPackages,
		setKeyPackageLifetimeDays
	} from '$lib/services/chatKeyPackages.svelte';
	import { isMultiDeviceActive } from '$lib/services/multiDevice.svelte';
	import { promptForeignLastResort } from '$lib/services/lastResortConflict.svelte';
	import {
		getCoordinatorLabel,
		listChatCoordinators,
		listKnownCoordinatorKeys
	} from '$lib/services/chatCoordinators.svelte';
	import { createQueries } from '@tanstack/svelte-query';
	import { errorMessage, normalizePubKey } from '$lib/utils';
	import Boxes from '@lucide/svelte/icons/boxes';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import KeyRound from '@lucide/svelte/icons/key-round';
	import RefreshCw from '@lucide/svelte/icons/refresh-cw';
	import Trash2 from '@lucide/svelte/icons/trash-2';
	import { SvelteMap } from 'svelte/reactivity';

	type OwnedRemoteKeyPackage = AvailableKeyPackageWithCoordinator & {
		localCopy: ReturnType<typeof listChatKeyPackages>[number] | undefined;
	};

	function getCoordinator(pubkey: string) {
		return coordinators.find((entry) => entry.pubkey === pubkey);
	}

	let loading = $state(false);
	let rotating = $state(false);
	let lifetimeDays = $state(getKeyPackageLifetimeDays());
	let error = $state('');
	let label = $state('');
	let publishCoordinatorKey = $state('');
	let isLastResort = $state(false);
	let publishingKeyPackageRef = $state('');
	let removingKeyPackageRef = $state('');
	let remoteKeyPackageError = $state('');
	let removingRemoteKey = $state('');
	let retractingCoordinatorKey = $state('');
	const ensureMode = $derived(isLastResort && publishCoordinatorKey.trim().length > 0);

	const keyPackages = $derived.by(() => listChatKeyPackages($activeAccount?.pubkey));
	const chatGroups = $derived.by(() => listChatGroups());
	const coordinators = $derived.by(() => listChatCoordinators());
	const activePubkey = $derived.by(() =>
		$activeAccount ? normalizePubKey($activeAccount.pubkey) : ''
	);
	const multiDeviceActive = $derived.by(() =>
		$activeAccount ? isMultiDeviceActive($activeAccount.pubkey) : false
	);
	const canonicalLastResortRef = $derived.by(() =>
		$activeAccount ? getLastResortKeyPackageRef() : undefined
	);
	// Per-coordinator queries (AGENTS.md): every coordinator resolves
	// independently and the aggregate below is a derived value — a faulty
	// coordinator is just a leg that contributes nothing, never a gate on the
	// healthy ones.
	const coordinatorKeys = $derived.by(() => [...new Set(listKnownCoordinatorKeys())]);
	const availableKeyPackagesQueries = createQueries(() => ({
		queries: coordinatorKeys.map((key) =>
			availableKeyPackagesQueryOptions(
				$activeAccount?.pubkey ?? '',
				key,
				$activeAccount ? [$activeAccount.pubkey] : []
			)
		)
	}));
	const remoteKeyPackageEntries = $derived(
		availableKeyPackagesQueries.flatMap((query) => query.data ?? []).sort((a, b) => b.at - a.at)
	);
	const isFetchingRemoteKeyPackages = $derived(
		availableKeyPackagesQueries.some((query) => query.isFetching)
	);
	// Name the failing coordinator(s) — a raw timeout says nothing about which
	// one is at fault when several are configured.
	const remoteKeyPackagesErrorMessage = $derived.by(() => {
		const failedLabels = availableKeyPackagesQueries
			.map((query, index) =>
				query.error ? getCoordinatorLabel(coordinatorKeys[index]) : undefined
			)
			.filter((label): label is string => Boolean(label));
		if (failedLabels.length === 0) return undefined;
		const first = availableKeyPackagesQueries.find((query) => query.error)?.error;
		return `${failedLabels.join(', ')}: ${errorMessage(first)}`;
	});
	const ownedRemoteKeyPackages = $derived.by<OwnedRemoteKeyPackage[]>(() =>
		remoteKeyPackageEntries
			.filter((entry) => normalizePubKey(entry.pk) === activePubkey)
			.map((entry) => ({
				...entry,
				localCopy: keyPackages.find((record) => record.keyPackageRef === entry.kp_ref)
			}))
			.sort((a, b) => b.at - a.at)
	);
	const remoteKeyPackagesByCoordinator = $derived.by(() => {
		const groups = new SvelteMap<string, OwnedRemoteKeyPackage[]>();
		for (const entry of ownedRemoteKeyPackages) {
			const existing = groups.get(entry.coordinatorKey) ?? [];
			existing.push(entry);
			groups.set(entry.coordinatorKey, existing);
		}

		return [...groups.entries()]
			.map(([coordinatorKey, entries]) => ({
				coordinatorKey,
				label: getCoordinatorLabel(coordinatorKey),
				entries: [...entries].sort((a, b) => b.at - a.at)
			}))
			.sort((a, b) => a.label.localeCompare(b.label));
	});
	const orphanedRemoteKeyPackageCount = $derived.by(
		() => ownedRemoteKeyPackages.filter((entry) => !entry.localCopy).length
	);
	const consumedKeyPackageRefs = $derived.by(() =>
		chatGroups
			.map((group) => group.joinedWithKeyPackageRef)
			.filter((ref): ref is string => Boolean(ref))
	);
	// Refs per coordinator from the self-scoped read. A successful empty answer
	// still proves absence, so it must create an empty set; a coordinator with
	// no data was never fetched, and its local publish markers stay authoritative.
	const remoteKeyPackageRefsByCoordinator = $derived.by(() => {
		const map = new Map<string, Set<string>>();
		for (let index = 0; index < availableKeyPackagesQueries.length; index += 1) {
			const query = availableKeyPackagesQueries[index];
			if (query.data === undefined || query.isError) continue;
			map.set(
				normalizePubKey(coordinatorKeys[index]),
				new Set(query.data.map((entry) => entry.kp_ref))
			);
		}
		return map;
	});
	// KPs whose local publish markers are provably stale: every claimed
	// coordinator was queried and none lists the ref anymore. Display and the
	// zombie prune both derive from this instead of trusting the marker.
	const remoteAbsentKeyPackageRefs = $derived.by(() => {
		const absent = new Set<string>();
		for (const keyPackage of keyPackages) {
			if (keyPackage.publishedCoordinatorKeys.length === 0) continue;
			const verifiedAbsent = keyPackage.publishedCoordinatorKeys.every((coordinatorKey) => {
				const refs = remoteKeyPackageRefsByCoordinator.get(normalizePubKey(coordinatorKey));
				return refs !== undefined && !refs.has(keyPackage.keyPackageRef);
			});
			if (verifiedAbsent) absent.add(keyPackage.keyPackageRef);
		}
		return absent;
	});
	const localZombieKeyPackageCount = $derived.by(
		() =>
			listZombieKeyPackageRefs(consumedKeyPackageRefs, {
				remoteAbsentRefs: remoteAbsentKeyPackageRefs
			}).length
	);

	async function handleCreate() {
		try {
			loading = true;
			error = '';
			if (isLastResort && publishCoordinatorKey.trim()) {
				const result = await ensureLastResortPublished(publishCoordinatorKey, { asked: true });
				if (result.kind === 'foreign') {
					if (!(await promptForeignLastResort(publishCoordinatorKey))) return;
				}
			} else {
				await createChatKeyPackage({
					label,
					isLastResort,
					publishCoordinatorKey,
					asked: true
				});
			}
			label = '';
			publishCoordinatorKey = '';
			isLastResort = false;
		} catch (err) {
			error = err instanceof Error ? err.message : 'Failed to create key package';
		} finally {
			loading = false;
		}
	}

	async function handleRotate() {
		const coordinatorKey = publishCoordinatorKey.trim();
		if (!coordinatorKey) return;
		if (
			!confirm(
				'Rotate the last-resort key package on this coordinator? This replaces the current one; pending invites that referenced it may need to be resent.'
			)
		) {
			return;
		}
		try {
			rotating = true;
			error = '';
			await rotateLastResort(coordinatorKey);
			toast.success('Last-resort rotated');
		} catch (err) {
			error = err instanceof Error ? err.message : 'Failed to rotate last-resort';
		} finally {
			rotating = false;
		}
	}

	async function handlePublish(keyPackageRef: string, coordinatorKey: string) {
		try {
			publishingKeyPackageRef = keyPackageRef;
			error = '';
			await publishChatKeyPackage(keyPackageRef, coordinatorKey);
		} catch (err) {
			error = err instanceof Error ? err.message : 'Failed to publish key package';
		} finally {
			publishingKeyPackageRef = '';
		}
	}

	async function handleRemove(keyPackageRef: string) {
		try {
			removingKeyPackageRef = keyPackageRef;
			error = '';
			await removeChatKeyPackage(keyPackageRef);
		} catch (err) {
			error = err instanceof Error ? err.message : 'Failed to remove key package';
		} finally {
			removingKeyPackageRef = '';
		}
	}

	let pruningLocal = $state(false);
	async function handlePruneLocalZombies() {
		try {
			pruningLocal = true;
			error = '';
			// Local-only drop by construction: zombies are unpublished or provably
			// absent remotely, so no RemoveKeyPackages round-trip is needed.
			await pruneZombieKeyPackages(consumedKeyPackageRefs, {
				remoteAbsentRefs: remoteAbsentKeyPackageRefs
			});
		} catch (err) {
			error = err instanceof Error ? err.message : 'Failed to clean up key packages';
		} finally {
			pruningLocal = false;
		}
	}

	function hasChatOnCoordinator(coordinatorKey: string): boolean {
		const normalized = normalizePubKey(coordinatorKey);
		return chatGroups.some((group) => normalizePubKey(group.coordinatorKey) === normalized);
	}

	function canStopPublishingOn(coordinatorKey: string): boolean {
		return !(multiDeviceActive && hasChatOnCoordinator(coordinatorKey));
	}

	function isCurrentLastResortEntry(entry: OwnedRemoteKeyPackage): boolean {
		return Boolean(
			entry.last_resort && entry.localCopy?.isLastResort && entry.kp_ref === canonicalLastResortRef
		);
	}

	async function removeRemoteEntry(
		keyPackageRef: string,
		coordinatorKey: string,
		wasLastResort: boolean
	) {
		if (wasLastResort && keyPackageRef === canonicalLastResortRef) {
			// Removing the package this account currently publishes is Stop
			// publishing, not a delete the next pass would immediately undo.
			if (
				!confirm(
					'Stop publishing your key package on this coordinator? You keep the coordinator and its chats; people there can no longer invite you until you publish again.'
				)
			)
				return;
			await stopPublishing(coordinatorKey);
			return;
		}
		if (wasLastResort) {
			const result = await removeOrphanedLastResortPackage(keyPackageRef, coordinatorKey);
			if (result?.kind === 'foreign') {
				await promptForeignLastResort(result.coordinatorKey);
			}
			return;
		}
		// removeChatKeyPackage invalidates the shared query, so the list refreshes.
		await removeChatKeyPackage(keyPackageRef, { coordinatorKey });
	}

	async function handleRemoveRemote(
		keyPackageRef: string,
		coordinatorKey: string,
		wasLastResort = false
	) {
		try {
			removingRemoteKey = `${coordinatorKey}:${keyPackageRef}`;
			remoteKeyPackageError = '';
			await removeRemoteEntry(keyPackageRef, coordinatorKey, wasLastResort);
		} catch (err) {
			remoteKeyPackageError =
				err instanceof Error ? err.message : 'Failed to remove remote key package';
		} finally {
			removingRemoteKey = '';
		}
	}

	function hasLastResortClaim(coordinatorKey: string): boolean {
		const normalized = normalizePubKey(coordinatorKey);
		return keyPackages.some(
			(entry) =>
				entry.isLastResort &&
				entry.publishedCoordinatorKeys.some((key) => normalizePubKey(key) === normalized)
		);
	}

	async function stopPublishing(coordinatorKey: string) {
		try {
			retractingCoordinatorKey = coordinatorKey;
			remoteKeyPackageError = '';
			const confirmed = await retractLastResortFromCoordinator(coordinatorKey);
			if (!confirmed) {
				remoteKeyPackageError =
					'The coordinator has not confirmed yet and may still serve your key package. Cordn will ask again.';
			}
		} catch (err) {
			remoteKeyPackageError =
				err instanceof Error ? err.message : 'Failed to stop publishing on this coordinator';
		} finally {
			retractingCoordinatorKey = '';
		}
	}

	async function handleStopPublishing(coordinatorKey: string) {
		if (
			!confirm(
				'Stop publishing your key package on this coordinator? You keep the coordinator and its chats; people there can no longer invite you until you publish again.'
			)
		)
			return;
		await stopPublishing(coordinatorKey);
	}
</script>

<svelte:head>
	<meta name="description" content="Manage locally generated Cordn key packages." />
</svelte:head>

<div class="flex h-full min-h-0 flex-col bg-background text-foreground">
	<header class="border-b border-border bg-background/95 px-4 py-3 backdrop-blur md:px-6">
		<div class="flex items-center gap-3">
			<ChatMobileSidebarButton />
			<div
				class="flex h-10 w-10 items-center justify-center rounded-xl border border-border bg-card"
			>
				<KeyRound class="size-4" />
			</div>
			<div class="min-w-0">
				<h1 class="text-lg font-semibold tracking-tight">Key packages</h1>
				<p class="truncate text-sm text-muted-foreground">
					Generate and inspect the MLS key packages available for your active identity.
				</p>
			</div>
		</div>
	</header>

	<div class="flex-1 overflow-y-auto px-4 py-6 md:px-6 md:py-8">
		<div class="mx-auto max-w-4xl">
			<div class="flex items-center justify-between gap-4 rounded-2xl border border-border p-4">
				<div class="min-w-0">
					<p class="font-medium">Keep me reachable automatically</p>
					<p class="mt-0.5 text-sm text-muted-foreground">
						Cordn keeps a last-resort key package published on every coordinator you use, so people
						there can always invite you. Turn off to publish only when you ask.
					</p>
				</div>
				<Switch checked={getAutoPublishKeyPackages()} onCheckedChange={setAutoPublishKeyPackages} />
			</div>
			<div class="mx-auto mt-4 max-w-4xl rounded-2xl border border-border p-4">
				<p class="font-medium">Last-resort key package lifetime</p>
				<p class="mt-0.5 text-sm text-muted-foreground">
					How long a new shared key package stays usable to invite you. Cordn replaces it with a
					confirmed one once less than half its lifetime is left; older packages already used for an
					invite keep working until they expire.
				</p>
				<div class="mt-3 flex flex-wrap gap-2">
					{#each KEY_PACKAGE_LIFETIME_DAY_CHOICES as days (days)}
						<Button
							type="button"
							size="sm"
							variant={lifetimeDays === days ? 'default' : 'outline'}
							onclick={() => {
								setKeyPackageLifetimeDays(days);
								lifetimeDays = getKeyPackageLifetimeDays();
							}}
						>
							{days} days
						</Button>
					{/each}
				</div>
			</div>
		</div>
		<div class="mx-auto mt-6 grid max-w-4xl gap-6 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
			<Card.Root>
				<Card.Header>
					<Card.Title>Create key package</Card.Title>
					<Card.Description
						>Create a fresh MLS key package and persist it locally for later publishing.</Card.Description
					>
				</Card.Header>
				<Card.Content>
					{#if !$activeAccount}
						<div class="space-y-3">
							<p class="text-sm text-muted-foreground">
								Log in to create key packages for your active identity.
							</p>
							<AccountLoginDialog />
						</div>
					{:else}
						<div class="space-y-4">
							<InputGroup.Root>
								<InputGroup.Input bind:value={label} placeholder="Optional key package label" />
								<InputGroup.Addon>
									<InputGroup.Text>Label</InputGroup.Text>
								</InputGroup.Addon>
							</InputGroup.Root>

							<InputGroup.Root>
								<InputGroup.Input
									bind:value={publishCoordinatorKey}
									class="font-mono text-xs"
									placeholder="Optional publish coordinator pubkey"
								/>
								<InputGroup.Addon>
									<InputGroup.Text>Publish</InputGroup.Text>
								</InputGroup.Addon>
							</InputGroup.Root>

							{#if coordinators.length > 0}
								<div class="flex flex-wrap gap-2">
									{#each coordinators as coordinator (coordinator.pubkey)}
										<Button
											type="button"
											variant="outline"
											size="xs"
											onclick={() => (publishCoordinatorKey = coordinator.pubkey)}
										>
											{getCoordinatorLabel(coordinator.pubkey)}
										</Button>
									{/each}
								</div>
							{/if}

							<label class="flex items-center gap-2 text-sm text-muted-foreground">
								<input
									bind:checked={isLastResort}
									type="checkbox"
									class="h-4 w-4 rounded border-border"
								/>
								Last resort key package
							</label>

							{#if error}
								<p class="text-sm text-destructive">{error}</p>
							{/if}

							{#if ensureMode}
								<p class="text-xs text-muted-foreground">
									Reuses your existing last-resort if one is already published to this coordinator;
									only mints a new one if none exists.
								</p>
							{/if}

							<div class="flex justify-end">
								<Button type="button" onclick={handleCreate} disabled={loading}>
									{#if loading}
										<Spinner class="mr-2 size-4" />
									{/if}
									{loading
										? ensureMode
											? 'Ensuring…'
											: 'Generating…'
										: ensureMode
											? 'Ensure reachable'
											: 'Generate key package'}
								</Button>
							</div>

							<Collapsible.Root>
								<Collapsible.Trigger
									class="flex w-full items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
								>
									<ChevronDown class="size-3.5" />
									Advanced
								</Collapsible.Trigger>
								<Collapsible.Content>
									<div class="space-y-2">
										<p class="text-xs text-muted-foreground">
											Rotation publishes a fresh last-resort, replacing the current one on the
											selected coordinator. Pending invites that referenced the old one may need to
											be resent; use it only if it is compromised or was published by a device you
											no longer control.
										</p>
										<Button
											type="button"
											variant="outline"
											size="sm"
											disabled={!publishCoordinatorKey.trim() || rotating}
											onclick={handleRotate}
										>
											<RefreshCw class="mr-2 size-4" />
											{rotating ? 'Rotating…' : 'Rotate last-resort'}
										</Button>
									</div>
								</Collapsible.Content>
							</Collapsible.Root>
						</div>
					{/if}
				</Card.Content>
			</Card.Root>

			<Card.Root>
				<Card.Header>
					<div class="flex items-start justify-between gap-3">
						<div>
							<Card.Title>Stored key packages</Card.Title>
							<Card.Description>
								Local records for the active account, ordered newest first. Key packages only let
								others invite you in — removing one does not affect groups you have already joined.
							</Card.Description>
						</div>
						{#if localZombieKeyPackageCount > 0}
							<Button
								type="button"
								variant="outline"
								size="sm"
								disabled={pruningLocal}
								onclick={handlePruneLocalZombies}
							>
								<Trash2 class="mr-2 size-4" />
								{pruningLocal ? 'Cleaning…' : `Clean up ${localZombieKeyPackageCount} consumed`}
							</Button>
						{/if}
					</div>
				</Card.Header>
				<Card.Content>
					<div class="space-y-3">
						{#if !$activeAccount}
							<div
								class="rounded-xl border border-dashed border-border px-4 py-6 text-sm text-muted-foreground"
							>
								Log in to inspect saved key packages.
							</div>
						{:else if keyPackages.length === 0}
							<div
								class="rounded-xl border border-dashed border-border px-4 py-6 text-sm text-muted-foreground"
							>
								No key packages generated yet.
							</div>
						{:else}
							{#each keyPackages as keyPackage (keyPackage.keyPackageRef)}
								{@const publishedCoordinatorKeys = keyPackage.publishedCoordinatorKeys.filter(
									(coordinatorKey) => {
										const refs = remoteKeyPackageRefsByCoordinator.get(
											normalizePubKey(coordinatorKey)
										);
										// Queried and absent → stale marker, hide it; never queried → keep it.
										return refs === undefined || refs.has(keyPackage.keyPackageRef);
									}
								)}
								<div class="space-y-2 rounded-xl border border-border px-4 py-3">
									<KeyPackageCard entry={keyPackage} />
									<p class="text-xs text-muted-foreground">
										Published to {publishedCoordinatorKeys.length} coordinator{publishedCoordinatorKeys.length ===
										1
											? ''
											: 's'}
									</p>
									{#if publishedCoordinatorKeys.length > 0}
										<div class="space-y-2 pt-1">
											{#each publishedCoordinatorKeys as coordinatorKey (coordinatorKey)}
												<a
													href={resolve('/chat/coordinators/[coordinatorKey]', {
														coordinatorKey: coordinatorRouteParam(coordinatorKey)
													})}
													class="block rounded-lg border border-border/60 px-3 py-2 transition-colors hover:bg-background"
												>
													<div class="flex items-center justify-between gap-3">
														<div class="min-w-0">
															<p class="text-sm font-medium">
																{getCoordinatorLabel(coordinatorKey)}
															</p>
															<ProfileCard pubkey={coordinatorKey} />
														</div>
														{#if getCoordinator(coordinatorKey)?.isDefault}
															<span
																class="rounded-full bg-muted px-2 py-1 text-[11px] text-muted-foreground"
															>
																Default
															</span>
														{/if}
													</div>
												</a>
											{/each}
										</div>
									{/if}
									{#if coordinators.length > 0 && !keyPackage.isLastResort}
										<div class="flex flex-wrap gap-2 pt-1">
											{#each coordinators as coordinator (coordinator.pubkey)}
												<Button
													type="button"
													variant="outline"
													size="xs"
													disabled={publishingKeyPackageRef === keyPackage.keyPackageRef ||
														publishedCoordinatorKeys.includes(coordinator.pubkey)}
													onclick={() =>
														handlePublish(keyPackage.keyPackageRef, coordinator.pubkey)}
												>
													{publishedCoordinatorKeys.includes(coordinator.pubkey)
														? `Published: ${getCoordinatorLabel(coordinator.pubkey)}`
														: `Publish to ${getCoordinatorLabel(coordinator.pubkey)}`}
												</Button>
											{/each}
										</div>
									{:else if keyPackage.isLastResort}
										<p class="pt-1 text-xs text-muted-foreground">
											Last-resort reachability is managed via "Ensure reachable" or rotation under
											Advanced. A casual publish here would silently replace another device's
											last-resort.
										</p>
									{/if}
									<div class="flex justify-end pt-1">
										<Button
											type="button"
											variant="outline"
											size="sm"
											disabled={removingKeyPackageRef === keyPackage.keyPackageRef}
											onclick={() => handleRemove(keyPackage.keyPackageRef)}
										>
											<Trash2 class="mr-2 size-4" />
											{removingKeyPackageRef === keyPackage.keyPackageRef
												? 'Removing…'
												: 'Remove local + remote'}
										</Button>
									</div>
								</div>
							{/each}
						{/if}
					</div>
				</Card.Content>
			</Card.Root>

			<Card.Root class="lg:col-span-2">
				<Card.Header>
					<Card.Title>Remote coordinator key packages</Card.Title>
					<Card.Description
						>Inspect all key packages published for your active identity across saved coordinators,
						including orphaned remote entries with no local copy.</Card.Description
					>
				</Card.Header>
				<Card.Content>
					{#if !$activeAccount}
						<div class="space-y-3">
							<p class="text-sm text-muted-foreground">
								Log in to inspect coordinator-side key packages.
							</p>
							<AccountLoginDialog />
						</div>
					{:else if coordinators.length === 0}
						<div
							class="rounded-xl border border-dashed border-border px-4 py-6 text-sm text-muted-foreground"
						>
							Add a coordinator first to inspect published key packages.
						</div>
					{:else}
						<div class="space-y-4">
							<div class="flex flex-wrap items-center justify-between gap-3">
								<div class="text-sm text-muted-foreground">
									{#if ownedRemoteKeyPackages.length > 0}
										Found {ownedRemoteKeyPackages.length} remote key package{ownedRemoteKeyPackages.length ===
										1
											? ''
											: 's'} across {remoteKeyPackagesByCoordinator.length} coordinator{remoteKeyPackagesByCoordinator.length ===
										1
											? ''
											: 's'}.
										{#if orphanedRemoteKeyPackageCount > 0}
											<span class="ml-2 text-amber-600 dark:text-amber-400">
												{orphanedRemoteKeyPackageCount} orphaned
											</span>
										{/if}
									{:else if isFetchingRemoteKeyPackages}
										Loading remote key packages…
									{:else}
										No remote key packages owned by the active identity on saved coordinators.
									{/if}
								</div>
								<Button
									type="button"
									onclick={() => refreshAvailableKeyPackagesAction()}
									disabled={isFetchingRemoteKeyPackages}
								>
									{#if isFetchingRemoteKeyPackages}
										<Spinner class="mr-2 size-4" />
									{:else}
										<Boxes class="mr-2 size-4" />
									{/if}
									{isFetchingRemoteKeyPackages ? 'Loading…' : 'Refresh remote key packages'}
								</Button>
							</div>

							{#if remoteKeyPackagesErrorMessage}
								<p class="text-sm text-destructive">{remoteKeyPackagesErrorMessage}</p>
							{/if}
							{#if remoteKeyPackageError}
								<p class="text-sm text-destructive">{remoteKeyPackageError}</p>
							{/if}

							{#if isFetchingRemoteKeyPackages && ownedRemoteKeyPackages.length === 0}
								<div class="flex justify-center py-8">
									<Spinner class="size-6" />
								</div>
							{:else if ownedRemoteKeyPackages.length === 0}
								<div
									class="rounded-xl border border-dashed border-border px-4 py-6 text-sm text-muted-foreground"
								>
									No remote key packages owned by the active identity were found on your saved
									coordinators.
								</div>
							{:else}
								<div class="space-y-4">
									{#each remoteKeyPackagesByCoordinator as group (group.coordinatorKey)}
										<div class="space-y-3 rounded-2xl border border-border p-4">
											<div class="flex flex-wrap items-center justify-between gap-2">
												<div class="min-w-0">
													<p class="font-medium">{group.label}</p>
													<p class="text-xs text-muted-foreground">
														{group.entries.length} key package{group.entries.length === 1
															? ''
															: 's'} served here
													</p>
												</div>
												<div class="flex flex-wrap gap-2">
													{#if hasLastResortClaim(group.coordinatorKey) && canStopPublishingOn(group.coordinatorKey)}
														<Button
															type="button"
															variant="outline"
															size="sm"
															disabled={retractingCoordinatorKey === group.coordinatorKey}
															onclick={() => handleStopPublishing(group.coordinatorKey)}
														>
															{retractingCoordinatorKey === group.coordinatorKey
																? 'Stopping…'
																: 'Stop publishing here'}
														</Button>
													{/if}
													<Button
														href={resolve('/chat/coordinators/[coordinatorKey]', {
															coordinatorKey: coordinatorRouteParam(group.coordinatorKey)
														})}
														variant="outline"
														size="sm"
													>
														Open coordinator
													</Button>
												</div>
											</div>

											<div class="space-y-3">
												{#each group.entries as remoteEntry (remoteEntry.kp_ref)}
													<div class="space-y-2 rounded-xl border border-border/70 px-4 py-3">
														<KeyPackageCard
															entry={remoteEntry}
															badge={remoteEntry.localCopy
																? 'remote + local copy'
																: 'orphaned remote'}
														/>
														{#if remoteEntry.localCopy}
															<p class="text-xs text-muted-foreground">
																Local label: {remoteEntry.localCopy.label}
															</p>
														{:else}
															<p class="text-xs text-amber-600 dark:text-amber-400">
																This remote key package has no local record and can be cleaned up
																here.
															</p>
														{/if}
														<div class="flex justify-end pt-1">
															{#if !isCurrentLastResortEntry(remoteEntry) || canStopPublishingOn(remoteEntry.coordinatorKey)}
																<Button
																	type="button"
																	variant="outline"
																	size="sm"
																	disabled={removingRemoteKey ===
																		`${remoteEntry.coordinatorKey}:${remoteEntry.kp_ref}`}
																	onclick={() =>
																		handleRemoveRemote(
																			remoteEntry.kp_ref,
																			remoteEntry.coordinatorKey,
																			remoteEntry.last_resort
																		)}
																>
																	<Trash2 class="mr-2 size-4" />
																	{removingRemoteKey ===
																	`${remoteEntry.coordinatorKey}:${remoteEntry.kp_ref}`
																		? 'Removing…'
																		: isCurrentLastResortEntry(remoteEntry)
																			? 'Stop publishing here'
																			: remoteEntry.localCopy
																				? 'Remove remote entry'
																				: 'Remove orphaned remote'}
																</Button>
															{/if}
														</div>
													</div>
												{/each}
											</div>
										</div>
									{/each}
								</div>
							{/if}
						</div>
					{/if}
				</Card.Content>
			</Card.Root>
		</div>
	</div>
</div>
