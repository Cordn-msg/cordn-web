/**
 * The auto-approve runner's guards: which requests it hands to one batch invite,
 * what it reports back for the "approved" notification, and how failures are
 * counted. The pure selection rules live in chatAutoApprovePolicy.test.ts; this
 * covers the side effects (submitting flags, accepted marks, attempts).
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { SYSTEM_MESSAGE_KIND } from '$lib/chat/kinds';

const ADMIN = 'ee'.repeat(32);
const ALICE = 'aa'.repeat(32);
const BOB = 'bb'.repeat(32);
const GROUP = 'group-1';
const COORD = 'cc'.repeat(32);
const OTHER_COORD = 'dd'.repeat(32);

interface Entry {
	id: string;
	coordinatorKey: string;
	groupId: string;
	requesterStablePubkey: string;
	at: number;
	kpRef?: string;
	status?: 'pending' | 'accepted' | 'dismissed';
}

const h = vi.hoisted(() => ({
	entries: [] as Entry[],
	submitting: new Set<string>(),
	members: [] as string[],
	metadata: { name: 'Test group' } as Record<string, unknown>,
	multiDevice: false,
	native: false,
	canRunBackground: true,
	accepted: [] as Array<{ id: string; groupId: string }>,
	inviteCalls: [] as Array<{
		groupId: string;
		targets: Array<{ identifier: string }>;
		replaceExisting?: boolean;
	}>,
	letInSinceAnswered: false,
	invite: (
		_input: unknown
	): Promise<{
		group: { id: string };
		failures: Array<{ identifier: string }>;
		skipped?: string[];
	}> => Promise.resolve({ group: { id: GROUP }, failures: [] }),
	/** Durable system rows the removal guard reads. */
	removedRows: [] as Array<{ kind: number; content: string }>,
	removedRowsError: false
}));

vi.mock('$lib/storage/chatStorage', () => ({
	getChatStorage: () =>
		h.removedRowsError
			? Promise.reject(new Error('storage unavailable'))
			: Promise.resolve({ getGroupMessagesByKinds: () => Promise.resolve(h.removedRows) })
}));

vi.mock('$app/environment', () => ({ browser: true }));

vi.mock('$lib/services/accountManager.svelte', () => ({
	manager: { getActive: () => ({ pubkey: 'ee'.repeat(32) }) }
}));

vi.mock('$lib/services/nativeBridge', () => ({
	isNativePlatform: () => h.native,
	canRunBackgroundWork: () => h.canRunBackground
}));

vi.mock('$lib/services/multiDevice.svelte', () => ({
	isMultiDeviceActive: () => h.multiDevice
}));

vi.mock('$lib/services/chatGroups.svelte', () => ({
	ensureGroupsLoaded: () => Promise.resolve(),
	getChatGroup: (groupId: string) => ({ id: groupId, metadata: h.metadata, messages: [] }),
	inviteChatGroupMembers: (input: { groupId: string; targets: Array<{ identifier: string }> }) => {
		h.inviteCalls.push(input);
		return h.invite(input);
	},
	listChatGroupMembers: () => h.members.map((stablePubkey) => ({ stablePubkey }))
}));

vi.mock('$lib/services/chatJoinRequests.svelte', () => ({
	listJoinRequests: () =>
		h.entries.filter((entry) => entry.status !== 'accepted' && entry.status !== 'dismissed'),
	isJoinRequestSubmitting: (id: string) => h.submitting.has(id),
	setJoinRequestSubmitting: (id: string) => void h.submitting.add(id),
	clearJoinRequestSubmitting: (id: string) => void h.submitting.delete(id),
	markJoinRequestAccepted: (id: string, groupId: string) => {
		h.accepted.push({ id, groupId });
		const entry = h.entries.find((candidate) => candidate.id === id);
		if (entry) entry.status = 'accepted';
	},
	fetchJoinRequestsForAdminGroups: () => Promise.resolve(),
	hasJoinRequestBeenAnsweredSince: () => Promise.resolve(h.letInSinceAnswered)
}));

type AutoApproveModule = typeof import('./chatAutoApprove.svelte');
let autoApprove: AutoApproveModule;

const storage = new Map<string, string>();

beforeEach(async () => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	storage.clear();
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => storage.get(key) ?? null,
		setItem: (key: string, value: string) => void storage.set(key, value),
		removeItem: (key: string) => void storage.delete(key)
	});
	h.entries = [];
	h.submitting.clear();
	h.members = [];
	h.metadata = { name: 'Test group' };
	h.multiDevice = false;
	h.native = false;
	h.canRunBackground = true;
	h.accepted = [];
	h.inviteCalls = [];
	h.invite = () => Promise.resolve({ group: { id: GROUP }, failures: [] });
	h.removedRows = [];
	h.removedRowsError = false;
	h.letInSinceAnswered = false;
	// Fresh module per test: attempt counts are session state, so a previous
	// test's failures must not affect this one's requests.
	vi.resetModules();
	autoApprove = await import('./chatAutoApprove.svelte');
	autoApprove.loadChatAutoApproveForOwner(ADMIN);
});

function request(
	id: string,
	requester: string,
	at = Date.now() + 1_000,
	coordinatorKey = COORD,
	groupId = GROUP
): Entry {
	return { id, coordinatorKey, groupId, requesterStablePubkey: requester, at };
}

function removal(target: string) {
	return {
		kind: SYSTEM_MESSAGE_KIND,
		content: JSON.stringify({ systemKind: 'member-removed', target })
	};
}

function addition(target: string) {
	return {
		kind: SYSTEM_MESSAGE_KIND,
		content: JSON.stringify({ systemKind: 'member-added', target })
	};
}

describe('autoApproveJoinRequests', () => {
	test('approves an enabled group in one batch and reports who it let in', async () => {
		h.entries = [request('a', ALICE), request('b', BOB)];
		autoApprove.setAutoApproveEnabled(GROUP, true);

		const approved = await autoApprove.autoApproveJoinRequests(COORD);

		expect(h.inviteCalls).toHaveLength(1);
		expect(h.inviteCalls[0].targets.map((target) => target.identifier)).toEqual([ALICE, BOB]);
		expect(h.accepted.map((mark) => mark.id)).toEqual(['a', 'b']);
		expect(approved).toEqual([
			{ groupId: GROUP, requester: ALICE },
			{ groupId: GROUP, requester: BOB }
		]);
	});

	test('re-adds a current member asking for repair in one replace commit', async () => {
		h.members = [ALICE];
		h.entries = [request('a', ALICE)];
		autoApprove.setAutoApproveEnabled(GROUP, true);

		const approved = await autoApprove.autoApproveJoinRequests(COORD);

		expect(h.inviteCalls).toHaveLength(1);
		expect(h.inviteCalls[0].replaceExisting).toBe(true);
		expect(h.accepted).toEqual([{ id: 'a', groupId: GROUP }]);
		expect(approved).toEqual([{ groupId: GROUP, requester: ALICE, repair: true }]);
	});

	test('leaves a repair request from a turned-away member for a human', async () => {
		h.members = [ALICE];
		h.removedRows = [removal(ALICE)];
		h.entries = [request('a', ALICE)];
		autoApprove.setAutoApproveEnabled(GROUP, true);

		const approved = await autoApprove.autoApproveJoinRequests(COORD);

		expect(h.inviteCalls).toHaveLength(0);
		expect(approved).toEqual([]);
		expect(h.entries[0].status).toBeUndefined();
	});

	test('a later add clears the turned-away record so a member can be repaired', async () => {
		h.members = [ALICE];
		h.removedRows = [removal(ALICE), addition(ALICE)];
		h.entries = [request('a', ALICE)];
		autoApprove.setAutoApproveEnabled(GROUP, true);

		const approved = await autoApprove.autoApproveJoinRequests(COORD);

		expect(h.inviteCalls).toHaveLength(1);
		expect(h.inviteCalls[0].replaceExisting).toBe(true);
		expect(approved).toEqual([{ groupId: GROUP, requester: ALICE, repair: true }]);
	});

	test('leaves a failed repair request pending instead of closing it', async () => {
		h.members = [ALICE];
		h.entries = [request('a', ALICE)];
		h.invite = () => Promise.resolve({ group: { id: GROUP }, failures: [{ identifier: ALICE }] });
		autoApprove.setAutoApproveEnabled(GROUP, true);

		const approved = await autoApprove.autoApproveJoinRequests(COORD);

		expect(approved).toEqual([]);
		expect(h.accepted).toEqual([]);
		expect(h.entries[0].status).toBeUndefined();
	});

	test('auto-repairs one person at most once per day', async () => {
		h.members = [ALICE];
		h.entries = [request('a', ALICE)];
		autoApprove.setAutoApproveEnabled(GROUP, true);
		await autoApprove.autoApproveJoinRequests(COORD);

		h.entries = [request('a2', ALICE, Date.now() + 2_000)];
		const approved = await autoApprove.autoApproveJoinRequests(COORD);

		expect(h.inviteCalls).toHaveLength(1);
		expect(approved).toEqual([]);
	});

	test('holds the request as submitting while the invite is in flight', async () => {
		const seen: boolean[] = [];
		h.entries = [request('a', ALICE)];
		autoApprove.setAutoApproveEnabled(GROUP, true);
		h.invite = () => {
			seen.push(h.submitting.has('a'));
			return Promise.resolve({ group: { id: GROUP }, failures: [] });
		};

		await autoApprove.autoApproveJoinRequests(COORD);

		expect(seen).toEqual([true]);
		expect(h.submitting.has('a')).toBe(false);
	});

	test('leaves a failed target pending and counts the attempt', async () => {
		h.entries = [request('failed-a', ALICE)];
		autoApprove.setAutoApproveEnabled(GROUP, true);
		h.invite = () => Promise.resolve({ group: { id: GROUP }, failures: [{ identifier: ALICE }] });

		const approved = await autoApprove.autoApproveJoinRequests(COORD);

		expect(approved).toEqual([]);
		expect(h.accepted).toEqual([]);
		expect(h.entries[0].status).toBeUndefined();
		expect(h.submitting.has('failed-a')).toBe(false);
	});

	test('counts an attempt for every target when the batch throws, then gives up after three', async () => {
		h.entries = [request('throwing-a', ALICE)];
		autoApprove.setAutoApproveEnabled(GROUP, true);
		h.invite = () => Promise.reject(new Error('coordinator down'));

		for (let pass = 0; pass < 3; pass += 1) {
			await autoApprove.autoApproveJoinRequests(COORD);
		}
		expect(h.inviteCalls).toHaveLength(3);
		expect(h.submitting.size).toBe(0);

		// Out of attempts: the request stays for a human.
		await autoApprove.autoApproveJoinRequests(COORD);
		expect(h.inviteCalls).toHaveLength(3);
	});

	test('never auto-approves someone removed outside the loaded message window', async () => {
		h.removedRows = [removal(ALICE)];
		h.entries = [request('removed-a', ALICE)];
		autoApprove.setAutoApproveEnabled(GROUP, true);

		await autoApprove.autoApproveJoinRequests(COORD);

		expect(h.inviteCalls).toHaveLength(0);
	});

	test('leaves the group for a human when the removal history cannot be read', async () => {
		h.removedRowsError = true;
		h.entries = [request('unreadable-a', ALICE)];
		autoApprove.setAutoApproveEnabled(GROUP, true);

		await autoApprove.autoApproveJoinRequests(COORD);

		expect(h.inviteCalls).toHaveLength(0);
	});

	test('closes a duplicate request from someone the batch just approved', async () => {
		h.entries = [request('dup-old', ALICE), request('dup-new', ALICE, Date.now() + 2_000)];
		autoApprove.setAutoApproveEnabled(GROUP, true);
		h.invite = () => {
			h.members = [ALICE];
			return Promise.resolve({ group: { id: GROUP }, failures: [] });
		};

		const approved = await autoApprove.autoApproveJoinRequests(COORD);

		expect(h.inviteCalls[0].targets.map((target) => target.identifier)).toEqual([ALICE]);
		expect(approved).toEqual([{ groupId: GROUP, requester: ALICE }]);
		expect(h.accepted.map((mark) => mark.id).sort()).toEqual(['dup-new', 'dup-old']);
	});

	test('skips a group whose switch is off', async () => {
		h.entries = [request('a', ALICE)];

		await autoApprove.autoApproveJoinRequests(COORD);

		expect(h.inviteCalls).toHaveLength(0);
	});

	test('skips a group the active account does not administer', async () => {
		h.metadata = { name: 'Test group', adminPubkeys: [BOB] };
		h.entries = [request('a', ALICE)];
		autoApprove.setAutoApproveEnabled(GROUP, true);

		await autoApprove.autoApproveJoinRequests(COORD);

		expect(h.inviteCalls).toHaveLength(0);
	});

	test('approves a request that was already waiting when the switch was flipped', async () => {
		h.entries = [request('a', ALICE, Date.now() - 60_000)];
		autoApprove.setAutoApproveEnabled(GROUP, true);

		const approved = await autoApprove.autoApproveJoinRequests(COORD);

		expect(h.inviteCalls).toHaveLength(1);
		expect(approved).toEqual([{ groupId: GROUP, requester: ALICE }]);
	});

	test('drains a backlog in serial batches up to the chosen hourly cap', async () => {
		h.entries = Array.from({ length: 77 }, (_, index) =>
			request(
				`backlog-${index}`,
				String(index + 1)
					.padStart(2, '0')
					.repeat(32),
				index
			)
		);
		autoApprove.setAutoApproveEnabled(GROUP, true);
		autoApprove.setAutoApproveCap(GROUP, 50);
		let active = 0;
		let peak = 0;
		h.invite = async () => {
			active += 1;
			peak = Math.max(peak, active);
			await new Promise((resolve) => setTimeout(resolve, 0));
			active -= 1;
			return { group: { id: GROUP }, failures: [] };
		};

		const approved = await autoApprove.autoApproveJoinRequests(COORD);

		expect(h.inviteCalls.map((call) => call.targets.length)).toEqual([15, 15, 15, 5]);
		expect(approved).toHaveLength(50);
		expect(peak).toBe(1);
	});

	test('does not approve a request the admin dismissed during an earlier batch', async () => {
		h.entries = Array.from({ length: 16 }, (_, index) =>
			request(
				`drain-${index}`,
				String(index + 1)
					.padStart(2, '0')
					.repeat(32),
				index
			)
		);
		autoApprove.setAutoApproveEnabled(GROUP, true);
		autoApprove.setAutoApproveCap(GROUP, 50);
		let invites = 0;
		h.invite = () => {
			invites += 1;
			// The admin rejects the sixteenth request while the first Commit runs.
			const last = h.entries.find((entry) => entry.id === 'drain-15');
			if (last) last.status = 'dismissed';
			return Promise.resolve({ group: { id: GROUP }, failures: [] });
		};

		const approved = await autoApprove.autoApproveJoinRequests(COORD);

		expect(invites).toBe(1);
		expect(approved).toHaveLength(15);
		expect(h.entries.find((entry) => entry.id === 'drain-15')?.status).toBe('dismissed');
	});

	test('honours a removal made during an earlier batch', async () => {
		const late = 'ff'.repeat(32);
		h.entries = [
			...Array.from({ length: 15 }, (_, index) =>
				request(
					`drain-${index}`,
					String(index + 1)
						.padStart(2, '0')
						.repeat(32),
					index
				)
			),
			request('drain-late', late, 15)
		];
		autoApprove.setAutoApproveEnabled(GROUP, true);
		autoApprove.setAutoApproveCap(GROUP, 50);
		h.invite = () => {
			// The admin removes that member while the first Commit runs.
			h.removedRows = [removal(late)];
			return Promise.resolve({ group: { id: GROUP }, failures: [] });
		};

		const approved = await autoApprove.autoApproveJoinRequests(COORD);

		expect(h.inviteCalls).toHaveLength(1);
		expect(approved).toHaveLength(15);
		expect(h.entries.find((entry) => entry.id === 'drain-late')?.status).toBeUndefined();
	});

	test('continues draining later batches without retrying a failed request immediately', async () => {
		h.entries = [
			request('failed-first', ALICE, 0),
			...Array.from({ length: 15 }, (_, index) =>
				request(
					`later-${index}`,
					String(index + 1)
						.padStart(2, '0')
						.repeat(32),
					index + 1
				)
			)
		];
		autoApprove.setAutoApproveEnabled(GROUP, true);
		autoApprove.setAutoApproveCap(GROUP, 50);
		h.invite = (input) => {
			const targets = (input as { targets: Array<{ identifier: string }> }).targets;
			return Promise.resolve({
				group: { id: GROUP },
				failures: targets.some((target) => target.identifier === ALICE)
					? [{ identifier: ALICE }]
					: []
			});
		};

		const approved = await autoApprove.autoApproveJoinRequests(COORD);

		expect(h.inviteCalls.map((call) => call.targets.length)).toEqual([15, 1]);
		expect(approved).toHaveLength(15);
		expect(h.entries[0].status).toBeUndefined();
	});

	test('skips backgrounded native passes while multi-device sync is on', async () => {
		h.native = true;
		h.multiDevice = true;
		h.entries = [request('background-a', ALICE)];
		autoApprove.setAutoApproveEnabled(GROUP, true);
		vi.stubGlobal('document', { visibilityState: 'hidden' });

		await autoApprove.autoApproveJoinRequests(COORD);

		expect(h.inviteCalls).toHaveLength(0);
	});

	test('skips background passes where the platform cannot keep the app running', async () => {
		h.canRunBackground = false;
		h.entries = [request('frozen-a', ALICE)];
		autoApprove.setAutoApproveEnabled(GROUP, true);

		await autoApprove.autoApproveJoinRequests(COORD);

		expect(h.inviteCalls).toHaveLength(0);
	});

	test('approves only the coordinator whose requests it was scoped to', async () => {
		h.entries = [
			request('mine-a', ALICE, Date.now() + 1_000, COORD, 'group-a'),
			request('theirs-a', BOB, Date.now() + 1_000, OTHER_COORD, 'group-b')
		];
		autoApprove.setAutoApproveEnabled('group-a', true);
		autoApprove.setAutoApproveEnabled('group-b', true);

		const approved = await autoApprove.autoApproveJoinRequests(COORD);

		expect(h.inviteCalls).toHaveLength(1);
		expect(h.inviteCalls[0].targets.map((target) => target.identifier)).toEqual([ALICE]);
		expect(approved).toEqual([{ groupId: 'group-a', requester: ALICE }]);
		expect(h.entries.find((entry) => entry.id === 'theirs-a')?.status).toBeUndefined();
	});

	test('one coordinator commits while another is still committing', async () => {
		h.entries = [
			request('mine-a', ALICE, Date.now() + 1_000, COORD, 'group-a'),
			request('theirs-a', BOB, Date.now() + 1_000, OTHER_COORD, 'group-b')
		];
		autoApprove.setAutoApproveEnabled('group-a', true);
		autoApprove.setAutoApproveEnabled('group-b', true);
		// Hold coordinator A's Commit open: B must approve without waiting for it.
		let releaseA = () => {};
		const gateA = new Promise<void>((resolve) => {
			releaseA = resolve;
		});
		h.invite = (input: unknown) => {
			const groupId = (input as { groupId: string }).groupId;
			return groupId === 'group-a'
				? gateA.then(() => ({ group: { id: groupId }, failures: [] }))
				: Promise.resolve({ group: { id: groupId }, failures: [] });
		};

		const passA = autoApprove.autoApproveJoinRequests(COORD);
		const passB = autoApprove.autoApproveJoinRequests(OTHER_COORD);
		await vi.waitFor(() =>
			expect(h.accepted.some((mark) => mark.groupId === 'group-b')).toBe(true)
		);
		expect(h.accepted.some((mark) => mark.groupId === 'group-a')).toBe(false);

		releaseA();
		const [approvedA, approvedB] = await Promise.all([passA, passB]);
		expect(approvedA).toEqual([{ groupId: 'group-a', requester: ALICE }]);
		expect(approvedB).toEqual([{ groupId: 'group-b', requester: BOB }]);
	});
});

describe('stored switch settings', () => {
	const storageKey = `cordn-chat-auto-approve:${ADMIN}`;

	test('reads the legacy { gid: enabledAt } shape as enabled', () => {
		// The switch used to store a timestamp per group; the key is unchanged and a
		// gid present there means on, so an upgrade must not silently switch it off.
		storage.set(storageKey, JSON.stringify({ [GROUP]: 1_700_000_000_000 }));

		autoApprove.loadChatAutoApproveForOwner(ADMIN);

		expect(autoApprove.isAutoApproveEnabled(GROUP)).toBe(true);
	});

	test('round-trips the current array shape and forgets a disabled group', () => {
		autoApprove.setAutoApproveEnabled(GROUP, true);
		autoApprove.setAutoApproveEnabled('group-2', true);
		autoApprove.setAutoApproveEnabled('group-2', false);
		expect(storage.has(storageKey)).toBe(false);

		autoApprove.loadChatAutoApproveForOwner(ADMIN);

		expect(autoApprove.isAutoApproveEnabled(GROUP)).toBe(true);
		expect(autoApprove.isAutoApproveEnabled('group-2')).toBe(false);
	});

	test('stops at the hourly cap and leaves the rest waiting for a person', async () => {
		h.entries = Array.from({ length: 12 }, (_, index) =>
			request(
				`cap-${index}`,
				String(index + 1)
					.padStart(2, '0')
					.repeat(32),
				index
			)
		);
		autoApprove.setAutoApproveEnabled(GROUP, true);

		const approved = await autoApprove.autoApproveJoinRequests(COORD);

		expect(approved).toHaveLength(10);
		expect(h.entries.filter((entry) => entry.status === undefined)).toHaveLength(2);
		expect(autoApprove.drainAutoApproveCapNotices()).toEqual([
			{ groupId: GROUP, cap: 10, waiting: 2 }
		]);
		// Told once an hour, not on every pass, even while the cap still blocks.
		await autoApprove.autoApproveJoinRequests(COORD);
		expect(autoApprove.drainAutoApproveCapNotices()).toEqual([]);
	});

	test('counts admissions across a fresh module load from the device clock window', async () => {
		h.entries = Array.from({ length: 11 }, (_, index) =>
			request(
				`persist-${index}`,
				String(index + 1)
					.padStart(2, '0')
					.repeat(32),
				index
			)
		);
		autoApprove.setAutoApproveEnabled(GROUP, true);
		await autoApprove.autoApproveJoinRequests(COORD);

		vi.resetModules();
		autoApprove = await import('./chatAutoApprove.svelte');
		autoApprove.loadChatAutoApproveForOwner(ADMIN);
		autoApprove.setAutoApproveEnabled(GROUP, true);
		const approved = await autoApprove.autoApproveJoinRequests(COORD);
		expect(approved).toEqual([]);
	});

	test('repair consumes the request kpRef with identity fallback and never accepts a failed kpRef', async () => {
		h.members = [ALICE];
		h.entries = [{ ...request('a', ALICE), kpRef: 'kp-ref-repair' }];
		autoApprove.setAutoApproveEnabled(GROUP, true);
		h.invite = async (input) => {
			const i = input as { targets: Array<{ identifier: string }> };
			return {
				group: { id: GROUP },
				failures: [{ identifier: i.targets[0].identifier }],
				skipped: undefined
			};
		};

		const approved = await autoApprove.autoApproveJoinRequests(COORD);

		const call = h.inviteCalls[0] as {
			targets: Array<{ identifier: string; fallbackIdentifier?: string }>;
		};
		expect(call.targets[0]).toMatchObject({
			identifier: 'kp-ref-repair',
			fallbackIdentifier: ALICE
		});
		expect(approved).toEqual([]);
		expect(h.accepted).toEqual([]);
	});

	test('retires a repair skipped by stillWanted without committing or spending the daily repair window', async () => {
		h.members = [ALICE];
		h.entries = [request('a', ALICE)];
		autoApprove.setAutoApproveEnabled(GROUP, true);
		h.letInSinceAnswered = true;
		h.invite = async (input) => {
			const i = input as {
				targets: Array<{ expectedStablePubkey: string }>;
				stillWanted?: (pk: string) => Promise<boolean>;
			};
			const wanted = i.stillWanted ? await i.stillWanted(i.targets[0].expectedStablePubkey) : true;
			return wanted
				? { group: { id: GROUP }, failures: [], skipped: undefined }
				: { group: { id: GROUP }, failures: [], skipped: [ALICE] };
		};

		const first = await autoApprove.autoApproveJoinRequests(COORD);
		expect(first).toEqual([]); // another device let them in — nothing to announce
		expect(h.accepted).toEqual([{ id: 'a', groupId: GROUP }]); // request retired

		// A genuine new request later is NOT throttled by a daily repair mark
		// because this device never made the first repair commit.
		h.letInSinceAnswered = false;
		h.entries = [request('b', ALICE)];
		const second = await autoApprove.autoApproveJoinRequests(COORD);
		expect(second).toEqual([{ groupId: GROUP, requester: ALICE, repair: true }]);
	});

	test('waits 2–10s before an auto-approve commit on multi-device accounts', async () => {
		vi.useFakeTimers();
		try {
			h.multiDevice = true;
			h.entries = [request('a', ALICE, 1_000)];
			autoApprove.setAutoApproveEnabled(GROUP, true);

			const pass = autoApprove.autoApproveJoinRequests(COORD);
			await vi.advanceTimersByTimeAsync(1_999);
			expect(h.inviteCalls).toHaveLength(0);

			await vi.advanceTimersByTimeAsync(8_001);
			const approved = await pass;
			expect(h.inviteCalls).toHaveLength(1);
			expect(approved).toEqual([{ groupId: GROUP, requester: ALICE }]);
		} finally {
			vi.useRealTimers();
		}
	});

	test('newcomer batch consumes request kpRef and maps kpRef failures back to the requester', async () => {
		const entry = { ...request('nc-1', ALICE, 1_000), kpRef: 'nc-kp-ref' };
		h.entries = [entry];
		let seenTarget: unknown;
		autoApprove.setAutoApproveEnabled(GROUP, true);
		h.invite = (input) => {
			const targets = (input as { targets: Array<{ identifier: string }> }).targets;
			seenTarget = targets[0];
			return Promise.resolve({
				group: { id: GROUP },
				failures: [{ identifier: targets[0].identifier }]
			});
		};

		const approved = await autoApprove.autoApproveJoinRequests(COORD);

		expect(seenTarget).toEqual({
			identifier: 'nc-kp-ref',
			fallbackIdentifier: ALICE,
			expectedStablePubkey: ALICE
		});
		expect(approved).toEqual([]);
		expect(h.accepted).toEqual([]);
		expect(h.entries[0].status).toBeUndefined();
	});

	test('skipped newcomers (let in by another admin) are retired without notice or cap spend', async () => {
		h.entries = [{ ...request('nc-2', ALICE, 1_000), kpRef: 'nc-kp-2' }];
		autoApprove.setAutoApproveEnabled(GROUP, true);
		h.invite = async (input) => {
			const i = input as { stillWanted?: (pk: string) => Promise<boolean> };
			// Simulate another admin's commit landing during catch-up.
			h.members = [ALICE];
			const wanted = await i.stillWanted?.(ALICE);
			h.members = [];
			return wanted === false
				? { group: { id: GROUP }, failures: [], skipped: [ALICE] }
				: { group: { id: GROUP }, failures: [], skipped: undefined };
		};

		const approved = await autoApprove.autoApproveJoinRequests(COORD);

		expect(approved).toEqual([]);
		expect(h.accepted).toEqual([{ id: 'nc-2', groupId: GROUP }]);
	});
});
