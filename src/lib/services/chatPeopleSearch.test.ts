import { beforeEach, describe, expect, test, vi } from 'vitest';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import type { NostrEvent } from 'nostr-tools/pure';

const { request, add } = vi.hoisted(() => ({ request: vi.fn(), add: vi.fn() }));

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/services/relay-pool', () => ({
	relayPool: { request },
	requestCompletion: (source: unknown) => source
}));
vi.mock('$lib/services/eventStore', () => ({ eventStore: { add } }));
vi.mock('$lib/services/chatCoordinators.svelte', () => ({
	getCoordinatorLabel: (key: string) => key
}));
vi.mock('$lib/queries/chatKeyPackageQueries', () => ({
	availableKeyPackagesQueryOptions: vi.fn()
}));
vi.mock('$lib/query-client', async () => {
	const { QueryClient } = await import('@tanstack/svelte-query');
	return {
		queryClient: new QueryClient({
			defaultOptions: { queries: { retry: false, gcTime: Infinity } }
		})
	};
});

import { queryClient } from '$lib/query-client';
import { availableKeyPackagesQueryOptions } from '$lib/queries/chatKeyPackageQueries';
import { chatQueryKeys } from '$lib/queries/chatQueryKeys';
import { searchReachablePeople } from './chatPeopleSearch';

const OWNER = 'aa'.repeat(32);
const secret = generateSecretKey();
const profile = finalizeEvent(
	{ kind: 0, created_at: 1, tags: [], content: JSON.stringify({ name: 'Alice' }) },
	secret
) as NostrEvent;

function replyWith(event: NostrEvent) {
	request.mockImplementation(() => ({
		subscribe: ({
			next,
			complete
		}: {
			next: (value: NostrEvent) => void;
			complete: () => void;
		}) => {
			next(event);
			complete();
			return { unsubscribe: vi.fn() };
		}
	}));
}

describe('cached people discovery', () => {
	beforeEach(() => {
		queryClient.clear();
		request.mockReset();
		add.mockReset();
		vi.mocked(availableKeyPackagesQueryOptions).mockReset();
	});

	test('reuses a successful relay answer within the freshness window', async () => {
		replyWith(profile);

		const first = await searchReachablePeople({
			query: 'alice',
			stablePubkey: OWNER,
			coordinatorKeys: []
		});
		const second = await searchReachablePeople({
			query: '  ALICE  ',
			stablePubkey: OWNER,
			coordinatorKeys: []
		});

		expect(first.candidates).toBe(1);
		expect(second.candidates).toBe(1);
		expect(request).toHaveBeenCalledTimes(1);
	});

	test('does not cache a failed search', async () => {
		request.mockImplementation(() => ({
			subscribe: ({ error }: { error: (reason: Error) => void }) => {
				error(new Error('relay offline'));
				return { unsubscribe: vi.fn() };
			}
		}));

		const first = await searchReachablePeople({
			query: 'alice',
			stablePubkey: OWNER,
			coordinatorKeys: []
		});
		const second = await searchReachablePeople({
			query: 'alice',
			stablePubkey: OWNER,
			coordinatorKeys: []
		});

		expect(first.searchError).toContain('relay offline');
		expect(second.searchError).toContain('relay offline');
		expect(request).toHaveBeenCalledTimes(2);
	});

	test('checks every coordinator independently and reports only the failed leg', async () => {
		replyWith(profile);
		const healthy = 'bb'.repeat(32);
		const dead = 'cc'.repeat(32);
		vi.mocked(availableKeyPackagesQueryOptions).mockImplementation((_stable, coordinatorKey) => ({
			queryKey: chatQueryKeys.availableKeyPackages(OWNER, coordinatorKey),
			queryFn: async () => {
				if (coordinatorKey === dead) throw new Error('coordinator offline');
				return [
					{
						pk: profile.pubkey,
						kp_ref: 'kp',
						last_resort: false,
						at: 1,
						coordinatorKey: coordinatorKey ?? ''
					}
				];
			},
			enabled: true,
			staleTime: 60_000,
			refetchInterval: 0,
			refetchIntervalInBackground: false,
			refetchOnMount: false,
			retryOnMount: false
		}));
		const onHits = vi.fn();

		const result = await searchReachablePeople({
			query: 'alice',
			stablePubkey: OWNER,
			coordinatorKeys: [healthy, dead],
			onHits
		});

		expect(result.failures).toEqual([dead]);
		expect(result.checkedCount).toBe(2);
		expect(onHits).toHaveBeenCalledWith([
			{ pk: profile.pubkey, kp_ref: 'kp', last_resort: false, at: 1, coordinatorKey: healthy }
		]);
	});

	test('never sends key material as a search', async () => {
		const result = await searchReachablePeople({
			query: `nsec1${'a'.repeat(58)}`,
			stablePubkey: OWNER,
			coordinatorKeys: []
		});

		expect(result.searchError).toContain('key is never a search');
		expect(request).not.toHaveBeenCalled();
	});
});
