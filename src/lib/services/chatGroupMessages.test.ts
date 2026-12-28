import { describe, expect, test, vi, beforeEach } from 'vitest';
import { getEventHash } from 'nostr-tools';
import type { CordnGroupMetadata } from '$lib/services/chatMlsUtils';
import { decryptGroupPayloadBase64 } from '$lib/services/chatGroupPayloadCrypto';

const {
	processMessageMock,
	mlsMessageDecoderMock,
	decodeKeyPackageIdentityMock,
	getCordnGroupMetadataFromExtensionsMock
} = vi.hoisted(() => ({
	processMessageMock: vi.fn(),
	mlsMessageDecoderMock: vi.fn<
		(
			bytes: unknown,
			offset: number
		) => [{ wireformat: number; privateMessage?: { epoch: bigint; contentType: number } }, number]
	>(() => [{ wireformat: 2 }, 1]),
	decodeKeyPackageIdentityMock: vi.fn<() => string>(() => ''),
	getCordnGroupMetadataFromExtensionsMock: vi.fn<() => CordnGroupMetadata | undefined>(
		() => undefined
	)
}));

const { reconcileMultiDeviceNowMock, isGroupDocumentPullUnresolvedMock } = vi.hoisted(() => ({
	reconcileMultiDeviceNowMock: vi.fn<() => Promise<unknown>>(async () => ({ status: 'off' })),
	isGroupDocumentPullUnresolvedMock: vi.fn(() => false)
}));

vi.mock('ts-mls', async () => {
	const actual = await vi.importActual<typeof import('ts-mls')>('ts-mls');
	return {
		...actual,
		processMessage: processMessageMock,
		mlsMessageDecoder: mlsMessageDecoderMock
	};
});

vi.mock('$lib/services/chatMlsUtils', async () => {
	const actual = await vi.importActual<typeof import('$lib/services/chatMlsUtils')>(
		'$lib/services/chatMlsUtils'
	);
	return {
		...actual,
		getCordnCipherSuite: vi.fn(async () => ({})),
		getCordnGroupMetadataExtension: vi.fn((state) => state.groupMetadata),
		decodeKeyPackageIdentity: decodeKeyPackageIdentityMock,
		getCordnGroupMetadataFromExtensions: getCordnGroupMetadataFromExtensionsMock
	};
});

vi.mock('$lib/services/chatGroupPayloadCrypto', () => ({
	decryptGroupPayloadBase64: vi.fn(async ({ encryptedBase64 }: { encryptedBase64: string }) => ({
		opaqueMessageBase64: encryptedBase64
	})),
	encryptGroupPayloadBase64: vi.fn()
}));

// Spec §10.6 rescue + bounded-hold interaction: mock ONLY the two seams the
// ingest ladder calls, keep the rest of the module real.
vi.mock('$lib/services/multiDevice.svelte', async (importOriginal) => {
	const actual = await importOriginal<typeof import('$lib/services/multiDevice.svelte')>();
	return {
		...actual,
		reconcileMultiDeviceNow: reconcileMultiDeviceNowMock,
		isGroupDocumentPullUnresolved: isGroupDocumentPullUnresolvedMock
	};
});

import {
	ingestChatGroupMessages,
	probeSealedMessage,
	nextUnopenedCursor,
	unrecoveredDropHorizon,
	type GroupMessageIngestionTarget
} from './chatGroupMessages.svelte';

describe('nextUnopenedCursor()', () => {
	const failed = (cursor: number) => ({
		cursor,
		createdAt: 1,
		detail: 'Sealed payload decrypt failed: invalid tag'
	});

	test('moves to the next sealed failure that still has no row', () => {
		expect(nextUnopenedCursor([failed(334), failed(336)], new Set([334]), 334)).toBe(336);
	});

	test('clears when every later failure has a row', () => {
		expect(nextUnopenedCursor([failed(334), failed(336)], new Set([336]), 334)).toBeUndefined();
	});

	test('ignores inner-MLS failures and cursors already behind', () => {
		expect(
			nextUnopenedCursor(
				[failed(330), { cursor: 336, createdAt: 1, detail: 'Fatal MLS decryption failure' }],
				new Set(),
				334
			)
		).toBeUndefined();
	});
});

describe('ingestChatGroupMessages()', () => {
	beforeEach(() => {
		processMessageMock.mockReset();
		mlsMessageDecoderMock.mockReset();
		mlsMessageDecoderMock.mockReturnValue([
			{ wireformat: 2, privateMessage: { epoch: 0n, contentType: 1 } },
			1
		]);
		decodeKeyPackageIdentityMock.mockReset();
		getCordnGroupMetadataFromExtensionsMock.mockReset();
		vi.mocked(decryptGroupPayloadBase64).mockReset();
		vi.mocked(decryptGroupPayloadBase64).mockImplementation(async ({ encryptedBase64 }) => ({
			opaqueMessageBase64: encryptedBase64
		}));
	});

	test('records admin-policy rejections as sync issues', async () => {
		processMessageMock.mockResolvedValueOnce({
			kind: 'newState',
			actionTaken: 'reject'
		});

		const group = {
			state: {
				ratchetTree: [],
				groupMetadata: { name: 'demo', adminPubkeys: ['aa'.repeat(32)] }
			} as never,
			metadata: { name: 'demo', adminPubkeys: ['aa'.repeat(32)] },
			lastCursor: 0,
			fetchCursor: 0,
			messages: [],
			syncIssues: []
		};

		const result = await ingestChatGroupMessages({
			group,
			messages: [{ cursor: 7, createdAt: 130, opaqueMessageBase64: 'unauthorized-admin-commit' }]
		});

		expect(result.issues).toEqual([
			{
				cursor: 7,
				createdAt: 130,
				detail: 'Rejected unauthorized admin action in group demo'
			}
		]);
		expect(group.syncIssues).toEqual(result.issues);
		expect(group.fetchCursor).toBe(7);
		expect(group.lastCursor).toBe(7);
	});

	test('skips a sibling commit (own shared leaf) instead of self-removing', async () => {
		// spec/applications/multi-device.md §10: a Commit from our own shared leaf
		// must be skipped, not ingested. processMessage invokes the callback with
		// the Commit's senderLeafIndex before applying the UpdatePath; the guard
		// throws a sentinel that the loop turns into a skip (cursor advances, a
		// sync issue is recorded, the group stays active and is NOT poisoned).
		const ownPubkey = 'ab'.repeat(32);
		// MLS ratchet-tree convention (see chatAdminPolicy.test.ts): a leaf at
		// tree index i has leafIndex i/2. Put our identity at leafIndex 1
		// (tree index 2) and have the Commit arrive from that leaf.
		const ratchetTree = [
			undefined,
			undefined,
			{
				nodeType: 1,
				leaf: { credential: { identity: new TextEncoder().encode(ownPubkey) } }
			}
		];

		processMessageMock.mockImplementationOnce(async ({ callback }) => {
			// Authorization callback fires before the UpdatePath is applied.
			await callback?.({ kind: 'commit', senderLeafIndex: 1 } as never);
			return { kind: 'newState', actionTaken: 'accept' } as never;
		});

		const group = {
			state: {
				groupContext: { epoch: 1n },
				ratchetTree,
				groupMetadata: { name: 'demo', adminPubkeys: [] }
			} as never,
			metadata: { name: 'demo' },
			lastCursor: 0,
			fetchCursor: 0,
			messages: [],
			syncIssues: [],
			lineCursor: 4,
			status: 'active' as const
		};

		const result = await ingestChatGroupMessages({
			group,
			localStablePubkey: ownPubkey,
			messages: [{ cursor: 9, createdAt: 200, opaqueMessageBase64: 'sibling-commit' }]
		});

		expect(group.status).toBe('active');
		expect(result.poisoned).toBe(false);
		expect(result.removedLocalMember).toBe(false);
		expect(group.fetchCursor).toBe(9);
		expect(group.lastCursor).toBe(9);
		// The old line proof does not survive a missed epoch transition.
		expect(group.lineCursor).toBeUndefined();
		expect(result.issues).toHaveLength(1);
		expect(result.issues[0]?.cursor).toBe(9);
		expect(result.issues[0]?.detail).toMatch(/sibling commit/i);
	});

	test('synthesizes system messages for a skipped sibling commit from its proposals', async () => {
		// spec/applications/multi-device.md §10: the Commit can't be ingested
		// (UpdatePath private keys are committer-only), but its proposals are
		// authenticated data and carry the member/metadata changes. The skip path
		// must still build the presentation messages — otherwise own-account Adds
		// and name changes never show on linked devices (only other members' do).
		const ownPubkey = 'ab'.repeat(32);
		const addedPubkey = 'cd'.repeat(32);
		decodeKeyPackageIdentityMock.mockReturnValue(addedPubkey);
		getCordnGroupMetadataFromExtensionsMock.mockReturnValue({ name: 'renamed' });

		// MLS ratchet-tree convention (chatAdminPolicy.test.ts): a leaf at tree
		// index i has leafIndex i/2. Own identity at leafIndex 1 (tree index 2)
		// → the Commit arrives from our own shared leaf (a sibling Commit).
		const ratchetTree = [
			undefined,
			undefined,
			{
				nodeType: 1,
				leaf: { credential: { identity: new TextEncoder().encode(ownPubkey) } }
			}
		];

		processMessageMock.mockImplementationOnce(async ({ callback }) => {
			// Authorization callback fires before the UpdatePath is applied.
			await callback?.({
				kind: 'commit',
				senderLeafIndex: 1,
				proposals: [
					{ proposal: { proposalType: 1, add: { keyPackage: {} } }, senderLeafIndex: 1 },
					{
						proposal: { proposalType: 7, groupContextExtensions: { extensions: [] } },
						senderLeafIndex: 1
					}
				]
			} as never);
			return { kind: 'newState', actionTaken: 'accept' } as never;
		});

		const group = {
			state: {
				groupContext: { epoch: 1n },
				ratchetTree,
				groupMetadata: { name: 'demo', adminPubkeys: [] }
			} as never,
			metadata: { name: 'demo' },
			lastCursor: 0,
			fetchCursor: 0,
			messages: [],
			syncIssues: [],
			status: 'active' as const
		};

		const result = await ingestChatGroupMessages({
			group,
			localStablePubkey: ownPubkey,
			messages: [{ cursor: 9, createdAt: 200, opaqueMessageBase64: 'sibling-commit' }]
		});

		// The skip still applies: cursor advances, group stays active, issue recorded.
		expect(group.status).toBe('active');
		expect(result.poisoned).toBe(false);
		expect(group.fetchCursor).toBe(9);
		expect(result.issues.some((i) => /sibling commit/i.test(i.detail))).toBe(true);

		// And the system messages are synthesized from the proposals:
		expect(result.received).toHaveLength(2);
		const added = result.received.find((m) => m.content.includes('"member-added"'));
		expect(added).toBeDefined();
		expect(added?.sender).toBe(ownPubkey);
		// id parity with the state-diff path the committer's own device uses:
		expect(added?.id).toBe(`system:9:member-added:${addedPubkey}`);
		const renamed = result.received.find((m) => m.content.includes('"metadata-changed"'));
		expect(renamed).toBeDefined();
		expect(renamed?.id).toBe('system:9:metadata-changed');
		expect(renamed?.sender).toBe(ownPubkey);
		expect(renamed?.content).toContain('renamed');
	});

	test('a sibling-commit synthesis failure never breaks the skip or recovery', async () => {
		// The sibling-skip synthesis is presentation-only and best-effort: a throw
		// (e.g. an unexpected key-package credential) must NOT abort ingest — ingest
		// runs inside catchUpGroupFromChain's unguarded replay loop, where a throw
		// would silently lose the offline message gap. The skip still applies.
		const ownPubkey = 'ab'.repeat(32);
		decodeKeyPackageIdentityMock.mockImplementationOnce(() => {
			throw new Error('Only BasicCredential key packages are supported');
		});

		const ratchetTree = [
			undefined,
			undefined,
			{
				nodeType: 1,
				leaf: { credential: { identity: new TextEncoder().encode(ownPubkey) } }
			}
		];

		processMessageMock.mockImplementationOnce(async ({ callback }) => {
			await callback?.({
				kind: 'commit',
				senderLeafIndex: 1,
				proposals: [{ proposal: { proposalType: 1, add: { keyPackage: {} } }, senderLeafIndex: 1 }]
			} as never);
			return { kind: 'newState', actionTaken: 'accept' } as never;
		});

		const group = {
			state: {
				groupContext: { epoch: 1n },
				ratchetTree,
				groupMetadata: { name: 'demo', adminPubkeys: [] }
			} as never,
			metadata: { name: 'demo' },
			lastCursor: 0,
			fetchCursor: 0,
			messages: [],
			syncIssues: [],
			status: 'active' as const
		};

		const result = await ingestChatGroupMessages({
			group,
			localStablePubkey: ownPubkey,
			messages: [{ cursor: 9, createdAt: 200, opaqueMessageBase64: 'sibling-commit' }]
		});

		// No throw propagates; the skip still applies (cursor advances, active, issue):
		expect(group.status).toBe('active');
		expect(result.poisoned).toBe(false);
		expect(group.fetchCursor).toBe(9);
		expect(result.issues.some((i) => /sibling commit/i.test(i.detail))).toBe(true);
		// And the failed synthesis added no message:
		expect(result.received).toHaveLength(0);
	});

	test('skips an ahead-of-local-epoch message when MD is active (no poison)', async () => {
		// spec/applications/multi-device.md §10: behind a sibling Commit or
		// pre-reconcile, an app message at a newer epoch is undecryptable here.
		// The group document owns that epoch, so skip + await fast-forward;
		// never poison (would silently fork the device out of the group).
		mlsMessageDecoderMock.mockReturnValue([
			{ wireformat: 2, privateMessage: { epoch: 7n, contentType: 1 } },
			1
		]);
		processMessageMock.mockRejectedValueOnce(new Error('OperationError: The operation failed'));

		const group = {
			state: {
				groupContext: { epoch: 5n },
				ratchetTree: [],
				groupMetadata: { name: 'demo', adminPubkeys: [] }
			} as never,
			metadata: { name: 'demo' },
			lastCursor: 0,
			fetchCursor: 0,
			messages: [],
			syncIssues: [],
			status: 'active' as const
		};

		const result = await ingestChatGroupMessages({
			group,
			mdActive: true,
			messages: [{ cursor: 11, createdAt: 300, opaqueMessageBase64: 'ahead-app-message' }]
		});

		expect(group.status).toBe('active');
		expect(result.poisoned).toBe(false);
		// Cursor is NOT advanced: the message stays re-fetchable so a chained
		// catch-up (spec §8.5) can recover it once the chain state arrives.
		expect(group.fetchCursor).toBe(0);
		expect(group.lastCursor).toBe(0);
		expect(result.issues).toHaveLength(1);
		expect(result.issues[0]?.cursor).toBe(11);
		expect(result.issues[0]?.detail).toMatch(/ahead of local epoch 5/i);
	});

	test('dedups the ahead-of-epoch advisory issue across re-fetches (cursor not advanced)', async () => {
		// Because the cursor is left at the decrypt frontier, a backlog re-fetch
		// (e.g. reconnect) re-delivers the same ahead-of-epoch cursor until
		// catch-up resolves it. The advisory issue must not pile up per re-fetch.
		mlsMessageDecoderMock.mockReturnValue([
			{ wireformat: 2, privateMessage: { epoch: 7n, contentType: 1 } },
			1
		]);
		processMessageMock.mockRejectedValue(new Error('OperationError: The operation failed'));

		const group = {
			state: {
				groupContext: { epoch: 5n },
				ratchetTree: [],
				groupMetadata: { name: 'demo', adminPubkeys: [] }
			} as never,
			metadata: { name: 'demo' },
			lastCursor: 0,
			fetchCursor: 0,
			messages: [],
			syncIssues: [] as Array<{ cursor: number; createdAt: number; detail: string }>,
			status: 'active' as const
		};

		const msg = { cursor: 11, createdAt: 300, opaqueMessageBase64: 'ahead-app-message' };
		await ingestChatGroupMessages({ group, mdActive: true, messages: [msg] });
		await ingestChatGroupMessages({ group, mdActive: true, messages: [msg] });

		expect(group.syncIssues.filter((i) => i.cursor === 11)).toHaveLength(1);
		expect(group.fetchCursor).toBe(0);
	});

	test('poisons on the same ahead-of-local-epoch message when MD is inactive', async () => {
		// The MD gate is precise: without multi-device there is no document
		// rescue, so an undecryptable ahead-of-local message is a genuine
		// corruption signal and the group is poisoned as before.
		mlsMessageDecoderMock.mockReturnValue([
			{ wireformat: 2, privateMessage: { epoch: 7n, contentType: 1 } },
			1
		]);
		processMessageMock.mockRejectedValueOnce(new Error('OperationError: The operation failed'));

		const group = {
			state: {
				groupContext: { epoch: 5n },
				ratchetTree: [],
				groupMetadata: { name: 'demo', adminPubkeys: [] }
			} as never,
			metadata: { name: 'demo' },
			lastCursor: 0,
			fetchCursor: 0,
			messages: [],
			syncIssues: [],
			status: 'active' as const,
			poisonedAtCursor: undefined as number | undefined
		};

		const result = await ingestChatGroupMessages({
			group,
			mdActive: false,
			messages: [{ cursor: 11, createdAt: 300, opaqueMessageBase64: 'ahead-app-message' }]
		});

		expect(result.poisoned).toBe(true);
		expect(group.status).toBe('poisoned');
		expect(group.poisonedAtCursor).toBe(11);
	});

	test('an unseal failure with MD active leaves the cursor at the decrypt frontier', async () => {
		// spec §10.6: the seal hides the epoch, so a device behind a sibling
		// Commit cannot distinguish "ahead of my epoch" from "corrupt" at the
		// unseal layer. Mirror the epoch-ahead branch: skip WITHOUT advancing
		// the cursor so a post-fast-forward re-fetch retries the message, and
		// dedup the advisory issue across re-fetches (cursor not advanced → the
		// message re-delivers until catch-up resolves it).
		vi.mocked(decryptGroupPayloadBase64).mockRejectedValue(new Error('decryption failed'));

		const group = {
			state: {
				groupContext: { epoch: 5n },
				ratchetTree: [],
				groupMetadata: { name: 'demo', adminPubkeys: [] }
			} as never,
			metadata: { name: 'demo' },
			lastCursor: 0,
			fetchCursor: 0,
			messages: [],
			syncIssues: [] as Array<{ cursor: number; createdAt: number; detail: string }>,
			status: 'active' as const
		};

		const msg = { cursor: 11, createdAt: 300, opaqueMessageBase64: 'sealed-ahead-message' };
		const first = await ingestChatGroupMessages({ group, mdActive: true, messages: [msg] });
		await ingestChatGroupMessages({ group, mdActive: true, messages: [msg] });

		expect(first.issues).toHaveLength(1);
		expect(first.issues[0]?.detail).toMatch(/sealed payload decrypt failed/i);
		expect(group.fetchCursor).toBe(0);
		expect(group.lastCursor).toBe(0);
		expect(group.syncIssues.filter((i) => i.cursor === 11)).toHaveLength(1);
		expect(group.status).toBe('active');
	});

	test('an unseal failure without MD keeps fail-and-advance', async () => {
		// Single-device has no document rescue: advance past the failure and
		// record the issue (the original behavior).
		vi.mocked(decryptGroupPayloadBase64).mockRejectedValue(new Error('decryption failed'));

		const group = {
			state: {
				groupContext: { epoch: 5n },
				ratchetTree: [],
				groupMetadata: { name: 'demo', adminPubkeys: [] }
			} as never,
			metadata: { name: 'demo' },
			lastCursor: 0,
			fetchCursor: 0,
			messages: [],
			syncIssues: [] as Array<{ cursor: number; createdAt: number; detail: string }>,
			status: 'active' as const
		};

		const result = await ingestChatGroupMessages({
			group,
			mdActive: false,
			messages: [{ cursor: 11, createdAt: 300, opaqueMessageBase64: 'sealed-ahead-message' }]
		});

		expect(result.issues).toHaveLength(1);
		expect(result.issues[0]?.detail).toMatch(/sealed payload decrypt failed/i);
		expect(group.fetchCursor).toBe(11);
		expect(group.lastCursor).toBe(11);
	});

	test('a re-delivered cursor replaces its sync issue instead of duplicating it', async () => {
		// Regression (info-page render crash): a cursor that fails, then is
		// re-delivered after a fetch-cursor regression (backlog re-fetch from an
		// older watermark), used to append a SECOND issue with the same cursor.
		// The info page renders sync issues keyed by cursor — duplicate keys
		// threw each_key_duplicate and tore down the whole render tree.
		vi.mocked(decryptGroupPayloadBase64)
			.mockRejectedValueOnce(new Error('decryption failed'))
			.mockRejectedValueOnce(new Error('decryption failed again'));

		const group = {
			state: {
				groupContext: { epoch: 5n },
				ratchetTree: [],
				groupMetadata: { name: 'demo', adminPubkeys: [] }
			} as never,
			metadata: { name: 'demo' },
			lastCursor: 0,
			fetchCursor: 0,
			messages: [],
			syncIssues: [] as Array<{ cursor: number; createdAt: number; detail: string }>,
			status: 'active' as const
		};

		const msg = { cursor: 11, createdAt: 300, opaqueMessageBase64: 'sealed-message' };
		await ingestChatGroupMessages({ group, mdActive: false, messages: [msg] });
		// Backlog re-fetch from an older watermark: the same cursor fails again.
		group.fetchCursor = 0;
		group.lastCursor = 0;
		await ingestChatGroupMessages({ group, mdActive: false, messages: [msg] });

		const issues = group.syncIssues.filter((i) => i.cursor === 11);
		expect(issues).toHaveLength(1);
		expect(issues[0]?.detail).toMatch(/decryption failed again/);
	});
});

describe('spec §10.6 unseal-failure rescue + bounded hold', () => {
	function makeGroup(id: string) {
		return {
			id,
			state: {
				ratchetTree: [],
				groupMetadata: { name: 'demo', adminPubkeys: [] }
			} as never,
			metadata: { name: 'demo' },
			lastCursor: 0,
			fetchCursor: 0,
			messages: [],
			syncIssues: [] as { cursor: number; createdAt: number; detail: string }[]
		};
	}

	/** runUnsealRescue is fire-and-forget: await the reconcile call, then flush
	 *  its .then (which releases the holds on a converged rescue). */
	async function flushRescue(): Promise<void> {
		await vi.waitFor(() => expect(reconcileMultiDeviceNowMock).toHaveBeenCalled());
		await new Promise((resolve) => setTimeout(resolve, 0));
	}

	beforeEach(() => {
		reconcileMultiDeviceNowMock.mockClear();
		isGroupDocumentPullUnresolvedMock.mockReset();
		isGroupDocumentPullUnresolvedMock.mockReturnValue(false);
	});

	test('a converged rescue advances past permanently unopenable payloads (bounded hold)', async () => {
		// Converged rescue: applied no new state → the payloads are unopenable for
		// good and the hold must release (the incident's stall class).
		reconcileMultiDeviceNowMock.mockResolvedValue({
			status: 'ok',
			counts: { seeded: 0, fastForwarded: 0, skipped: 3, dropped: 0, ignored: 0 }
		});
		vi.mocked(decryptGroupPayloadBase64).mockRejectedValue(new Error('invalid tag'));

		const group = makeGroup('gid-bounded-hold');
		const messages = [7, 8, 9].map((cursor) => ({
			cursor,
			createdAt: 100 + cursor,
			opaqueMessageBase64: 'sealed'
		}));

		// Three unseal failures → the K=3 streak fires the rescue; meanwhile the
		// cursor HOLDS at the decrypt frontier so a post-fast-forward re-fetch can
		// still retry these messages.
		await ingestChatGroupMessages({ group, messages, mdActive: true });
		expect(group.fetchCursor).toBe(0);
		expect(reconcileMultiDeviceNowMock).toHaveBeenCalledTimes(1);
		await flushRescue();

		// Convergence proved → the next pass records + advances past them.
		await ingestChatGroupMessages({ group, messages: messages.slice(0, 1), mdActive: true });
		expect(group.fetchCursor).toBe(7);
		// Notification honesty: unopenable payloads never inflate the message list
		// (unread counts) — they live in syncIssues only.
		expect(group.messages).toHaveLength(0);
		expect(group.syncIssues.map((issue) => issue.cursor).sort((a, b) => a - b)).toEqual([7, 8, 9]);
	});

	test('holds while a document fetch is unresolved, even after a converged rescue', async () => {
		reconcileMultiDeviceNowMock.mockResolvedValue({
			status: 'ok',
			counts: { seeded: 0, fastForwarded: 0, skipped: 3, dropped: 0, ignored: 0 }
		});
		isGroupDocumentPullUnresolvedMock.mockReturnValue(true); // spec §8: not converged
		vi.mocked(decryptGroupPayloadBase64).mockRejectedValue(new Error('invalid tag'));

		const group = makeGroup('gid-hold-unresolved');
		const messages = [7, 8, 9].map((cursor) => ({
			cursor,
			createdAt: 100 + cursor,
			opaqueMessageBase64: 'sealed'
		}));
		await ingestChatGroupMessages({ group, messages, mdActive: true });
		await flushRescue();

		await ingestChatGroupMessages({ group, messages: messages.slice(0, 1), mdActive: true });
		expect(group.fetchCursor).toBe(0); // still holding — a fetch is failing
	});
});

describe('unrecoveredDropHorizon', () => {
	// The drop class keys on this detail prefix (shared by writer and matchers).
	const DROP_DETAIL = 'Sealed payload decrypt failed: test';

	function issue(cursor: number, detail = DROP_DETAIL, recovered = false) {
		return { cursor, createdAt: cursor, detail, recovered };
	}

	test('no drop-class issues means no horizon', () => {
		expect(
			unrecoveredDropHorizon({
				syncIssues: [issue(5, 'some other problem')],
				messages: [{ cursor: 1 }]
			})
		).toBeUndefined();
	});

	test('an unrecovered drop issue with no row is the horizon', () => {
		expect(
			unrecoveredDropHorizon({
				syncIssues: [issue(7), issue(3)],
				messages: [{ cursor: 1 }]
			})
		).toBe(3);
	});

	test('issues whose row arrived, and recovered issues, are skipped', () => {
		expect(
			unrecoveredDropHorizon({
				syncIssues: [issue(7), issue(3, DROP_DETAIL, true)],
				messages: [{ cursor: 7 }]
			})
		).toBeUndefined();
	});
});

describe('healed floor (resolved unopenable evidence)', () => {
	function makeGroup(healedCursor?: number): GroupMessageIngestionTarget {
		return {
			state: {
				groupContext: { epoch: 5n },
				ratchetTree: [],
				groupMetadata: { name: 'demo', adminPubkeys: [] }
			} as never,
			metadata: { name: 'demo' },
			lastCursor: 0,
			fetchCursor: 0,
			messages: [],
			syncIssues: [],
			healedCursor
		};
	}

	const message = (cursor: number) => ({
		cursor,
		createdAt: 100 + cursor,
		opaqueMessageBase64: 'sealed'
	});

	beforeEach(() => {
		vi.mocked(decryptGroupPayloadBase64).mockReset();
		vi.mocked(decryptGroupPayloadBase64).mockRejectedValue(new Error('invalid tag'));
		isGroupDocumentPullUnresolvedMock.mockReturnValue(false);
	});

	test('an old unopenable cursor below the mark records nothing and never holds the stream', async () => {
		const group = makeGroup(9);
		const result = await ingestChatGroupMessages({
			group,
			messages: [message(7), message(8)],
			mdActive: true
		});

		expect(result.issues).toEqual([]);
		expect(group.syncIssues).toEqual([]);
		expect(group.staleMark).toBeUndefined();
		expect(group.firstUnopenedCursor).toBeUndefined();
		expect(group.fetchCursor).toBe(8);
	});

	test('a failure above the mark re-raises the evidence', async () => {
		const group = makeGroup(9);
		await ingestChatGroupMessages({ group, messages: [message(7), message(11)], mdActive: false });

		expect(group.firstUnopenedCursor).toBe(11);
		expect(group.staleMark).toEqual({ cursor: 11, unopenableCount: 1 });
		expect(group.syncIssues.map((issue) => issue.cursor)).toEqual([11]);
	});

	test('on the group line (lineCursor, no behind marks) an unopenable payload moves past without behind marks', async () => {
		const group = { ...makeGroup(undefined), lineCursor: 105 };
		const result = await ingestChatGroupMessages({
			group,
			messages: [message(106)],
			mdActive: true
		});

		expect(group.fetchCursor).toBe(106);
		expect(group.staleMark).toBeUndefined();
		expect(group.firstUnopenedCursor).toBeUndefined();
		expect(result.issues[0]?.detail).toMatch(/keys this group does not use/);
	});

	test('lineCursor does NOT move past unopenable payloads while a sibling Commit is skipped', async () => {
		const group = {
			...makeGroup(undefined),
			id: 'sibling-skip-hold-test',
			lineCursor: 105,
			skippedSiblingCommit: { epoch: '5', cursor: 105 }
		};
		await ingestChatGroupMessages({ group, messages: [message(106)], mdActive: true });

		expect(group.staleMark).toEqual({ cursor: 106, unopenableCount: 1 });
		expect(group.fetchCursor).toBeLessThan(106);
	});
});

describe('leaf-bound sender verification', () => {
	const ALICE = '11'.repeat(32);
	const BOB = '22'.repeat(32);
	const CAROL = '33'.repeat(32);
	const enc = new TextEncoder();

	const ratchetTree = [
		{ nodeType: 1, leaf: { credential: { credentialType: 1, identity: enc.encode(ALICE) } } },
		undefined,
		{ nodeType: 1, leaf: { credential: { credentialType: 1, identity: enc.encode(BOB) } } },
		undefined,
		{ nodeType: 1, leaf: { credential: { credentialType: 1, identity: enc.encode(CAROL) } } }
	];

	function envelopeBytes(pubkey: string, content = 'hi', overrides: Record<string, unknown> = {}) {
		const base = { pubkey, created_at: 1700000000, kind: 9, tags: [], content };
		const id = 'id' in overrides ? (overrides.id as string) : getEventHash(base);
		const { id: _omitId, sig, ...rest } = overrides;
		return enc.encode(
			JSON.stringify({ ...base, id, ...rest, ...(sig !== undefined ? { sig } : {}) })
		);
	}

	function nextState(epoch = 0n, extra: Record<string, unknown> = {}) {
		return {
			groupContext: { epoch },
			ratchetTree,
			historicalReceiverData: new Map(),
			...extra
		};
	}

	function makeGroup(epoch = 0n, stateExtra: Record<string, unknown> = {}) {
		return {
			state: nextState(epoch, stateExtra) as never,
			metadata: { name: 'demo' },
			lastCursor: 0,
			fetchCursor: 0,
			messages: [] as GroupMessageIngestionTarget['messages'],
			syncIssues: [] as GroupMessageIngestionTarget['syncIssues'],
			status: 'active' as const
		} as unknown as GroupMessageIngestionTarget & { staleMark?: unknown; status: string };
	}

	function queueAppMessage(messageBytes: Uint8Array, aad: Uint8Array, senderLeafIndex: number) {
		processMessageMock.mockResolvedValueOnce({
			kind: 'applicationMessage',
			message: messageBytes,
			newState: nextState(),
			aad,
			senderLeafIndex
		} as never);
	}

	beforeEach(() => {
		processMessageMock.mockReset();
		mlsMessageDecoderMock.mockReset();
		mlsMessageDecoderMock.mockReturnValue([
			{ wireformat: 2, privateMessage: { epoch: 0n, contentType: 1 } },
			1
		]);
		vi.mocked(decryptGroupPayloadBase64).mockReset();
		vi.mocked(decryptGroupPayloadBase64).mockImplementation(async ({ encryptedBase64 }) => ({
			opaqueMessageBase64: encryptedBase64
		}));
	});

	test('stores a message only when leaf credential, AAD and envelope pubkey all match', async () => {
		const group = makeGroup();
		queueAppMessage(envelopeBytes(BOB, 'genuine'), enc.encode(BOB), 1);

		const result = await ingestChatGroupMessages({
			group,
			localStablePubkey: ALICE,
			messages: [{ cursor: 1, createdAt: 10, opaqueMessageBase64: 'msg-1' }]
		});

		expect(result.received).toHaveLength(1);
		expect(group.messages[0]?.sender).toBe(BOB);
		expect(group.messages[0]?.content).toBe('genuine');
		expect(group.syncIssues).toHaveLength(0);
	});

	test('drops a validly signed MLS message carrying another account in AAD and event.pubkey, without wedging sync', async () => {
		const group = makeGroup();
		// Carol's leaf (2) signs the MLS frame, but claims Bob in both AAD and event.
		queueAppMessage(envelopeBytes(BOB, 'forged'), enc.encode(BOB), 2);
		queueAppMessage(envelopeBytes(CAROL, 'genuine after forge'), enc.encode(CAROL), 2);

		const result = await ingestChatGroupMessages({
			group,
			localStablePubkey: ALICE,
			messages: [
				{ cursor: 1, createdAt: 10, opaqueMessageBase64: 'forged' },
				{ cursor: 2, createdAt: 11, opaqueMessageBase64: 'genuine' }
			]
		});

		expect(result.poisoned).toBe(false);
		expect(group.status).toBe('active');
		expect(group.staleMark).toBeUndefined();
		expect(group.fetchCursor).toBe(2);
		expect(group.messages.map((m) => m.content)).toEqual(['genuine after forge']);
		expect(group.messages[0]?.sender).toBe(CAROL);
		expect(group.syncIssues).toHaveLength(1);
		expect(group.syncIssues[0]?.detail).not.toMatch(/^Sealed payload decrypt failed/);
		expect(unrecoveredDropHorizon(group)).toBeUndefined();
	});

	test('drops every malformed variant without throwing and keeps processing later rows', async () => {
		const group = makeGroup();
		queueAppMessage(enc.encode('not json'), enc.encode(CAROL), 2);
		queueAppMessage(envelopeBytes(CAROL), new Uint8Array(), 2); // empty AAD
		queueAppMessage(envelopeBytes(CAROL), enc.encode('ab'), 2); // short hex AAD
		queueAppMessage(envelopeBytes(CAROL, 'x', { id: '00'.repeat(32) }), enc.encode(CAROL), 2);
		queueAppMessage(envelopeBytes(CAROL, 'x', { sig: 'aa'.repeat(64) }), enc.encode(CAROL), 2);
		queueAppMessage(envelopeBytes(CAROL, 'x', { tags: 'not-array' }), enc.encode(CAROL), 2);
		// AAD matches Carol's leaf (leafIndex 2), but envelope names Bob.
		queueAppMessage(envelopeBytes(BOB), enc.encode(CAROL), 2);
		queueAppMessage(envelopeBytes(CAROL, 'final valid'), enc.encode(CAROL), 2);

		const result = await ingestChatGroupMessages({
			group,
			localStablePubkey: ALICE,
			messages: [1, 2, 3, 4, 5, 6, 7, 8].map((cursor) => ({
				cursor,
				createdAt: 10 + cursor,
				opaqueMessageBase64: `m-${cursor}`
			}))
		});

		expect(result.received.map((m) => m.content)).toEqual(['final valid']);
		expect(group.fetchCursor).toBe(8);
		expect(group.syncIssues).toHaveLength(7);
		expect(group.status).toBe('active');
	});

	test('verifies a former-epoch sender against the former epoch ratchet tree', async () => {
		const group = makeGroup(1n, {
			historicalReceiverData: new Map([[0n, { ratchetTree }]])
		});
		mlsMessageDecoderMock.mockReturnValue([
			{ wireformat: 2, privateMessage: { epoch: 0n, contentType: 1 } },
			1
		]);
		processMessageMock.mockResolvedValueOnce({
			kind: 'applicationMessage',
			message: envelopeBytes(CAROL, 'former epoch genuine'),
			newState: nextState(1n, { historicalReceiverData: new Map([[0n, { ratchetTree }]]) }),
			aad: enc.encode(CAROL),
			senderLeafIndex: 2
		} as never);
		processMessageMock.mockResolvedValueOnce({
			kind: 'applicationMessage',
			message: envelopeBytes(BOB, 'former epoch forged'),
			newState: nextState(1n, { historicalReceiverData: new Map([[0n, { ratchetTree }]]) }),
			aad: enc.encode(BOB),
			senderLeafIndex: 2
		} as never);

		const result = await ingestChatGroupMessages({
			group,
			localStablePubkey: ALICE,
			messages: [
				{ cursor: 1, createdAt: 10, opaqueMessageBase64: 'f1' },
				{ cursor: 2, createdAt: 11, opaqueMessageBase64: 'f2' }
			]
		});

		expect(result.received.map((m) => m.content)).toEqual(['former epoch genuine']);
		expect(group.fetchCursor).toBe(2);
	});

	test('probeSealedMessage never treats an unresolved leaf identity as a third party', async () => {
		processMessageMock.mockResolvedValueOnce({
			kind: 'applicationMessage',
			message: envelopeBytes(BOB),
			newState: nextState(),
			aad: enc.encode(ALICE), // even with self AAD, blank leaf must not flip thirdParty
			senderLeafIndex: 99 // outside the tree -> no leaf credential
		} as never);
		const probe = await probeSealedMessage({
			state: nextState() as never,
			sealedMsg64: 'sealed',
			localStablePubkey: ALICE
		});
		expect(probe.opened).toBe(true);
		expect(probe.thirdParty).toBe(false);
	});
});
