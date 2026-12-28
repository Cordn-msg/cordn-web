import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { GroupDocument } from '$lib/services/multiDevice';

const OWN = 'aa'.repeat(32);
const OTHER = 'bb'.repeat(32);
const COORD = 'cc'.repeat(32);
const GID = 'group-gid';

const h = vi.hoisted(() => ({
	existing: undefined as Record<string, unknown> | undefined,
	localEpoch: 5n,
	decodedState: undefined as unknown,
	replaceGroupMock: vi.fn(),
	ingestMock: vi.fn(async () => ({}))
}));

vi.mock('$app/environment', () => ({ browser: false, dev: false }));

vi.mock('$lib/services/accountManager.svelte', () => ({
	manager: { getActive: () => ({ pubkey: OWN }) }
}));

vi.mock('ts-mls', async (importOriginal) => ({
	...(await importOriginal<typeof import('ts-mls')>()),
	clientStateDecoder: () => [h.decodedState]
}));

vi.mock('$lib/services/multiDevice', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/services/multiDevice')>()),
	stateFingerprint: () => 'fp',
	isStaleAdoption: (_incoming: bigint, local: bigint) => _incoming < local,
	noteStateFingerprint: (held: Record<string, string> | undefined) => held ?? {},
	groupMetadata: () => ({ name: 'Team' })
}));

vi.mock('$lib/services/chatGroups.svelte', () => ({
	listChatGroups: () => [],
	getChatGroup: () => h.existing,
	persistGroup: vi.fn(),
	replaceGroup: (...args: unknown[]) => h.replaceGroupMock(...args),
	deleteChatGroup: vi.fn(),
	decodeStoredGroupState: () => ({ groupContext: { epoch: h.localEpoch } }),
	ingestIncomingChatGroupMessages: h.ingestMock,
	runGroupOperation: (_gid: string, fn: () => Promise<unknown>) => fn()
}));

vi.mock('$lib/services/chatGroupMessages.svelte', () => ({
	ingestChatGroupMessages: vi.fn(),
	noteFormerPayloadKey: vi.fn(async (held: unknown) => held),
	probeSealedMessage: vi.fn()
}));

vi.mock('$lib/services/chatGroupLifecycle.svelte', () => ({
	getProtocolGroupId: () => GID
}));

vi.mock('$lib/services/chatCoordinators.svelte', () => ({
	getChatCoordinator: () => undefined,
	markCoordinatorUsed: vi.fn()
}));

vi.mock('$lib/services/chatKeyPackages.svelte', () => ({
	getLastResortKeyPackageEntry: vi.fn(),
	getLastResortKeyPackageRef: vi.fn(),
	loadLastResortKeyPackage: vi.fn(),
	repairLastResortAlignment: vi.fn(),
	setLastResortClaimBaseline: vi.fn()
}));

import { fastForwardGroup } from './multiDevice.svelte';

function stateBytesFor(ownerPubkeyAtLeaf: string | undefined, leafIndex = 1) {
	// Tree node index 2 corresponds to leaf index 1 (listGroupMembers uses index/2).
	const ratchetTree: unknown[] = [];
	for (let leaf = 0; leaf <= leafIndex; leaf++) {
		ratchetTree[leaf * 2] =
			leaf === leafIndex && ownerPubkeyAtLeaf
				? {
						nodeType: 1,
						leaf: {
							credential: {
								credentialType: 1,
								identity: new TextEncoder().encode(ownerPubkeyAtLeaf)
							}
						}
					}
				: undefined;
		ratchetTree[leaf * 2 + 1] = undefined;
	}
	return {
		groupContext: { epoch: 6n, groupId: new TextEncoder().encode(GID) },
		privatePath: { leafIndex },
		ratchetTree,
		groupActiveState: { kind: 'active' }
	};
}

function doc(cursor: number): GroupDocument {
	return {
		gid: GID,
		epoch: 6,
		cursor,
		coordinator: COORD,
		clientState: btoa('state')
	} as unknown as GroupDocument;
}

beforeEach(() => {
	h.replaceGroupMock.mockReset();
	h.ingestMock.mockClear();
	h.localEpoch = 5n;
	h.existing = {
		id: GID,
		ownerPubkey: OWN,
		coordinatorKey: COORD,
		status: 'removed',
		removedAtCursor: 50,
		stateBase64: btoa('old-state'),
		lastCursor: 50,
		fetchCursor: 50,
		messages: [],
		syncIssues: [],
		snapshots: []
	};
});

describe('fastForwardGroup removed-group document adoption (Staircase rejoins / refusedWhileRemoved)', () => {
	test('refuses a document that does not hold our account at our own leaf while Removed', async () => {
		h.decodedState = stateBytesFor(OTHER, 1);

		await fastForwardGroup(doc(60));

		expect(h.replaceGroupMock).not.toHaveBeenCalled();
	});

	test('revives a Removed group to active with rebased state+cursor when a newer document has us back', async () => {
		h.decodedState = stateBytesFor(OWN, 1);

		await fastForwardGroup(doc(60));

		expect(h.replaceGroupMock).toHaveBeenCalledTimes(1);
		const [id, next, opts] = h.replaceGroupMock.mock.calls[0] as [
			string,
			Record<string, unknown>,
			{ rebaseStateCursor?: boolean }
		];
		expect(id).toBe(GID);
		expect(next.status).toBe('active');
		expect(next.removedAtCursor).toBeUndefined();
		expect(next.fetchCursor).toBe(60);
		expect(opts).toEqual({ rebaseStateCursor: true });
	});

	test('does not revive a Removed group from an equal-epoch document', async () => {
		// ts-mls keeps groupContext.epoch at the pre-removal epoch on self-removal,
		// so an equal-epoch doc is not a post-removal re-add.
		h.decodedState = stateBytesFor(OWN, 1);
		h.localEpoch = 6n;

		await fastForwardGroup(doc(60));

		expect(h.replaceGroupMock).not.toHaveBeenCalled();
	});
});
