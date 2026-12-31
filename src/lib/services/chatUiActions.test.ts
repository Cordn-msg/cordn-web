import { beforeEach, describe, expect, test, vi } from 'vitest';

const {
	acceptChatWelcome,
	ensureLastResortPublished,
	fetchCoordinatorAvailableKeyPackages,
	getChatKeyPackage,
	goto,
	promptForeignLastResort,
	repairChatGroup,
	runChatGroupCatchUpCheck,
	storeJoinRequest,
	toastInfo,
	toastSuccess
} = vi.hoisted(() => ({
	acceptChatWelcome: vi.fn(),
	ensureLastResortPublished: vi.fn(),
	fetchCoordinatorAvailableKeyPackages: vi.fn(),
	getChatKeyPackage: vi.fn(),
	goto: vi.fn(),
	promptForeignLastResort: vi.fn(),
	repairChatGroup: vi.fn(),
	runChatGroupCatchUpCheck: vi.fn(),
	storeJoinRequest: vi.fn(),
	toastInfo: vi.fn(),
	toastSuccess: vi.fn()
}));

vi.mock('$app/environment', () => ({ browser: true, dev: false }));
vi.stubGlobal('localStorage', {
	getItem: () => null,
	setItem: () => {},
	removeItem: () => {}
});
vi.mock('$app/navigation', () => ({ goto }));
vi.mock('$app/paths', () => ({ resolve: () => '/chat/x' }));
vi.mock('svelte-sonner', () => ({
	toast: { success: toastSuccess, info: toastInfo, error: vi.fn() }
}));

vi.mock('$lib/services/accountManager.svelte', () => ({
	manager: { getActive: () => ({ pubkey: 'aa'.repeat(32) }) }
}));
vi.mock('$lib/services/chatAdminPolicy', () => ({ isGroupAdmin: () => false }));
vi.mock('$lib/services/coordinatorHealth.svelte', () => ({
	throwIfCoordinatorInReadBackoff: vi.fn()
}));
vi.mock('$lib/services/chatRuntime', () => ({
	requireActiveAccount: () => ({ pubkey: 'aa'.repeat(32) }),
	assertCoordinatorOperationActive: vi.fn(),
	withCoordinatorClientRetry: vi.fn()
}));
vi.mock('$lib/services/chatGroupLinks.svelte', () => ({ groupRouteId: (id: string) => id }));
vi.mock('$lib/services/chatGroups.svelte', () => ({
	acceptChatWelcome,
	createChatGroup: vi.fn(),
	deleteChatGroup: vi.fn(),
	ensureGroupsLoaded: async () => {},
	getChatGroup: () => ({
		id: 'repair-gid',
		coordinatorKey: COORDINATOR,
		metadata: { name: 'Broken chat' }
	}),
	inviteChatGroupMember: vi.fn(),
	listChatGroups: () => joinedGroupsForTest,
	recoverPoisonedChatGroup: vi.fn(),
	repairChatGroup,
	runChatGroupCatchUpCheck,
	removeChatGroupMember: vi.fn(),
	sendChatGroupMessage: vi.fn(),
	updateChatGroupMetadata: vi.fn()
}));
vi.mock('$lib/services/chatGroupPresence.svelte', () => ({ removeChatGroupPresence: vi.fn() }));
vi.mock('$lib/services/chatGroupPins.svelte', () => ({ removeChatGroupPin: vi.fn() }));
vi.mock('$lib/services/chatGroupWatch.svelte', () => ({
	stopWatchingGroup: vi.fn(),
	refreshWatchedGroups: vi.fn()
}));
vi.mock('$lib/services/chatGroupWatchStatus.svelte', () => ({
	getChatGroupResumePromise: () => null
}));
vi.mock('$lib/services/appUpdate.svelte', () => ({ checkForUpdateNow: vi.fn() }));
vi.mock('$lib/services/nativeShims', () => ({ isNativePlatform: () => false }));
vi.mock('$lib/services/multiDevice.svelte', () => ({
	softDeleteGroup: vi.fn(),
	isMultiDeviceActive: () => false
}));
vi.mock('$lib/services/chatKeyPackages.svelte', () => ({
	ensureLastResortPublished,
	getChatKeyPackage
}));
vi.mock('$lib/services/lastResortConflict.svelte', () => ({ promptForeignLastResort }));
vi.mock('$lib/services/chatCoordinators.svelte', () => ({
	getDefaultChatCoordinator: () => undefined
}));
vi.mock('$lib/services/chatEmojiMedia', () => ({ emojiMediaTagsForContent: () => [] }));
vi.mock('$lib/query-client', () => ({ queryClient: { fetchQuery: vi.fn() } }));
vi.mock('$lib/queries/chatQueryKeys', () => ({ chatQueryKeys: {} }));
vi.mock('$lib/queries/chatKeyPackageQueries', () => ({
	fetchCoordinatorAvailableKeyPackages
}));
vi.mock('$lib/queries/chatWelcomeQueries', () => ({
	fetchCoordinatorWelcomeNotifications: vi.fn(async () => [])
}));
vi.mock('$lib/queries/chatJoinRequestQueries', () => ({
	fetchCoordinatorJoinRequests: vi.fn(async () => [])
}));
vi.mock('$lib/services/chatJoinRequests.svelte', async (importOriginal) => ({
	...(await importOriginal<object>()),
	storeJoinRequest
}));

// Two Welcomes sharing one key package (a last-resort package carries invitations
// to any group): only the preview's gid may decide which one answers the request.
let welcomesForTest: unknown[] = [];
let joinedGroupsForTest: unknown[] = [];
vi.mock('$lib/services/chatWelcomeNotifications.svelte', () => ({
	chatWelcomeNotificationsStore: { error: '', submittingIds: {} },
	listWelcomeNotifications: () => welcomesForTest,
	isWelcomeSubmitting: () => false,
	setWelcomeSubmitting: vi.fn(),
	clearWelcomeSubmitting: vi.fn(),
	getWelcomeNotification: () => undefined,
	markWelcomeDismissed: vi.fn()
}));

import { sentJoinRequestsStore } from '$lib/services/chatJoinRequests.svelte';
import {
	autoAcceptJoinRequestWelcomesAction,
	makeReachableAction,
	refreshAvailableKeyPackagesAction,
	repairChatGroupAction,
	requestGroupRepairAction
} from '$lib/services/chatUiActions.svelte';

const COORDINATOR = 'bb'.repeat(32);

function welcome(id: string, gid: string) {
	return { id, kpRef: 'shared-kp', at: 1, coordinatorKey: COORDINATOR, preview: { gid } };
}

describe('refreshAvailableKeyPackagesAction', () => {
	beforeEach(() => vi.clearAllMocks());

	test('refreshes the self-scoped reads the config page observes', async () => {
		await refreshAvailableKeyPackagesAction();

		expect(fetchCoordinatorAvailableKeyPackages).toHaveBeenCalledWith(undefined, {
			force: true,
			search: ['aa'.repeat(32)]
		});
	});
});

describe('makeReachableAction', () => {
	beforeEach(() => vi.clearAllMocks());

	test('explicitly asks the signer when ensuring last-resort coverage', async () => {
		ensureLastResortPublished.mockResolvedValue({ kind: 'ready', keyPackageRef: 'shared-kp' });
		await makeReachableAction(COORDINATOR);
		expect(ensureLastResortPublished).toHaveBeenCalledWith(COORDINATOR, { asked: true });
	});
});

describe('requestGroupRepairAction', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		ensureLastResortPublished.mockResolvedValue({ kind: 'ready', keyPackageRef: 'shared-kp' });
		promptForeignLastResort.mockResolvedValue(null);
		storeJoinRequest.mockResolvedValue(undefined);
		sentJoinRequestsStore.entries = [];
	});

	test('asks on the account shared last-resort key instead of minting a one-time package', async () => {
		expect(await requestGroupRepairAction('repair-gid')).toBe(true);
		expect(ensureLastResortPublished).toHaveBeenCalledWith(COORDINATOR, {
			force: true,
			asked: true
		});
		expect(storeJoinRequest).toHaveBeenCalledWith(COORDINATOR, 'repair-gid', 'shared-kp');
		expect(sentJoinRequestsStore.entries[0]).toMatchObject({
			gid: 'repair-gid',
			coordinatorKey: COORDINATOR,
			name: 'Broken chat'
		});
	});

	test('force sends a fresh request while the first is still pending', async () => {
		ensureLastResortPublished.mockResolvedValue({
			kind: 'ready',
			keyPackageRef: 'shared-kp-2'
		});
		sentJoinRequestsStore.entries = [{ gid: 'repair-gid', coordinatorKey: COORDINATOR, at: 1 }];

		expect(await requestGroupRepairAction('repair-gid', { force: true })).toBe(true);
		expect(storeJoinRequest).toHaveBeenCalledWith(COORDINATOR, 'repair-gid', 'shared-kp-2');
	});

	test('sends nothing when a foreign last-resort prompt is left unresolved', async () => {
		ensureLastResortPublished.mockResolvedValue({
			kind: 'foreign',
			keyPackageRef: 'other-kp',
			coordinatorKey: COORDINATOR
		});
		promptForeignLastResort.mockResolvedValue(null);

		expect(await requestGroupRepairAction('repair-gid')).toBe(false);
		expect(storeJoinRequest).not.toHaveBeenCalled();
	});
});

describe('repairChatGroupAction', () => {
	beforeEach(() => vi.clearAllMocks());

	test('does not announce sending when the replay discovered removal', async () => {
		repairChatGroup.mockResolvedValue({
			repaired: true,
			complete: true,
			removed: true,
			unresolved: 0,
			checked: 10,
			recovered: 0,
			oldEpoch: '9',
			newEpoch: '10'
		});

		await repairChatGroupAction('repair-gid');

		expect(toastSuccess).not.toHaveBeenCalled();
		expect(toastInfo).toHaveBeenCalledWith(
			'You are no longer a member of this group',
			expect.anything()
		);
	});
});

describe('autoAcceptJoinRequestWelcomesAction', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		getChatKeyPackage.mockImplementation((ref: string) =>
			ref === 'shared-kp' ? { keyPackageRef: ref, privateKeyPackageBase64: 'AA==' } : undefined
		);
		joinedGroupsForTest = [];
		acceptChatWelcome.mockResolvedValue({ id: 'requested-gid' });
		sentJoinRequestsStore.entries = [{ gid: 'requested-gid', coordinatorKey: COORDINATOR, at: 1 }];
	});

	test('accepts the Welcome that answers the request, in place, and leaves the rest', async () => {
		welcomesForTest = [
			welcome('answers-request', 'requested-gid'),
			welcome('stranger', 'other-gid')
		];

		await autoAcceptJoinRequestWelcomesAction();

		expect(acceptChatWelcome).toHaveBeenCalledTimes(1);
		expect(acceptChatWelcome).toHaveBeenCalledWith({ welcomeId: 'answers-request' });
		expect(goto).not.toHaveBeenCalled();
		expect(toastSuccess).toHaveBeenCalledTimes(1);
	});

	// A repair request targets a group that already exists here, so the joined-group
	// filter that hides its sidebar card must not hide its Welcome.
	test('accepts a repair request for a group already joined locally', async () => {
		joinedGroupsForTest = [{ id: 'requested-gid' }];
		welcomesForTest = [welcome('repair-welcome', 'requested-gid')];

		await autoAcceptJoinRequestWelcomesAction();

		expect(acceptChatWelcome).toHaveBeenCalledWith({ welcomeId: 'repair-welcome' });
	});

	test('accepts nothing while no request is pending', async () => {
		sentJoinRequestsStore.entries = [];
		welcomesForTest = [welcome('answers-request', 'requested-gid')];

		await autoAcceptJoinRequestWelcomesAction();

		expect(acceptChatWelcome).not.toHaveBeenCalled();
	});

	test('leaves a Welcome unaccepted when this device does not hold its key package', async () => {
		getChatKeyPackage.mockReturnValue(undefined);
		welcomesForTest = [welcome('repair-welcome', 'requested-gid')];

		await autoAcceptJoinRequestWelcomesAction();

		expect(acceptChatWelcome).not.toHaveBeenCalled();
	});

	test('leaves a Welcome unaccepted when the local record lacks private key material', async () => {
		getChatKeyPackage.mockReturnValue({ keyPackageRef: 'shared-kp' });
		welcomesForTest = [welcome('repair-welcome', 'requested-gid')];

		await autoAcceptJoinRequestWelcomesAction();

		expect(acceptChatWelcome).not.toHaveBeenCalled();
	});
});

describe('checkChatGroupMessagesAction()', () => {
	test('gives feedback when nothing new is recovered', async () => {
		const { checkChatGroupMessagesAction } = await import('./chatUiActions.svelte');
		vi.mocked(runChatGroupCatchUpCheck).mockResolvedValueOnce({
			checked: 100,
			recovered: 0,
			snapshots: 2,
			failedSnapshots: 0,
			fromCursor: 10
		});

		await checkChatGroupMessagesAction('repair-gid');

		expect(toastInfo).toHaveBeenCalledWith(
			'Checked saved states — no new messages to recover',
			expect.any(Object)
		);
	});

	test('reports failed saved states when nothing was recovered', async () => {
		const { checkChatGroupMessagesAction } = await import('./chatUiActions.svelte');
		toastInfo.mockClear();
		vi.mocked(runChatGroupCatchUpCheck).mockResolvedValueOnce({
			checked: 0,
			recovered: 0,
			snapshots: 2,
			failedSnapshots: 2,
			fromCursor: 10
		});

		await checkChatGroupMessagesAction('repair-gid');

		expect(toastInfo).toHaveBeenCalledTimes(1);
		expect(toastInfo).toHaveBeenCalledWith(
			'Some saved states could not be checked',
			expect.any(Object)
		);
	});
});
