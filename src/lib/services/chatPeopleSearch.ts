import type { NostrEvent } from 'nostr-tools/pure';
import { eventStore } from '$lib/services/eventStore';
import { relayPool } from '$lib/services/relay-pool';
import {
	availableKeyPackagesQueryOptions,
	type AvailableKeyPackageWithCoordinator
} from '$lib/queries/chatKeyPackageQueries';
import { queryClient } from '$lib/query-client';
import { chatQueryKeys } from '$lib/queries/chatQueryKeys';
import { getCoordinatorLabel } from '$lib/services/chatCoordinators.svelte';
import {
	MIN_PEOPLE_SEARCH_LENGTH,
	PEOPLE_SEARCH_LIMIT,
	PEOPLE_SEARCH_RELAYS,
	isSecretKeyQuery,
	peopleFromEvents,
	peopleSearchQuery,
	type PeopleSearchHit
} from '$lib/chat/peopleSearch';
import { errorMessage } from '$lib/utils';

const REQUEST_TIMEOUT_MS = 8_000;
const SEARCH_STALE_TIME_MS = 60_000;

export interface PeopleSearchResult {
	hits: PeopleSearchHit[];
	error: string;
}

export interface ReachablePeopleSearchResult {
	/** Profiles the relay returned before coordinator checks. */
	candidates: number;
	checkedCount: number;
	failures: string[];
	searchError: string;
	coordinatorError: string;
}

/**
 * One discovery pass for both the Start-chat directory and group creation:
 * Brainstorm resolves names, then every coordinator proves reachability with
 * its exact-pubkey `search`. Legs run independently and land through `onHits`
 * as they finish, so a slow coordinator never withholds another's rows.
 */
export async function searchReachablePeople(input: {
	query: string;
	stablePubkey: string;
	coordinatorKeys: readonly string[];
	onHits?: (hits: AvailableKeyPackageWithCoordinator[]) => void;
}): Promise<ReachablePeopleSearchResult> {
	const { hits, error: searchError } = await searchPeopleCached(input.stablePubkey, input.query);
	if (hits.length === 0) {
		return {
			candidates: 0,
			checkedCount: input.coordinatorKeys.length,
			failures: [],
			searchError,
			coordinatorError: ''
		};
	}

	const pubkeys = hits.map((hit) => hit.pubkey);
	const failures: string[] = [];
	let coordinatorError = '';
	await Promise.all(
		input.coordinatorKeys.map(async (key) => {
			try {
				const base = availableKeyPackagesQueryOptions(input.stablePubkey, key, pubkeys);
				const entries = await queryClient.fetchQuery({
					queryKey: base.queryKey,
					queryFn: base.queryFn,
					staleTime: base.staleTime
				});
				input.onHits?.(entries);
			} catch (legError) {
				failures.push(getCoordinatorLabel(key));
				if (!coordinatorError) coordinatorError = errorMessage(legError);
			}
		})
	);

	return {
		candidates: hits.length,
		checkedCount: input.coordinatorKeys.length,
		failures,
		searchError,
		coordinatorError
	};
}

/**
 * Cache an explicit relay search per account and query. Failures are removed
 * immediately so a retry always reaches the relay; only successful answers are
 * reused.
 */
async function searchPeopleCached(
	stablePubkey: string,
	query: string
): Promise<PeopleSearchResult> {
	const q = query.trim();
	if (q.length < MIN_PEOPLE_SEARCH_LENGTH) return { hits: [], error: '' };
	if (isSecretKeyQuery(q)) {
		return { hits: [], error: 'A secret key is never a search: nothing was sent.' };
	}

	const queryKey = chatQueryKeys.peopleSearch(stablePubkey, q);
	try {
		const result = await queryClient.fetchQuery({
			queryKey,
			queryFn: () => searchPeople(q),
			staleTime: SEARCH_STALE_TIME_MS
		});
		if (result.error) queryClient.removeQueries({ queryKey, exact: true });
		return result;
	} catch (error) {
		queryClient.removeQueries({ queryKey, exact: true });
		throw error;
	}
}

/**
 * Ask the search relays for profiles matching [query]. Explicit action only:
 * every search tells the relay what this account is looking for. Hits are
 * signature-checked before they touch the event store, so a name shown beside
 * a result is one that profile's key actually claims.
 */
async function searchPeople(query: string): Promise<PeopleSearchResult> {
	const q = query.trim();
	if (q.length < MIN_PEOPLE_SEARCH_LENGTH) return { hits: [], error: '' };
	if (isSecretKeyQuery(q)) {
		return { hits: [], error: 'A secret key is never a search: nothing was sent.' };
	}

	const events: NostrEvent[] = [];
	let error = '';
	await new Promise<void>((resolve) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		let subscription: { unsubscribe: () => void } | null = null;

		const finish = () => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			resolve();
		};

		subscription = relayPool
			.request(
				PEOPLE_SEARCH_RELAYS,
				{ kinds: [0], search: peopleSearchQuery(q), limit: PEOPLE_SEARCH_LIMIT },
				{ reconnect: 1, timeout: REQUEST_TIMEOUT_MS }
			)
			.subscribe({
				next: (event) => {
					if (event.kind === 0) events.push(event);
				},
				complete: finish,
				error: (reason) => {
					error = errorMessage(reason);
					finish();
				}
			});

		timer = setTimeout(() => {
			try {
				subscription?.unsubscribe();
			} catch {
				// Best effort: a relay that never answers must not hold the search open.
			}
			if (!error) error = 'Search timed out';
			finish();
		}, REQUEST_TIMEOUT_MS + 500);
	});

	const hits = peopleFromEvents(events);
	// Also the cache the profile hints read: a hit's name paints before its
	// metadata is fetched again.
	for (const hit of hits) eventStore.add(hit.event);
	return { hits, error };
}
