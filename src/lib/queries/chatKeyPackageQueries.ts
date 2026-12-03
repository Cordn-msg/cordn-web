import { browser } from '$app/environment';
import { untrack } from 'svelte';
import type { QueryFunctionContext } from '@tanstack/svelte-query';
import { normalizePubkeyReference } from '@cordn/core';
import { queryClient } from '$lib/query-client';
import type {
	AvailableKeyPackage,
	ListAvailableKeyPackagesInput,
	ListAvailableKeyPackagesOutput
} from '$lib/contracts';
import { chatQueryKeys } from '$lib/queries/chatQueryKeys';
import { listKnownCoordinatorKeys } from '$lib/services/chatCoordinators.svelte';
import { throwIfCoordinatorInReadBackoff } from '$lib/services/coordinatorHealth.svelte';
import { collectCoordinatorPages } from '$lib/services/coordinatorPagination';
import { requireActiveAccount, withCoordinatorClient } from '$lib/services/chatRuntime';
import { normalizePubKey } from '$lib/utils';

type KeyPackageReadOptions = {
	signal?: AbortSignal;
	force?: boolean;
	search?: readonly string[];
	/** Read one bounded page instead of draining every continuation. */
	limit?: number;
};

function canonicalSearch(search?: readonly string[]): string[] | undefined {
	if (!search) return undefined;
	return [...new Set(search.map(normalizePubkeyReference))].sort();
}

async function fetchSingleCoordinatorAvailableKeyPackages(
	coordinatorKey: string,
	options: KeyPackageReadOptions = {}
): Promise<AvailableKeyPackage[]> {
	// untrack: see welcomeNotificationsQueryOptions — the account/backoff/
	// coordinator reads before the first await must not become deps of the
	// calling effect (TanStack/query#11541).
	return untrack(async () => {
		const account = requireActiveAccount('You must be logged in to list coordinator key packages');
		// Passive polls respect outage backoff; an explicit refresh may probe now.
		if (!options.force) throwIfCoordinatorInReadBackoff(coordinatorKey);
		const search = canonicalSearch(options.search);
		if (search?.length === 0) return [];
		const request = search ? { search } : {};
		const keyPackages = await withCoordinatorClient(
			account,
			normalizePubKey(coordinatorKey),
			(client) =>
				options.limit === undefined
					? collectCoordinatorPages<
							ListAvailableKeyPackagesInput,
							ListAvailableKeyPackagesOutput,
							AvailableKeyPackage
						>(
							request,
							(input) => client.ListAvailableKeyPackages(input),
							(result) => result.keyPackages,
							'kp_list'
						)
					: client
							.ListAvailableKeyPackages({ ...request, limit: options.limit })
							.then((result) => result.keyPackages),
			{ signal: options.signal }
		);
		// Pre-search coordinators ignore the unknown argument and return everyone.
		const wanted = search ? new Set(search) : undefined;
		return keyPackages
			.filter((entry) => !wanted || wanted.has(normalizePubkeyReference(entry.pk)))
			.sort((a, b) => b.at - a.at);
	});
}

export type AvailableKeyPackageWithCoordinator = AvailableKeyPackage & { coordinatorKey: string };

export async function fetchCoordinatorAvailableKeyPackages(
	coordinatorKey?: string,
	options: KeyPackageReadOptions = {}
): Promise<AvailableKeyPackageWithCoordinator[]> {
	const account = requireActiveAccount('You must be logged in to list coordinator key packages');
	const search = canonicalSearch(options.search);
	if (search?.length === 0) return [];
	if (coordinatorKey?.trim()) {
		const entries = await fetchSingleCoordinatorAvailableKeyPackages(coordinatorKey, {
			...options,
			search
		});
		return entries.map((entry) => ({ ...entry, coordinatorKey }));
	}

	const coordinatorKeys = [
		...new Set(listKnownCoordinatorKeys().map((entry) => normalizePubKey(entry)))
	];

	const results = await Promise.allSettled(
		coordinatorKeys.map((key) =>
			queryClient.fetchQuery({
				queryKey: chatQueryKeys.availableKeyPackages(account.pubkey, key, search, options.limit),
				// Tagged inside the queryFn, not after it: this key is what the
				// per-coordinator observers read, so the cache must hold the tagged
				// rows — an untagged row crashes the directory on `entry.coordinatorKey`.
				queryFn: async ({ signal }) =>
					(
						await fetchSingleCoordinatorAvailableKeyPackages(key, {
							signal,
							force: options.force,
							search,
							limit: options.limit
						})
					).map((entry) => ({ ...entry, coordinatorKey: key })),
				staleTime: options.force ? 0 : 30 * 1000
			})
		)
	);

	return results
		.filter(
			(r): r is PromiseFulfilledResult<AvailableKeyPackageWithCoordinator[]> =>
				r.status === 'fulfilled'
		)
		.flatMap((r) => r.value)
		.sort((a, b) => b.at - a.at);
}

// Available key packages are a Query-managed remote read (AGENTS.md), observed
// per coordinator: each coordinator resolves independently (createQueries at
// the consumers) and aggregation is a derived value, so one faulty
// coordinator can't stall the directory. Pass a coordinator key for the
// per-coordinator observer; without one this is the imperative fan-out used
// by startup/refresh (its result merges all legs). Disabled until an account
// is present.
export function availableKeyPackagesQueryOptions(
	stablePubkey: string,
	coordinatorKey?: string,
	search?: readonly string[],
	limit?: number
) {
	const hasStablePubkey = Boolean(stablePubkey?.trim());
	const canonical = canonicalSearch(search);
	return {
		queryKey: hasStablePubkey
			? chatQueryKeys.availableKeyPackages(stablePubkey, coordinatorKey, canonical, limit)
			: ([
					...chatQueryKeys.all,
					'available-key-packages',
					'no-account',
					coordinatorKey ?? 'any'
				] as const),
		queryFn: ({ signal }: QueryFunctionContext) =>
			fetchCoordinatorAvailableKeyPackages(coordinatorKey, { signal, search: canonical, limit }),
		enabled: browser && hasStablePubkey && canonical?.length !== 0,
		staleTime: 60 * 1000,
		refetchInterval: 5 * 60 * 1000,
		refetchIntervalInBackground: false,
		// See welcomeNotificationsQueryOptions: belt against resubscription churn
		// (TanStack/query#11541) — never fetch on observer (re)mount; recovery
		// owned by interval + invalidations.
		refetchOnMount: false,
		retryOnMount: false
	};
}
