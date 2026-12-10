import { beforeEach, describe, expect, test, vi } from 'vitest';

const {
	acceptChatWelcome,
	createChatKeyPackage,
	fetchCoordinatorAvailableKeyPackages,
	goto,
	repairChatGroup,
	storeJoinRequest,
	toastInfo,
	toastSuccess
} = vi.hoisted(() => ({
	acceptChatWelcome: vi.fn(),
	createChatKeyPackage: vi.fn(),
	fetchCoordinatorAvailableKeyPackages: vi.fn(),
	goto: vi.fn(),
	repairChatGroup: vi.fn(),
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
	createChatKeyPackage,
	ensureLastResortPublished: vi.fn()
}));
vi.mock('$lib/services/lastResortConflict.svelte', () => ({ promptForeignLastResort: vi.fn() }));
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

describe('requestGroupRepairAction', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		createChatKeyPackage.mockResolvedValue({ record: { keyPackageRef: 'repair-kp' } });
		storeJoinRequest.mockResolvedValue(undefined);
		sentJoinRequestsStore.entries = [];
	});

	test('publishes a one-time package on the group coordinator and keeps a pending request', async () => {
		expect(await requestGroupRepairAction('repair-gid')).toBe(true);
		expect(createChatKeyPackage).toHaveBeenCalledWith({
			label: 'Rejoin Broken chat',
			publishCoordinatorKey: COORDINATOR
		});
		expect(storeJoinRequest).toHaveBeenCalledWith(COORDINATOR, 'repair-gid', 'repair-kp');
		expect(sentJoinRequestsStore.entries[0]).toMatchObject({
			gid: 'repair-gid',
			coordinatorKey: COORDINATOR,
			name: 'Broken chat'
		});
	});

	test('force sends a fresh request while the first is still pending', async () => {
		createChatKeyPackage.mockResolvedValue({ record: { keyPackageRef: 'repair-kp-2' } });
		sentJoinRequestsStore.entries = [{ gid: 'repair-gid', coordinatorKey: COORDINATOR, at: 1 }];

		expect(await requestGroupRepairAction('repair-gid', { force: true })).toBe(true);
		expect(storeJoinRequest).toHaveBeenCalledWith(COORDINATOR, 'repair-gid', 'repair-kp-2');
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
});
