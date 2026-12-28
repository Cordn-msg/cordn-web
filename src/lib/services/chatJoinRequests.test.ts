import { beforeEach, describe, expect, test, vi } from 'vitest';
import { SYSTEM_MESSAGE_KIND } from '$lib/chat/kinds';

const {
	listChatGroups,
	inviteChatGroupMembers,
	listChatGroupMembers,
	listChatGroupMessages,
	getGroupMessagesByKindsMock
} = vi.hoisted(() => ({
	listChatGroups: vi.fn(() => []),
	inviteChatGroupMembers: vi.fn(),
	listChatGroupMembers: vi.fn(() => []),
	listChatGroupMessages: vi.fn(() => []),
	getGroupMessagesByKindsMock: vi.fn(async () => [])
}));

vi.mock('$app/environment', () => ({ browser: true, dev: false }));
vi.mock('$lib/services/accountManager.svelte', () => ({ manager: { getActive: () => undefined } }));
vi.mock('$lib/services/chatGroups.svelte', () => ({
	listChatGroups,
	ensureGroupsLoaded: vi.fn(async () => {}),
	inviteChatGroupMembers,
	listChatGroupMembers,
	listChatGroupMessages
}));
vi.mock('$lib/services/chatAdminPolicy', () => ({ isGroupAdmin: vi.fn(() => false) }));
vi.mock('$lib/services/chatRuntime', () => ({
	assertCoordinatorOperationActive: vi.fn(),
	requireActiveAccount: vi.fn(),
	withCoordinatorClientRetry: vi.fn()
}));
vi.mock('$lib/services/coordinatorHealth.svelte', () => ({
	throwIfCoordinatorInReadBackoff: vi.fn()
}));
vi.mock('$lib/storage/chatStorage', () => ({
	getChatStorage: () => Promise.resolve({ getGroupMessagesByKinds: getGroupMessagesByKindsMock })
}));

import {
	acceptJoinRequest,
	hasJoinRequestBeenAnsweredSince,
	listPendingJoinRequests,
	parseSentJoinRequests,
	sentJoinRequestsStore,
	type JoinRequestEntry,
	type SentJoinRequestEntry
} from './chatJoinRequests.svelte';

beforeEach(() => {
	const storage = new Map<string, string>();
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => storage.get(key) ?? null,
		setItem: (key: string, value: string) => void storage.set(key, value),
		removeItem: (key: string) => void storage.delete(key)
	});
	inviteChatGroupMembers.mockReset();
	listChatGroupMembers.mockReset().mockReturnValue([]);
	listChatGroupMessages.mockReset().mockReturnValue([]);
	getGroupMessagesByKindsMock.mockReset().mockResolvedValue([]);
});

describe('parseSentJoinRequests', () => {
	test('upgrades the old gid array with no coordinator and no time', () => {
		expect(parseSentJoinRequests('["gid-a","gid-b"]')).toEqual([
			{ gid: 'gid-a', coordinatorKey: '', at: 0 },
			{ gid: 'gid-b', coordinatorKey: '', at: 0 }
		]);
	});

	test('reads records and drops the rows it cannot use', () => {
		const raw = JSON.stringify([
			{ gid: 'gid-a', coordinatorKey: 'ab'.repeat(32), name: 'Team', icon: '🚀', at: 20 },
			{ gid: 'gid-b' },
			null,
			'gid-c',
			{ gid: '' },
			{ coordinatorKey: 'ab'.repeat(32) },
			42
		]);

		expect(parseSentJoinRequests(raw)).toEqual([
			{ gid: 'gid-a', coordinatorKey: 'ab'.repeat(32), name: 'Team', icon: '🚀', at: 20 },
			{ gid: 'gid-b', coordinatorKey: '', at: 0 },
			{ gid: 'gid-c', coordinatorKey: '', at: 0 }
		]);
	});

	test('nothing stored, and junk, is an empty list', () => {
		expect(parseSentJoinRequests(null)).toEqual([]);
		expect(parseSentJoinRequests('')).toEqual([]);
		expect(parseSentJoinRequests('not json')).toEqual([]);
		expect(parseSentJoinRequests('{"gid":"a"}')).toEqual([]);
	});
});

describe('listPendingJoinRequests', () => {
	const entry = (gid: string, at: number): SentJoinRequestEntry => ({
		gid,
		coordinatorKey: 'ab'.repeat(32),
		at
	});

	test('newest first, and a request whose group has arrived is done', () => {
		sentJoinRequestsStore.entries = [entry('older', 1), entry('joined', 2), entry('newer', 3)];
		listChatGroups.mockReturnValue([{ id: 'joined' }] as never);

		expect(listPendingJoinRequests().map((pending) => pending.gid)).toEqual(['newer', 'older']);

		sentJoinRequestsStore.entries = [];
	});
});

describe('hasJoinRequestBeenAnsweredSince', () => {
	const ALICE = 'aa'.repeat(32);
	const BOB = 'bb'.repeat(32);

	function row(systemKind: string, target: string, createdAt: number, cursor: number) {
		return {
			cursor,
			createdAt,
			kind: SYSTEM_MESSAGE_KIND,
			id: `system:${cursor}:${systemKind}`,
			sender: '',
			direction: 'inbound' as const,
			tags: [],
			content: JSON.stringify({ systemKind, target })
		};
	}

	test('matches member-added and member-readded at/after request time, not earlier or removals', async () => {
		listChatGroupMessages.mockReturnValue([
			row('member-added', ALICE, 50, 1), // older than request at 100
			row('member-removed', ALICE, 150, 2), // removal is not letting in
			row('member-readded', BOB, 150, 3) // different person
		] as never);

		expect(await hasJoinRequestBeenAnsweredSince('g1', ALICE, 100)).toBe(false);

		listChatGroupMessages.mockReturnValue([row('member-readded', ALICE, 100, 4)] as never);
		expect(await hasJoinRequestBeenAnsweredSince('g1', ALICE, 100)).toBe(true);
	});

	test('reads durable system rows beyond the live window', async () => {
		listChatGroupMessages.mockReturnValue([]);
		getGroupMessagesByKindsMock.mockResolvedValue([row('member-added', ALICE, 120, 9)] as never);

		expect(await hasJoinRequestBeenAnsweredSince('g1', ALICE, 100)).toBe(true);
		expect(getGroupMessagesByKindsMock).toHaveBeenCalledWith('g1', [SYSTEM_MESSAGE_KIND]);
	});
});

describe('acceptJoinRequest', () => {
	const REQUESTER = 'aa'.repeat(32);
	const entry: JoinRequestEntry = {
		id: 'req-1',
		coordinatorKey: 'cc'.repeat(32),
		groupId: 'g1',
		requesterStablePubkey: REQUESTER,
		kpRef: 'kp-ref-1',
		at: 1_000,
		fetchedAt: 1_000,
		status: 'pending'
	};

	test('consumes the request kpRef with identity fallback and passes under-lock stillWanted', async () => {
		listChatGroupMembers.mockReturnValue([{ stablePubkey: REQUESTER, leafIndex: 1 }] as never);
		inviteChatGroupMembers.mockImplementation(
			async (input: { stillWanted?: (pk: string) => Promise<boolean> }) => {
				expect(await input.stillWanted?.(REQUESTER)).toBe(true);
				return { group: { id: 'g1' }, failures: [] };
			}
		);

		expect(await acceptJoinRequest(entry)).toBe('g1');
		const call = inviteChatGroupMembers.mock.calls[0][0] as {
			targets: Array<{
				identifier: string;
				fallbackIdentifier?: string;
				expectedStablePubkey: string;
			}>;
			replaceExisting?: boolean;
			skipGreeting?: boolean;
			stillWanted?: unknown;
		};
		expect(call.targets[0]).toEqual({
			identifier: 'kp-ref-1',
			fallbackIdentifier: REQUESTER,
			expectedStablePubkey: REQUESTER
		});
		expect(call.replaceExisting).toBe(true);
		expect(call.skipGreeting).toBe(true);
		expect(call.stillWanted).toBeTypeOf('function');
	});

	test('stillWanted rejects once the request has been answered since at; skipped request retires with no commit', async () => {
		listChatGroupMembers.mockReturnValue([{ stablePubkey: REQUESTER, leafIndex: 1 }] as never);
		// A member-readded row after the request arrived (e.g. from a sibling admin).
		listChatGroupMessages.mockReturnValue([
			{
				cursor: 8,
				createdAt: 2_000,
				kind: SYSTEM_MESSAGE_KIND,
				id: 'system:8:member-readded',
				sender: '',
				direction: 'inbound' as const,
				tags: [],
				content: JSON.stringify({ systemKind: 'member-readded', target: REQUESTER })
			}
		] as never);
		inviteChatGroupMembers.mockImplementation(
			async (input: { stillWanted?: (pk: string) => Promise<boolean> }) => {
				const wanted = (await input.stillWanted?.(REQUESTER)) ?? true;
				return wanted
					? { group: { id: 'g1' }, failures: [] }
					: { group: { id: 'g1' }, failures: [], skipped: [REQUESTER] };
			}
		);

		expect(await acceptJoinRequest(entry)).toBe('g1');
	});

	test('throws on invite failures so a failed repair is not marked accepted', async () => {
		inviteChatGroupMembers.mockResolvedValue({
			group: { id: 'g1' },
			failures: [{ identifier: 'kp-ref-1', error: 'No reachable key package' }]
		});

		await expect(acceptJoinRequest(entry)).rejects.toThrow('No reachable key package');
	});

	test('a newcomer added by someone else during catch-up is retired with no commit or error', async () => {
		const { chatJoinRequestsStore } = await import('./chatJoinRequests.svelte');
		const newcomerEntry = { ...entry, id: 'req-newcomer' };
		chatJoinRequestsStore.entries = [newcomerEntry];
		// Not a member at the outer pre-check; already a member once stillWanted runs after catch-up.
		listChatGroupMembers
			.mockReturnValueOnce([])
			.mockReturnValue([{ stablePubkey: REQUESTER, leafIndex: 1 }] as never);
		inviteChatGroupMembers.mockImplementation(
			async (input: {
				replaceExisting?: boolean;
				stillWanted?: (pk: string) => Promise<boolean>;
			}) => {
				expect(input.replaceExisting).toBe(false);
				const wanted = await input.stillWanted?.(REQUESTER);
				expect(wanted).toBe(false);
				return { group: { id: 'g1' }, failures: [], skipped: [REQUESTER] };
			}
		);

		expect(await acceptJoinRequest(newcomerEntry)).toBe('g1');
		expect(chatJoinRequestsStore.entries.find((e) => e.id === newcomerEntry.id)?.status).toBe(
			'accepted'
		);
		chatJoinRequestsStore.entries = [];
	});
});

describe('resolveLetIn sweep during coordinator fetch', () => {
	const COORD = 'cc'.repeat(32);
	const REQ_PK = 'aa'.repeat(32);

	test('retires timeline-answered requests before fetching and sends their consumed ack on the same read', async () => {
		const { requireActiveAccount, withCoordinatorClientRetry } =
			await import('$lib/services/chatRuntime');
		const { isGroupAdmin } = await import('$lib/services/chatAdminPolicy');
		const { chatJoinRequestsStore, fetchJoinRequestsForAdminGroups } =
			await import('./chatJoinRequests.svelte');
		const OTHER_PK = 'bb'.repeat(32);
		const fetchMany = vi.fn(
			async (_input: {
				groups: Array<{ gid: string }>;
				consumed?: Array<{ gid: string; pk: string; at: number }>;
			}) => ({
				requests: [
					{ gid: 'g1', pk: REQ_PK, kp_ref: 'kp1', at: 1_000 },
					{ gid: 'g1', pk: OTHER_PK, kp_ref: 'kp2', at: 1_100 }
				]
			})
		);
		vi.mocked(requireActiveAccount).mockReturnValue({ pubkey: 'ee'.repeat(32) } as never);
		vi.mocked(isGroupAdmin).mockReturnValue(true);
		listChatGroups.mockReturnValue([{ id: 'g1', coordinatorKey: COORD, metadata: {} }] as never);
		chatJoinRequestsStore.entries = [
			{
				id: `${COORD}:g1:${REQ_PK}:1000`,
				coordinatorKey: COORD,
				groupId: 'g1',
				requesterStablePubkey: REQ_PK,
				kpRef: 'kp1',
				at: 1_000,
				fetchedAt: 1_000,
				status: 'pending'
			},
			{
				id: `${COORD}:g1:${OTHER_PK}:1100`,
				coordinatorKey: COORD,
				groupId: 'g1',
				requesterStablePubkey: OTHER_PK,
				kpRef: 'kp2',
				at: 1_100,
				fetchedAt: 1_100,
				status: 'pending'
			}
		];
		listChatGroupMessages.mockReturnValue([
			{
				cursor: 5,
				createdAt: 2_000,
				kind: SYSTEM_MESSAGE_KIND,
				id: 's5',
				sender: '',
				direction: 'inbound' as const,
				tags: [],
				content: JSON.stringify({ systemKind: 'member-readded', target: REQ_PK })
			}
		] as never);
		vi.mocked(withCoordinatorClientRetry).mockImplementation(async (_a, _c, fn) =>
			(fn as (client: unknown) => Promise<unknown>)({ FetchManyPendingJoinRequests: fetchMany })
		);

		try {
			await fetchJoinRequestsForAdminGroups(COORD, { force: true });

			expect(chatJoinRequestsStore.entries.find((e) => e.at === 1_000)?.status).toBe('accepted');
			expect(chatJoinRequestsStore.entries.find((e) => e.at === 1_100)?.status).toBe('pending');
			const consumedSeen = fetchMany.mock.calls.flatMap((call) => call[0].consumed ?? []);
			expect(consumedSeen).toContainEqual({ gid: 'g1', pk: REQ_PK, at: 1_000 });
		} finally {
			chatJoinRequestsStore.entries = [];
			vi.mocked(requireActiveAccount).mockReset();
			vi.mocked(withCoordinatorClientRetry).mockReset();
			vi.mocked(isGroupAdmin).mockReset().mockReturnValue(false);
			listChatGroups.mockReturnValue([]);
		}
	});
});
