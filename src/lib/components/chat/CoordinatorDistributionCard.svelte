<script lang="ts">
	import { resolve } from '$app/paths';
	import * as Card from '$lib/components/ui/card';
	import { activeAccount } from '$lib/services/accountManager.svelte';
	import { getChatGroupAttention, listChatGroups } from '$lib/services/chatGroups.svelte';
	import { formatAttentionSummary } from '$lib/services/chatGroupRecovery';
	import { listChatKeyPackages } from '$lib/services/chatKeyPackages.svelte';
	import {
		getChatCoordinator,
		getCoordinatorColor,
		getCoordinatorLabel,
		listKnownCoordinatorKeys
	} from '$lib/services/chatCoordinators.svelte';
	import {
		getCoordinatorHealthLabel,
		getCoordinatorHealthTone,
		type CoordinatorHealthStatus
	} from '$lib/services/coordinatorHealth.svelte';
	import { coordinatorRouteParam } from '$lib/utils/coordinatorShare';
	import {
		computeCoordinatorDistribution,
		donutSegments,
		formatSharePct
	} from '$lib/utils/coordinatorDistribution';

	const RADIUS = 44;
	const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

	let activePubkey = $state<string | null>(null);

	const stats = $derived(
		computeCoordinatorDistribution({
			groups: listChatGroups().map((group) => ({
				coordinatorKey: group.coordinatorKey,
				attention: getChatGroupAttention(group)
			})),
			keyPackages: listChatKeyPackages(),
			knownCoordinatorKeys: listKnownCoordinatorKeys(),
			activeOwnerPubkey: $activeAccount?.pubkey
		})
	);

	const rows = $derived(
		stats.rows.map((row) => {
			const saved = getChatCoordinator(row.pubkey);
			return {
				...row,
				label: getCoordinatorLabel(row.pubkey),
				color: getCoordinatorColor(saved ?? { pubkey: row.pubkey, color: undefined }),
				isDefault: saved?.isDefault ?? false,
				healthLabel: getCoordinatorHealthLabel(row.pubkey),
				healthDotClass: healthDotClass(getCoordinatorHealthTone(row.pubkey)),
				href: resolve('/chat/coordinators/[coordinatorKey]', {
					coordinatorKey: coordinatorRouteParam(row.pubkey)
				})
			};
		})
	);

	const segments = $derived(
		donutSegments(rows, CIRCUMFERENCE).map((seg) => {
			const row = rows.find((entry) => entry.pubkey === seg.pubkey)!;
			return { ...seg, color: row.color, label: row.label, share: row.share };
		})
	);

	const activeRow = $derived(rows.find((row) => row.pubkey === activePubkey) ?? null);
	const topLabel = $derived(rows[0]?.label ?? '');

	function healthDotClass(tone: CoordinatorHealthStatus): string {
		if (tone === 'degraded') return 'bg-amber-500';
		if (tone === 'healthy') return 'bg-emerald-500';
		return 'bg-muted-foreground/40';
	}
</script>

<Card.Root>
	<Card.Header>
		<Card.Title>Distribution across coordinators</Card.Title>
		<Card.Description>
			How many groups each coordinator hosts, and where your key packages point.
		</Card.Description>
	</Card.Header>
	<Card.Content>
		<div class="grid grid-cols-1 items-center gap-6 sm:grid-cols-[auto_1fr]">
			<div class="relative mx-auto size-40 shrink-0">
				<svg
					viewBox="0 0 120 120"
					class="size-full"
					role="img"
					aria-label={`Group distribution: ${stats.totalGroups} groups across ${stats.hostingCount} coordinators`}
				>
					{#if stats.totalGroups === 0}
						<circle cx="60" cy="60" r={RADIUS} fill="none" stroke-width="16" class="stroke-muted" />
					{:else}
						{#each segments as segment (segment.pubkey)}
							<circle
								cx="60"
								cy="60"
								r={RADIUS}
								fill="none"
								stroke={segment.color}
								stroke-width={activePubkey === segment.pubkey ? 20 : 16}
								stroke-dasharray={`${segment.length} ${CIRCUMFERENCE - segment.length}`}
								stroke-dashoffset={segment.offset}
								transform="rotate(-90 60 60)"
								class="transition-all"
								opacity={activePubkey && activePubkey !== segment.pubkey ? 0.35 : 1}
							>
								<title>{segment.label}: {formatSharePct(segment.share)}</title>
							</circle>
						{/each}
					{/if}
				</svg>
				<div
					class="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center"
				>
					{#if activeRow}
						<span class="text-2xl font-semibold">{formatSharePct(activeRow.share)}</span>
						<span class="text-xs text-muted-foreground">
							{activeRow.groupCount} of {stats.totalGroups}
						</span>
					{:else}
						<span class="text-2xl font-semibold">{stats.totalGroups}</span>
						<span class="text-xs text-muted-foreground">
							{stats.totalGroups === 1 ? 'group' : 'groups'}
						</span>
					{/if}
				</div>
			</div>

			{#if rows.length === 0}
				<p class="text-center text-sm text-muted-foreground sm:text-left">
					No groups yet. Join or create groups to see how they are distributed across coordinators.
				</p>
			{:else}
				<div class="min-w-0 space-y-2">
					{#each rows as row (row.pubkey)}
						<a
							href={row.href}
							onmouseenter={() => (activePubkey = row.pubkey)}
							onmouseleave={() => (activePubkey = null)}
							onfocus={() => (activePubkey = row.pubkey)}
							onblur={() => (activePubkey = null)}
							class="flex min-w-0 items-center gap-3 rounded-xl border border-border/70 px-3 py-2 transition-colors hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none"
						>
							<span
								class="h-2.5 w-2.5 shrink-0 rounded-full"
								style={`background-color: ${row.color};`}
								aria-hidden="true"
							></span>
							<div class="min-w-0 flex-1">
								<div class="flex flex-wrap items-center gap-2">
									<span class="min-w-0 text-sm font-medium break-words">{row.label}</span>
									{#if row.isDefault}
										<span
											class="rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary"
											>Default</span
										>
									{/if}
								</div>
								{#if row.attention.total > 0}
									<p
										class="text-xs text-amber-600 dark:text-amber-400"
										title={`Groups needing attention (${row.attention.behindCount} behind, ${row.attention.catchUpCount} missing earlier messages, ${row.attention.poisonedCount} unhealthy)`}
									>
										{formatAttentionSummary(row.attention)}
									</p>
								{/if}
								{#if row.keyPackageCount === 0}
									<p class="text-xs text-amber-600 dark:text-amber-400">No key package</p>
								{/if}
							</div>
							<span
								class={`size-2 shrink-0 rounded-full ${row.healthDotClass}`}
								title={row.healthLabel}
								aria-label={row.healthLabel}
							></span>
							<div class="shrink-0 text-right">
								<span class="text-sm font-semibold">{row.groupCount}</span>
								<span class="block text-xs text-muted-foreground">{formatSharePct(row.share)}</span>
							</div>
						</a>
					{/each}
				</div>
			{/if}
		</div>

		<div class="mt-4 grid gap-3 sm:grid-cols-3">
			<div class="rounded-xl border border-border/70 px-3 py-2">
				<p class="text-[11px] tracking-wide text-muted-foreground uppercase">Hosting groups</p>
				<p class="text-lg font-semibold">{stats.hostingCount} of {stats.knownCount}</p>
				<p class="text-xs text-muted-foreground">coordinators</p>
			</div>
			<div class="rounded-xl border border-border/70 px-3 py-2">
				<p class="text-[11px] tracking-wide text-muted-foreground uppercase">Largest share</p>
				<p class="text-lg font-semibold">
					{stats.totalGroups > 0 ? formatSharePct(stats.largestShare) : '—'}
				</p>
				<p class="truncate text-xs text-muted-foreground" title={topLabel}>
					{topLabel || 'No groups'}
				</p>
			</div>
			<div
				class="rounded-xl border border-border/70 px-3 py-2"
				title="Coordinators where this account's local key package records show a published package"
			>
				<p class="text-[11px] tracking-wide text-muted-foreground uppercase">
					Key package coverage
				</p>
				<p class="text-lg font-semibold">
					{stats.coveredCount} of {stats.knownCount}
				</p>
				<p class="text-xs text-muted-foreground">
					{stats.uncoveredCoordinatorKeys.length > 0
						? `${stats.uncoveredCoordinatorKeys.length} without key package`
						: 'coordinators'}
				</p>
			</div>
		</div>
	</Card.Content>
</Card.Root>
