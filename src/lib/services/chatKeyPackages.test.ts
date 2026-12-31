import { beforeEach, describe, expect, test, vi } from 'vitest';

const toB64 = (text: string) => btoa(text);
import {
	CoordinatorReadBackoffError,
	isCoordinatorReadBackoffError
} from './coordinatorHealth.svelte';
import type { StoredKeyPackageRecord } from './chatKeyPackages.svelte';

const withCoordinatorClientMock = vi.fn(
	<T>(_account: unknown, _coordinatorKey: string, operation: (client: T) => Promise<unknown>) =>
		operation({ RemoveKeyPackages: vi.fn().mockResolvedValue({}) } as unknown as T)
);
const publishKeyPackageMock = vi.fn().mockResolvedValue({ last_resort: true });
const withCoordinatorClientRetryMock = vi.fn(
	<T>(_account: unknown, _coordinatorKey: string, operation: (client: T) => Promise<unknown>) =>
		operation({ PublishKeyPackage: publishKeyPackageMock } as unknown as T)
);
const requireActiveAccountMock = vi.fn(() => ({ pubkey: 'aa'.repeat(32) }));
const fetchQueryMock = vi.fn();
const fetchCoordinatorAvailableKeyPackagesMock = vi.fn().mockResolvedValue([]);
const invalidateQueriesMock = vi.fn().mockResolvedValue(undefined);

const listStoredKeyPackagesMock = vi.fn().mockResolvedValue([]);
const markCoordinatorUsedMock = vi.fn();
const listKnownCoordinatorKeysMock = vi.fn((): string[] => []);
const retireAutoCoverageMock = vi.fn();
const isAutoCoverageRetiredMock = vi.fn((_owner: string, _coordinator: string): boolean => false);
const hasUnpublishedLastResortChangeMock = vi.fn((): boolean => false);
const keyPackageDecoderMock = vi.fn();
const privateKeyPackageDecoderMock = vi.fn();
const makeKeyPackageRefMock = vi.fn();
const generateKeyPackageWithKeyMock = vi.fn();
const keygenMock = vi.fn();
const requestAccountIdentityProofMock = vi.fn();
const getCachedOwnProofMock = vi.fn();
const cacheOwnProofMock = vi.fn();
const buildProofLeafExtensionsMock = vi.fn();
const encodeMock = vi.fn();
const isLastResortKeyPackageMock = vi.fn();

vi.mock('ts-mls', async () => {
	const actual = await vi.importActual<typeof import('ts-mls')>('ts-mls');
	return {
		...actual,
		keyPackageDecoder: keyPackageDecoderMock,
		privateKeyPackageDecoder: privateKeyPackageDecoderMock,
		makeKeyPackageRef: makeKeyPackageRefMock,
		generateKeyPackageWithKey: generateKeyPackageWithKeyMock,
		encode: encodeMock
	};
});

vi.mock('$app/environment', () => ({ browser: false }));

vi.mock('$lib/services/accountManager.svelte', () => ({
	manager: { getActive: () => ({ pubkey: 'aa'.repeat(32) }) }
}));

vi.mock('$lib/services/chatRuntime', () => ({
	requireActiveAccount: requireActiveAccountMock,
	withCoordinatorClient: withCoordinatorClientMock,
	withCoordinatorClientRetry: withCoordinatorClientRetryMock
}));

vi.mock('$lib/services/chatCoordinators.svelte', () => ({
	markCoordinatorUsed: markCoordinatorUsedMock,
	listKnownCoordinatorKeys: listKnownCoordinatorKeysMock,
	retireAutoCoverage: retireAutoCoverageMock,
	isAutoCoverageRetired: isAutoCoverageRetiredMock,
	getCoordinatorLabel: vi.fn((key: string) => `Coordinator ${key.slice(0, 8)}`)
}));

vi.mock('$lib/services/chatWelcomeNotifications.svelte', () => ({
	listKnownCoordinatorKeys: vi.fn(() => [])
}));

vi.mock('$lib/query-client', () => ({
	queryClient: {
		fetchQuery: fetchQueryMock,
		invalidateQueries: invalidateQueriesMock
	}
}));

vi.mock('$lib/queries/chatKeyPackageQueries', () => ({
	fetchCoordinatorAvailableKeyPackages: fetchCoordinatorAvailableKeyPackagesMock
}));

vi.mock('$lib/services/chatMlsUtils', () => ({
	CLI_CIPHERSUITE: 1,
	createCordnMetadataCapabilities: vi.fn(),
	createCredential: vi.fn(),
	ensureLastResortKeyPackageExtension: vi.fn(),
	isLastResortKeyPackage: isLastResortKeyPackageMock,
	getCordnCipherSuite: vi.fn(async () => ({ signature: { keygen: keygenMock } }))
}));

const verifyLeafAccountIdentityProofMock = vi.fn(
	(_identityHex: string, _mlsSignatureKey: Uint8Array, _leafExtensions: readonly unknown[]) => false
);

vi.mock('$lib/services/chatAccountIdentityProof', () => ({
	buildProofLeafExtensions: buildProofLeafExtensionsMock,
	cacheOwnProof: cacheOwnProofMock,
	getCachedOwnProof: getCachedOwnProofMock,
	requestAccountIdentityProof: requestAccountIdentityProofMock,
	verifyLeafAccountIdentityProof: verifyLeafAccountIdentityProofMock
}));

vi.mock('$lib/services/multiDevice.svelte', () => ({
	isMultiDeviceActive: vi.fn(() => false),
	onMetaStateChange: vi.fn(),
	hasUnpublishedLastResortChange: hasUnpublishedLastResortChangeMock
}));

vi.mock('$lib/services/chatStorage', () => ({
	getChatStorage: vi.fn().mockResolvedValue({
		putKeyPackages: vi.fn().mockResolvedValue(undefined),
		listKeyPackages: vi.fn().mockResolvedValue([]),
		deleteKeyPackagesByOwner: vi.fn().mockResolvedValue(undefined),
		listGroups: vi.fn().mockResolvedValue([])
	})
}));

const OWNER = 'aa'.repeat(32);
const COORD_A = 'bb'.repeat(32);
const COORD_B = 'cc'.repeat(32);

/** The key ends with the method then an optional search scope; the coordinator precedes them. */
function coordinatorKeyFromQueryKey(queryKey: readonly string[]): string {
	return queryKey[queryKey.lastIndexOf('available-key-packages') - 1] ?? '';
}

function makeRecord(
	ref: string,
	coordinators: string[],
	overrides: Partial<StoredKeyPackageRecord> = {}
): StoredKeyPackageRecord {
	return {
		id: ref,
		ownerPubkey: OWNER,
		label: ref,
		isLastResort: false,
		keyPackageRef: ref,
		keyPackageBase64: 'AA==',
		privateKeyPackageBase64: 'AA==',
		cipherSuite: '1',
		createdAt: 1,
		publishedCoordinatorKeys: coordinators,
		...overrides
	} as StoredKeyPackageRecord;
}

describe('purgeCoordinatorKeyPackages()', () => {
	beforeEach(() => {
		withCoordinatorClientMock.mockClear();
		invalidateQueriesMock.mockClear();
		fetchQueryMock.mockResolvedValue([]);
	});

	test('removes the coordinator from publish lists and drops only passed deleteRefs', async () => {
		const { chatKeyPackagesStore, purgeCoordinatorKeyPackages } =
			await import('./chatKeyPackages.svelte');

		// reconcile() re-derives publishedCoordinatorKeys from coordinator truth:
		// report kp-shared still available on COORD_B so it survives the sweep.
		fetchQueryMock.mockImplementation((opts: { queryKey: string[] }) => {
			const coordinatorKey = coordinatorKeyFromQueryKey(opts.queryKey);
			return coordinatorKey === COORD_B
				? Promise.resolve([{ pk: OWNER, kp_ref: 'kp-shared' }])
				: Promise.resolve([]);
		});

		chatKeyPackagesStore.keyPackages = [
			makeRecord('kp-only-a', [COORD_A]),
			makeRecord('kp-shared', [COORD_A, COORD_B]),
			makeRecord('kp-other', [COORD_B])
		];

		await purgeCoordinatorKeyPackages(COORD_A, ['kp-only-a']);

		const refs = chatKeyPackagesStore.keyPackages.map((entry) => entry.keyPackageRef);
		expect(refs.sort()).toEqual(['kp-other', 'kp-shared']);
		for (const entry of chatKeyPackagesStore.keyPackages) {
			expect(entry.publishedCoordinatorKeys).not.toContain(COORD_A);
		}
		expect(
			chatKeyPackagesStore.keyPackages.find((e) => e.keyPackageRef === 'kp-shared')!
				.publishedCoordinatorKeys
		).toEqual([COORD_B]);
	});

	test('does not drop publish-orphan records when not in deleteRefs (scoped, not global)', async () => {
		const { chatKeyPackagesStore, purgeCoordinatorKeyPackages } =
			await import('./chatKeyPackages.svelte');

		chatKeyPackagesStore.keyPackages = [
			makeRecord('kp-only-a', [COORD_A]),
			makeRecord('kp-other', [COORD_B])
		];

		await purgeCoordinatorKeyPackages(COORD_A, []);

		// kp-only-a is now a publish-orphan (empty list) but was NOT passed as a
		// consumed ref, so it must survive the scoped purge.
		const orphan = chatKeyPackagesStore.keyPackages.find((e) => e.keyPackageRef === 'kp-only-a');
		expect(orphan).toBeDefined();
		expect(orphan!.publishedCoordinatorKeys).toEqual([]);
	});
});

describe('removeChatKeyPackage()', () => {
	beforeEach(() => {
		withCoordinatorClientMock.mockReset();
		withCoordinatorClientMock.mockImplementation(
			<T>(_account: unknown, _coordinatorKey: string, operation: (client: T) => Promise<unknown>) =>
				operation({ RemoveKeyPackages: vi.fn().mockResolvedValue({}) } as unknown as T)
		);
		invalidateQueriesMock.mockClear();
	});

	test('is idempotent when the coordinator no longer has the key package', async () => {
		const { chatKeyPackagesStore, removeChatKeyPackage } = await import('./chatKeyPackages.svelte');
		chatKeyPackagesStore.keyPackages = [makeRecord('kp-a', [COORD_A, COORD_B])];
		withCoordinatorClientMock.mockRejectedValue(
			new Error('key package not found') // unrecognized "missing" phrasing
		);

		await expect(removeChatKeyPackage('kp-a')).resolves.toBeUndefined();

		// Both coordinators attempted, neither error aborts the rest.
		expect(withCoordinatorClientMock).toHaveBeenCalledTimes(2);
		expect(chatKeyPackagesStore.keyPackages).toHaveLength(0);
		expect(invalidateQueriesMock).toHaveBeenCalled();
	});

	test('attempts every coordinator even when a cached list looks empty', async () => {
		const { chatKeyPackagesStore, removeChatKeyPackage } = await import('./chatKeyPackages.svelte');
		chatKeyPackagesStore.keyPackages = [makeRecord('kp-a', [COORD_A, COORD_B])];

		await removeChatKeyPackage('kp-a');

		// A cached listing may be scoped differently or stale; never let it skip
		// the coordinator delete.
		expect(withCoordinatorClientMock).toHaveBeenCalledTimes(2);
		expect(chatKeyPackagesStore.keyPackages).toHaveLength(0);
	});
});

describe('listZombieKeyPackageRefs()', () => {
	test('consumed + stale-marker KPs are zombies only when remotely absent, never last-resorts', async () => {
		const { chatKeyPackagesStore, listZombieKeyPackageRefs } =
			await import('./chatKeyPackages.svelte');
		chatKeyPackagesStore.keyPackages = [
			makeRecord('kp-a', [COORD_A]),
			{ ...makeRecord('kp-b', [COORD_A]), isLastResort: true },
			makeRecord('kp-c', [COORD_A])
		];
		const consumedRefs = ['kp-a', 'kp-b', 'kp-c'];

		// Without remote data: marked-published KPs are kept (conservative).
		expect(listZombieKeyPackageRefs(consumedRefs)).toEqual([]);

		// With verified remote absence: consumed non-last-resorts are prunable;
		// the last-resort stays exempt.
		const remoteAbsentRefs = new Set(['kp-a', 'kp-b', 'kp-c']);
		expect(listZombieKeyPackageRefs(consumedRefs, { remoteAbsentRefs })).toEqual(['kp-a', 'kp-c']);
	});
});

describe('read-backoff breaker error identity', () => {
	test('matches only the thrown class, not lookalike messages', () => {
		expect(isCoordinatorReadBackoffError(new CoordinatorReadBackoffError())).toBe(true);
		expect(
			isCoordinatorReadBackoffError(
				new Error('Coordinator unreachable (recent failure; retrying soon)')
			)
		).toBe(false);
	});
});

describe('reconcilePublishedKeyPackagesForActiveAccount()', () => {
	beforeEach(() => {
		fetchQueryMock.mockReset();
		fetchQueryMock.mockResolvedValue([]);
	});

	test('keeps publish markers for coordinators that could not be verified', async () => {
		const { chatKeyPackagesStore, reconcilePublishedKeyPackagesForActiveAccount } =
			await import('./chatKeyPackages.svelte');

		// COORD_A unreachable, COORD_B healthy and holding kp-b.
		fetchQueryMock.mockImplementation((opts: { queryKey: string[] }) => {
			const coordinatorKey = coordinatorKeyFromQueryKey(opts.queryKey);
			return coordinatorKey === COORD_A
				? Promise.reject(new Error('coordinator offline'))
				: Promise.resolve([{ pk: OWNER, kp_ref: 'kp-b' }]);
		});

		chatKeyPackagesStore.keyPackages = [
			makeRecord('kp-a', [COORD_A]),
			makeRecord('kp-b', [COORD_B])
		];

		await reconcilePublishedKeyPackagesForActiveAccount();

		// Unverifiable ≠ unpublished: A's marker stays; B's verified marker stays.
		expect(
			chatKeyPackagesStore.keyPackages.find((e) => e.keyPackageRef === 'kp-a')!
				.publishedCoordinatorKeys
		).toEqual([COORD_A]);
		expect(
			chatKeyPackagesStore.keyPackages.find((e) => e.keyPackageRef === 'kp-b')!
				.publishedCoordinatorKeys
		).toEqual([COORD_B]);
	});

	test('drops markers verified absent by a healthy coordinator', async () => {
		const { chatKeyPackagesStore, reconcilePublishedKeyPackagesForActiveAccount } =
			await import('./chatKeyPackages.svelte');

		fetchQueryMock.mockResolvedValue([{ pk: OWNER, kp_ref: 'other' }]);
		chatKeyPackagesStore.keyPackages = [makeRecord('kp-a', [COORD_B])];

		await reconcilePublishedKeyPackagesForActiveAccount();

		expect(
			chatKeyPackagesStore.keyPackages.find((e) => e.keyPackageRef === 'kp-a')!
				.publishedCoordinatorKeys
		).toEqual([]);
	});
});

describe('getLastResortKeyPackageEntry() pick (spec §11.5)', () => {
	beforeEach(async () => {
		const { chatKeyPackagesStore, setLastResortClaimBaseline } =
			await import('./chatKeyPackages.svelte');
		chatKeyPackagesStore.keyPackages = [];
		setLastResortClaimBaseline(undefined);
	});

	test('prefers a published record over a newer unpublished mint', async () => {
		const { chatKeyPackagesStore, getLastResortKeyPackageEntry } =
			await import('./chatKeyPackages.svelte');
		chatKeyPackagesStore.keyPackages = [
			makeRecord('kp-new', [], { isLastResort: true, createdAt: 300, keyPackageBase64: 'kp-new' }),
			makeRecord('kp-published', [COORD_A], {
				isLastResort: true,
				createdAt: 100,
				keyPackageBase64: 'kp-published'
			})
		];
		// The published record is the invite surface; a local-only mint must
		// never displace it in the meta document.
		expect(getLastResortKeyPackageEntry()?.keyPackage).toBe('kp-published');
	});

	test('newest mint wins among published records', async () => {
		const { chatKeyPackagesStore, getLastResortKeyPackageEntry } =
			await import('./chatKeyPackages.svelte');
		chatKeyPackagesStore.keyPackages = [
			makeRecord('kp-old', [COORD_A], {
				isLastResort: true,
				createdAt: 100,
				keyPackageBase64: 'kp-old'
			}),
			makeRecord('kp-new', [COORD_B], {
				isLastResort: true,
				createdAt: 200,
				keyPackageBase64: 'kp-new'
			})
		];
		expect(getLastResortKeyPackageEntry()?.keyPackage).toBe('kp-new');
	});

	test('falls back to an unpublished record when it is the only one', async () => {
		const { chatKeyPackagesStore, getLastResortKeyPackageEntry } =
			await import('./chatKeyPackages.svelte');
		chatKeyPackagesStore.keyPackages = [
			makeRecord('kp-only', [], { isLastResort: true, createdAt: 100, keyPackageBase64: 'kp-only' })
		];
		expect(getLastResortKeyPackageEntry()?.keyPackage).toBe('kp-only');
	});

	test('sticky: the tip-carried identity keeps the slot through a full unpublish', async () => {
		const { chatKeyPackagesStore, getLastResortKeyPackageEntry, setLastResortClaimBaseline } =
			await import('./chatKeyPackages.svelte');
		// Retracting the final claim must re-publish THIS package with
		// coordinators: [] — not rotate to the other published record, which would
		// strand the retraction (peers would adopt a rotation, never an empty set).
		// The other claim-bearer is OLDER (a pre-rotation leftover) — that is the
		// shape a purge runs in.
		setLastResortClaimBaseline({ keyPackageRef: 'kp-tip', coordinators: [COORD_A] });
		chatKeyPackagesStore.keyPackages = [
			makeRecord('kp-tip', [], {
				isLastResort: true,
				createdAt: 300,
				keyPackageBase64: 'kp-tip'
			}),
			makeRecord('kp-leftover', [COORD_B], {
				isLastResort: true,
				createdAt: 100,
				keyPackageBase64: 'kp-leftover'
			})
		];
		expect(getLastResortKeyPackageEntry()?.keyPackage).toBe('kp-tip');
		expect(getLastResortKeyPackageEntry()?.coordinators).toEqual([]);
	});

	test('rotation: a NEWER claim-bearing record displaces the sticky identity', async () => {
		const { chatKeyPackagesStore, getLastResortKeyPackageEntry, setLastResortClaimBaseline } =
			await import('./chatKeyPackages.svelte');
		// The config page rotates by minting a fresh last-resort and publishing
		// it (markKeyPackagePublished moves the claim). If sticky won here, the
		// meta doc would keep carrying the stale package and peers' repair would
		// publish it right back over the rotation.
		setLastResortClaimBaseline({ keyPackageRef: 'kp-stale', coordinators: [COORD_A] });
		chatKeyPackagesStore.keyPackages = [
			makeRecord('kp-rotated', [COORD_A], {
				isLastResort: true,
				createdAt: 300,
				keyPackageBase64: 'kp-rotated'
			}),
			makeRecord('kp-stale', [], {
				isLastResort: true,
				createdAt: 100,
				keyPackageBase64: 'kp-stale'
			})
		];
		expect(getLastResortKeyPackageEntry()?.keyPackage).toBe('kp-rotated');
	});

	test('undefined when the account holds no last-resort', async () => {
		const { chatKeyPackagesStore, getLastResortKeyPackageEntry } =
			await import('./chatKeyPackages.svelte');
		chatKeyPackagesStore.keyPackages = [makeRecord('kp-consumable', [COORD_A])];
		expect(getLastResortKeyPackageEntry()).toBeUndefined();
	});
});

describe('loadLastResortKeyPackage() adoption (spec §11.5)', () => {
	beforeEach(async () => {
		keyPackageDecoderMock.mockReset();
		privateKeyPackageDecoderMock.mockReset();
		makeKeyPackageRefMock.mockReset();
		const { setLastResortClaimBaseline } = await import('./chatKeyPackages.svelte');
		setLastResortClaimBaseline(undefined);
	});

	test('derives createdAt from the key package mint time, not adoption time', async () => {
		const { chatKeyPackagesStore, loadLastResortKeyPackage } =
			await import('./chatKeyPackages.svelte');
		keyPackageDecoderMock.mockReturnValue([
			{ leafNode: { lifetime: { notBefore: 1_700_000_000n } } },
			0
		]);
		privateKeyPackageDecoderMock.mockReturnValue([{}, 0]);
		makeKeyPackageRefMock.mockResolvedValue(new Uint8Array([1, 2, 3]));

		chatKeyPackagesStore.keyPackages = [];
		const loaded = await loadLastResortKeyPackage({
			keyPackage: 'AA==',
			privateKeyPackage: 'AA==',
			coordinators: [COORD_A]
		});

		expect(loaded).toBe(true);
		expect(chatKeyPackagesStore.keyPackages).toHaveLength(1);
		const record = chatKeyPackagesStore.keyPackages[0];
		// Mint time rides inside the authenticated bytes (notBefore + the 24h
		// generation slack), matching a locally-created copy of the same package.
		expect(record.createdAt).toBe(1_700_086_400_000);
		expect(record.publishedCoordinatorKeys).toEqual([COORD_A]);
		expect(record.isLastResort).toBe(true);
	});

	test('idempotent by ref: a held package is not re-added', async () => {
		const { chatKeyPackagesStore, loadLastResortKeyPackage } =
			await import('./chatKeyPackages.svelte');
		keyPackageDecoderMock.mockReturnValue([
			{ leafNode: { lifetime: { notBefore: 1_700_000_000n } } },
			0
		]);
		privateKeyPackageDecoderMock.mockReturnValue([{}, 0]);
		makeKeyPackageRefMock.mockResolvedValue(new Uint8Array([1, 2, 3]));

		chatKeyPackagesStore.keyPackages = [];
		const entry = { keyPackage: 'AA==', privateKeyPackage: 'AA==', coordinators: [COORD_A] };
		expect(await loadLastResortKeyPackage(entry)).toBe(true);
		expect(await loadLastResortKeyPackage(entry)).toBe(false);
		expect(chatKeyPackagesStore.keyPackages).toHaveLength(1);
	});

	test('replace-on-adopt: the current claim set retracts stale claims; absent field is a no-op', async () => {
		const { chatKeyPackagesStore, loadLastResortKeyPackage } =
			await import('./chatKeyPackages.svelte');
		retireAutoCoverageMock.mockClear();
		hasUnpublishedLastResortChangeMock.mockReturnValue(false);
		keyPackageDecoderMock.mockReturnValue([
			{ leafNode: { lifetime: { notBefore: 1_700_000_000n } } },
			0
		]);
		privateKeyPackageDecoderMock.mockReturnValue([{}, 0]);
		makeKeyPackageRefMock.mockResolvedValue(new Uint8Array([1, 2, 3]));

		chatKeyPackagesStore.keyPackages = [];
		await loadLastResortKeyPackage({
			keyPackage: 'AA==',
			privateKeyPackage: 'AA==',
			coordinators: [COORD_A, COORD_B]
		});
		expect(chatKeyPackagesStore.keyPackages[0].publishedCoordinatorKeys).toEqual([
			COORD_A,
			COORD_B
		]);

		// Peer retracts COORD_B: the current set replaces — not unions — the claims.
		await loadLastResortKeyPackage({
			keyPackage: 'AA==',
			privateKeyPackage: 'AA==',
			coordinators: [COORD_A]
		});
		expect(chatKeyPackagesStore.keyPackages[0].publishedCoordinatorKeys).toEqual([COORD_A]);
		// The retracted coordinator is retired from automatic coverage (the
		// fleet-wide purge signal).
		expect(retireAutoCoverageMock).toHaveBeenCalledWith(OWNER, [COORD_B]);

		// Legacy doc without the field: no claim information — never a retraction.
		await loadLastResortKeyPackage({ keyPackage: 'AA==', privateKeyPackage: 'AA==' });
		expect(chatKeyPackagesStore.keyPackages[0].publishedCoordinatorKeys).toEqual([COORD_A]);

		// An unsaved local last-resort edit (this device's own retraction still in
		// flight) is protected: the peer's older snapshot must not re-import.
		hasUnpublishedLastResortChangeMock.mockReturnValue(true);
		await loadLastResortKeyPackage({
			keyPackage: 'AA==',
			privateKeyPackage: 'AA==',
			coordinators: [COORD_A, COORD_B]
		});
		expect(chatKeyPackagesStore.keyPackages[0].publishedCoordinatorKeys).toEqual([COORD_A]);
	});

	test('retraction is tip-vs-tip: retirement fires even when observation pruned the marker first', async () => {
		const { chatKeyPackagesStore, loadLastResortKeyPackage } =
			await import('./chatKeyPackages.svelte');
		retireAutoCoverageMock.mockClear();
		hasUnpublishedLastResortChangeMock.mockReturnValue(false);
		keyPackageDecoderMock.mockReturnValue([{ leafNode: {} }, 0]);
		privateKeyPackageDecoderMock.mockReturnValue([{}, 0]);
		makeKeyPackageRefMock.mockResolvedValue(new Uint8Array([1, 2, 3]));

		// Fresh adoption: the previous tip claimed A+B (this also records the
		// claim baseline for the package).
		chatKeyPackagesStore.keyPackages = [];
		await loadLastResortKeyPackage({
			keyPackage: 'AA==',
			privateKeyPackage: 'AA==',
			coordinators: [COORD_A, COORD_B]
		});
		// The startup observation reconcile pruned B from the LOCAL markers (the
		// coordinator no longer serves the ref remotely) BEFORE this adoption ran.
		chatKeyPackagesStore.keyPackages = chatKeyPackagesStore.keyPackages.map((kp) =>
			kp.publishedCoordinatorKeys.length > 1 ? { ...kp, publishedCoordinatorKeys: [COORD_A] } : kp
		);
		retireAutoCoverageMock.mockClear();
		// Against the previous tip, the observation-pruned local entry looks like
		// an unpublished edit. The incoming document matches it exactly, so the
		// gate must NOT defer: adoption cannot overwrite anything, and this is the
		// only remaining opportunity to retire B.
		hasUnpublishedLastResortChangeMock.mockReturnValue(true);

		await loadLastResortKeyPackage({
			keyPackage: 'AA==',
			privateKeyPackage: 'AA==',
			coordinators: [COORD_A]
		});

		// Markers already match the document (no rewrite), yet the B retirement
		// still fires — without it the next reachability pass would silently
		// re-publish over the purge.
		expect(retireAutoCoverageMock).toHaveBeenCalledWith(OWNER, [COORD_B]);
	});
});

describe('repairLastResortAlignment() (spec §11.5 resolution order)', () => {
	beforeEach(() => {
		fetchQueryMock.mockReset();
		invalidateQueriesMock.mockClear();
		markCoordinatorUsedMock.mockClear();
		withCoordinatorClientRetryMock.mockClear();
		publishKeyPackageMock.mockClear();
		listKnownCoordinatorKeysMock.mockReturnValue([COORD_A]);
	});

	test('foreign served entry → publishes the pick over it (the reported incident)', async () => {
		const { chatKeyPackagesStore, repairLastResortAlignment } =
			await import('./chatKeyPackages.svelte');
		chatKeyPackagesStore.keyPackages = [
			makeRecord('kp-pick', [COORD_A], {
				isLastResort: true,
				createdAt: 200,
				keyPackageBase64: 'kp-pick'
			})
		];
		fetchQueryMock.mockImplementation((opts: { queryKey: string[] }) => {
			const coordinatorKey = coordinatorKeyFromQueryKey(opts.queryKey);
			return Promise.resolve(
				coordinatorKey === COORD_A
					? [{ pk: OWNER, kp_ref: 'kp-foreign', last_resort: true, at: 1 }]
					: []
			);
		});

		await repairLastResortAlignment();

		// One publish, of the fleet-held pick, to the diverged coordinator.
		expect(withCoordinatorClientRetryMock).toHaveBeenCalledTimes(1);
		expect(withCoordinatorClientRetryMock.mock.calls[0][1]).toBe(COORD_A);
		expect(publishKeyPackageMock).toHaveBeenCalledWith({
			kp_ref: 'kp-pick',
			kp_64: 'kp-pick'
		});
		// The marker survives the round trip (reconcile pruned it, publish restored it).
		expect(
			chatKeyPackagesStore.keyPackages.find((e) => e.keyPackageRef === 'kp-pick')!
				.publishedCoordinatorKeys
		).toContain(COORD_A);
	});

	test('held-but-not-pick served entry → re-adopts it as canonical, zero coordinator writes', async () => {
		const { chatKeyPackagesStore, repairLastResortAlignment, getLastResortKeyPackageEntry } =
			await import('./chatKeyPackages.svelte');
		chatKeyPackagesStore.keyPackages = [
			makeRecord('kp-new', [], { isLastResort: true, createdAt: 200, keyPackageBase64: 'kp-new' }),
			makeRecord('kp-old', [], { isLastResort: true, createdAt: 100, keyPackageBase64: 'kp-old' })
		];
		fetchQueryMock.mockImplementation((opts: { queryKey: string[] }) => {
			const coordinatorKey = coordinatorKeyFromQueryKey(opts.queryKey);
			return Promise.resolve(
				coordinatorKey === COORD_A
					? [{ pk: OWNER, kp_ref: 'kp-old', last_resort: true, at: 1 }]
					: []
			);
		});

		await repairLastResortAlignment();

		// The coordinator's entry is held locally → restoring its claim flips the
		// pick to it (published beats unpublished); no PublishKeyPackage needed.
		expect(withCoordinatorClientRetryMock).not.toHaveBeenCalled();
		expect(getLastResortKeyPackageEntry()?.keyPackage).toBe('kp-old');
		expect(
			chatKeyPackagesStore.keyPackages.find((e) => e.keyPackageRef === 'kp-old')!
				.publishedCoordinatorKeys
		).toContain(COORD_A);
	});

	test('serves the pick → steady-state no-op', async () => {
		const { chatKeyPackagesStore, repairLastResortAlignment } =
			await import('./chatKeyPackages.svelte');
		chatKeyPackagesStore.keyPackages = [
			makeRecord('kp-pick', [COORD_A], {
				isLastResort: true,
				createdAt: 200,
				keyPackageBase64: 'kp-pick'
			})
		];
		fetchQueryMock.mockImplementation((opts: { queryKey: string[] }) => {
			const coordinatorKey = coordinatorKeyFromQueryKey(opts.queryKey);
			return Promise.resolve(
				coordinatorKey === COORD_A
					? [{ pk: OWNER, kp_ref: 'kp-pick', last_resort: true, at: 1 }]
					: []
			);
		});

		await repairLastResortAlignment();

		expect(withCoordinatorClientRetryMock).not.toHaveBeenCalled();
		expect(markCoordinatorUsedMock).not.toHaveBeenCalled();
	});

	test('empty coordinators: no publish — publish claims pruned by reconcile stay demand-driven', async () => {
		const { chatKeyPackagesStore, repairLastResortAlignment } =
			await import('./chatKeyPackages.svelte');
		chatKeyPackagesStore.keyPackages = [
			makeRecord('kp-pick', [COORD_A], {
				isLastResort: true,
				createdAt: 200,
				keyPackageBase64: 'kp-pick'
			})
		];
		listKnownCoordinatorKeysMock.mockReturnValue([COORD_A, COORD_B]);
		// Both coordinators verified to hold nothing for us: reconcile prunes the
		// stale claim, so nothing implicates either — untouched coordinators are
		// left to ensureLastResortPublished's demand-driven path.
		fetchQueryMock.mockResolvedValue([]);

		await repairLastResortAlignment();

		expect(withCoordinatorClientRetryMock).not.toHaveBeenCalled();
	});

	test('unreachable coordinator → conservative no-op', async () => {
		const { chatKeyPackagesStore, repairLastResortAlignment } =
			await import('./chatKeyPackages.svelte');
		chatKeyPackagesStore.keyPackages = [
			makeRecord('kp-pick', [], {
				isLastResort: true,
				createdAt: 200,
				keyPackageBase64: 'kp-pick'
			})
		];
		fetchQueryMock.mockRejectedValue(new Error('coordinator down'));

		await repairLastResortAlignment();

		expect(withCoordinatorClientRetryMock).not.toHaveBeenCalled();
	});
});

describe('summarizeCoordinatorReachability()', () => {
	test('treats a failed listing as unverifiable, never unreachable', async () => {
		const { summarizeCoordinatorReachability } = await import('./chatKeyPackages.svelte');
		expect(
			summarizeCoordinatorReachability({
				entries: undefined,
				ownerPubkey: OWNER,
				heldRefs: new Set()
			})
		).toBeUndefined();
	});

	test('nothing served for the owner is uncovered; any served package is reachable', async () => {
		const { summarizeCoordinatorReachability } = await import('./chatKeyPackages.svelte');
		// Another identity's package does not make US invitable.
		expect(
			summarizeCoordinatorReachability({
				entries: [{ pk: 'dd'.repeat(32), kp_ref: 'other', last_resort: false, at: 1 }],
				ownerPubkey: OWNER,
				heldRefs: new Set()
			})
		).toEqual({ reachable: false, lastResort: undefined });
		// A one-time package invites just as well as a last-resort.
		expect(
			summarizeCoordinatorReachability({
				entries: [{ pk: OWNER, kp_ref: 'kp-one-time', last_resort: false, at: 1 }],
				ownerPubkey: OWNER,
				heldRefs: new Set()
			})
		).toEqual({ reachable: true, lastResort: undefined });
	});

	test('reports the served last-resort and whether the device holds it', async () => {
		const { summarizeCoordinatorReachability } = await import('./chatKeyPackages.svelte');
		const entries = [
			{ pk: OWNER, kp_ref: 'kp-old', last_resort: true, at: 1 },
			{ pk: OWNER, kp_ref: 'kp-new', last_resort: true, at: 2 }
		];
		expect(
			summarizeCoordinatorReachability({
				entries,
				ownerPubkey: OWNER,
				heldRefs: new Set(['kp-new'])
			})
		).toEqual({ reachable: true, lastResort: { ref: 'kp-new', held: true } });
		expect(
			summarizeCoordinatorReachability({ entries, ownerPubkey: OWNER, heldRefs: new Set() })
		).toEqual({ reachable: true, lastResort: { ref: 'kp-new', held: false } });
	});
});

function mockWorkingProofMint() {
	keygenMock.mockReset().mockResolvedValue({
		publicKey: new Uint8Array(32).fill(5),
		privateKey: new Uint8Array(32).fill(6)
	});
	requestAccountIdentityProofMock.mockReset().mockResolvedValue(new Uint8Array(104).fill(7));
	getCachedOwnProofMock.mockReset().mockReturnValue(null);
	cacheOwnProofMock.mockReset();
	buildProofLeafExtensionsMock.mockReset().mockReturnValue([]);
	generateKeyPackageWithKeyMock.mockReset().mockResolvedValue({
		publicPackage: { leafNode: { lifetime: { notBefore: 1_700_000_000n } } },
		privatePackage: {}
	});
}

describe('ensureLastResortPublished() mint single-flight', () => {
	beforeEach(async () => {
		mockWorkingProofMint();
		const { resetKeyPackageProofBackoffForTests } = await import('./chatKeyPackages.svelte');
		resetKeyPackageProofBackoffForTests();
		fetchQueryMock.mockReset();
		fetchQueryMock.mockResolvedValue([]);
		publishKeyPackageMock.mockClear();
		publishKeyPackageMock.mockResolvedValue({ last_resort: true });
		makeKeyPackageRefMock.mockReset();
		makeKeyPackageRefMock.mockResolvedValue(new Uint8Array([7]));
		encodeMock.mockReset();
		encodeMock.mockReturnValue(new Uint8Array([1]));
		isLastResortKeyPackageMock.mockReset();
		isLastResortKeyPackageMock.mockReturnValue(true);
	});

	test('mints exactly one last-resort under concurrent ensure calls', async () => {
		const { chatKeyPackagesStore, ensureLastResortPublished } =
			await import('./chatKeyPackages.svelte');
		chatKeyPackagesStore.keyPackages = [];

		const results = await Promise.all([
			ensureLastResortPublished(COORD_A),
			ensureLastResortPublished(COORD_B)
		]);

		expect(results[0].kind).toBe('ready');
		expect(results[1].kind).toBe('ready');
		expect(results[0].keyPackageRef).toBe(results[1].keyPackageRef);
		// A second mint would evict the first everywhere (quota = 1).
		expect(chatKeyPackagesStore.keyPackages.filter((entry) => entry.isLastResort)).toHaveLength(1);
		expect(chatKeyPackagesStore.keyPackages[0].createdAt).toBe(1_700_086_400_000);
	});
});

describe('maintainReachability()', () => {
	beforeEach(async () => {
		mockWorkingProofMint();
		const { resetKeyPackageProofBackoffForTests } = await import('./chatKeyPackages.svelte');
		resetKeyPackageProofBackoffForTests();
		keyPackageDecoderMock.mockReset();
		verifyLeafAccountIdentityProofMock.mockReset().mockReturnValue(false);
		fetchQueryMock.mockReset();
		publishKeyPackageMock.mockClear();
		publishKeyPackageMock.mockResolvedValue({ last_resort: true });
		withCoordinatorClientRetryMock.mockClear();
		listKnownCoordinatorKeysMock.mockReset();
		listKnownCoordinatorKeysMock.mockReturnValue([COORD_A, COORD_B]);
	});

	function serve(entriesByCoordinator: Record<string, unknown[] | undefined>) {
		fetchQueryMock.mockImplementation((opts: { queryKey: string[] }) => {
			const coordinatorKey = coordinatorKeyFromQueryKey(opts.queryKey);
			const entries = entriesByCoordinator[coordinatorKey];
			return entries === undefined
				? Promise.reject(new Error('coordinator unreachable'))
				: Promise.resolve(entries);
		});
	}

	test('publishes the last-resort where a coordinator serves none and reports no gaps', async () => {
		const { chatKeyPackagesStore, maintainReachability, reachabilityStore } =
			await import('./chatKeyPackages.svelte');
		const makeFit = installFakeKpFacts({ 'kp-lr': { proven: true } });
		chatKeyPackagesStore.keyPackages = [makeFit('kp-lr', [])];
		serve({
			[COORD_A]: [],
			[COORD_B]: [{ pk: OWNER, kp_ref: 'kp-lr', last_resort: true, at: 1 }]
		});

		await maintainReachability();

		// Exactly one publish (to COORD_A); COORD_B is reused/re-marked, not re-published.
		expect(publishKeyPackageMock).toHaveBeenCalledTimes(1);
		expect(
			chatKeyPackagesStore.keyPackages.find((entry) => entry.keyPackageRef === 'kp-lr')!
				.publishedCoordinatorKeys
		).toContain(COORD_A);
		expect(reachabilityStore.checked).toBe(true);
		expect(reachabilityStore.ownerPubkey).toBe(OWNER);
		expect(reachabilityStore.uncoveredCoordinatorKeys).toEqual([]);
	});

	test('observe-only runs report verified-uncovered coordinators and publish nothing', async () => {
		const { chatKeyPackagesStore, maintainReachability, reachabilityStore } =
			await import('./chatKeyPackages.svelte');
		chatKeyPackagesStore.keyPackages = [makeRecord('kp-lr', [], { isLastResort: true })];
		// COORD_B unreachable: unverifiable, never a banner trigger.
		serve({ [COORD_A]: [], [COORD_B]: undefined });

		await maintainReachability({ publish: false });

		expect(publishKeyPackageMock).not.toHaveBeenCalled();
		expect(reachabilityStore.uncoveredCoordinatorKeys).toEqual([COORD_A]);
	});

	test('observe-only runs never write, even where a one-time package covers reachability', async () => {
		const { chatKeyPackagesStore, maintainReachability, reachabilityStore } =
			await import('./chatKeyPackages.svelte');
		chatKeyPackagesStore.keyPackages = [makeRecord('kp-lr', [], { isLastResort: true })];
		// COORD_A is reachable through a one-time package only: invitable, but the
		// opt-out must not let the pass add a last-resort (or touch markers) there.
		serve({ [COORD_A]: [{ pk: OWNER, kp_ref: 'kp-one-time', last_resort: false, at: 1 }] });

		await maintainReachability({ publish: false });

		expect(publishKeyPackageMock).not.toHaveBeenCalled();
		expect(withCoordinatorClientRetryMock).not.toHaveBeenCalled();
		expect(chatKeyPackagesStore.keyPackages[0].publishedCoordinatorKeys).toEqual([]);
		// Reachable = invitable: not a callout trigger even though auto-publish
		// would add a last-resort here.
		expect(reachabilityStore.uncoveredCoordinatorKeys).toEqual([]);
	});

	test('never takes over a foreign last-resort and never mints over a fleet-owned identity', async () => {
		const { chatKeyPackagesStore, maintainReachability, reachabilityStore } =
			await import('./chatKeyPackages.svelte');
		// The device holds nothing; COORD_B serves a last-resort it does not hold
		// (the fleet owns it), COORD_A serves nothing and would need a mint.
		chatKeyPackagesStore.keyPackages = [];
		serve({
			[COORD_A]: [],
			[COORD_B]: [{ pk: OWNER, kp_ref: 'kp-foreign', last_resort: true, at: 1 }]
		});

		await maintainReachability();

		expect(publishKeyPackageMock).not.toHaveBeenCalled();
		expect(chatKeyPackagesStore.keyPackages).toHaveLength(0);
		expect(reachabilityStore.uncoveredCoordinatorKeys).toEqual([COORD_A]);
	});

	test('auto-mint proof decline mints/publishes nothing, backs off auto prompts, and asked retries', async () => {
		const {
			chatKeyPackagesStore,
			ensureLastResortPublished,
			maintainReachability,
			reachabilityStore
		} = await import('./chatKeyPackages.svelte');
		chatKeyPackagesStore.keyPackages = [];
		listKnownCoordinatorKeysMock.mockReturnValue([COORD_A]);
		serve({ [COORD_A]: [] });
		requestAccountIdentityProofMock.mockRejectedValue(new Error('declined'));

		await maintainReachability();
		expect(requestAccountIdentityProofMock).toHaveBeenCalledTimes(1);
		expect(chatKeyPackagesStore.keyPackages).toHaveLength(0);
		expect(publishKeyPackageMock).not.toHaveBeenCalled();
		expect(reachabilityStore.uncoveredCoordinatorKeys).toEqual([COORD_A]);

		// A second automatic pass does not prompt the signer again.
		await maintainReachability();
		expect(requestAccountIdentityProofMock).toHaveBeenCalledTimes(1);
		expect(publishKeyPackageMock).not.toHaveBeenCalled();

		// Explicit user action retries the signer and succeeds.
		requestAccountIdentityProofMock.mockResolvedValue(new Uint8Array(104).fill(8));
		const result = await ensureLastResortPublished(COORD_A, { asked: true });
		expect(result.kind).toBe('ready');
		expect(requestAccountIdentityProofMock).toHaveBeenCalledTimes(2);
		expect(publishKeyPackageMock).toHaveBeenCalledTimes(1);
		expect(chatKeyPackagesStore.keyPackages).toHaveLength(1);
	});

	test('sweep re-checks immediately when the coordinator set changes, TTL or not', async () => {
		const { chatKeyPackagesStore, sweepReachability } = await import('./chatKeyPackages.svelte');
		const makeFit = installFakeKpFacts({ 'kp-lr': { proven: true } });
		chatKeyPackagesStore.keyPackages = [makeFit('kp-lr', [])];
		// Deterministic clock: the first sweep sees the daily TTL as expired no
		// matter what earlier tests stamped; the second runs purely because the
		// coordinator set changed.
		const realNow = Date.now();
		const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(realNow + 25 * 60 * 60 * 1000);
		try {
			listKnownCoordinatorKeysMock.mockReturnValue([COORD_A]);
			serve({ [COORD_A]: [] });
			await sweepReachability();
			expect(publishKeyPackageMock).toHaveBeenCalledTimes(1);

			// A new coordinator appears mid-session (e.g. joining a group on it).
			listKnownCoordinatorKeysMock.mockReturnValue([COORD_A, COORD_B]);
			serve({
				[COORD_A]: [{ pk: OWNER, kp_ref: 'kp-lr', last_resort: true, at: 1 }],
				[COORD_B]: []
			});
			await sweepReachability();

			expect(publishKeyPackageMock).toHaveBeenCalledTimes(2);
		} finally {
			nowSpy.mockRestore();
		}
	});
});

let lastMintedLifetime: { notBefore: bigint; notAfter: bigint } | undefined;

/**
 * Per-test fake KeyPackage bytes -> leaf facts: `verifyLeafAccountIdentityProof`
 * is true only for leaves carrying a non-empty `extensions` array (`proven !== false`).
 */
function installFakeKpFacts(
	entries: Record<string, { proven?: boolean; lifetimeDays?: number; mintedAtSec?: number }>
) {
	const nowSec = Math.floor(Date.now() / 1000);
	const b64ByRef = new Map(Object.keys(entries).map((ref) => [ref, toB64(ref)]));
	keyPackageDecoderMock.mockImplementation((bytes: Uint8Array) => {
		const keyText = new TextDecoder().decode(bytes);
		const spec = entries[keyText];
		if (!spec) {
			if (lastMintedLifetime && keyText === '\x01') {
				return [
					{
						leafNode: {
							credential: { identity: new TextEncoder().encode(OWNER) },
							signaturePublicKey: new Uint8Array(32).fill(5),
							extensions: [{ extensionType: 6 }],
							lifetime: lastMintedLifetime
						}
					}
				];
			}
			return undefined;
		}
		const mint = spec.mintedAtSec ?? nowSec;
		const days = spec.lifetimeDays ?? 60;
		return [
			{
				leafNode: {
					credential: { identity: new TextEncoder().encode(OWNER) },
					signaturePublicKey: new Uint8Array(32).fill(1),
					extensions: spec.proven === false ? [] : [{ extensionType: 6 }],
					lifetime: { notBefore: BigInt(mint - 86_400), notAfter: BigInt(mint + days * 86_400) }
				}
			}
		];
	});
	verifyLeafAccountIdentityProofMock.mockImplementation(
		(_identity: unknown, _sigKey: unknown, extensions: unknown) =>
			Array.isArray(extensions) && extensions.length > 0
	);
	return (ref: string, coordinators: string[], overrides: Partial<StoredKeyPackageRecord> = {}) =>
		makeRecord(ref, coordinators, {
			isLastResort: true,
			keyPackageBase64: b64ByRef.get(ref)!,
			createdAt: (entries[ref]?.mintedAtSec ?? nowSec) * 1000,
			...overrides
		});
}

describe('last-resort fit-to-serve and rotation (Staircase fitToServe / KeyPackageReconciler)', () => {
	beforeEach(async () => {
		mockWorkingProofMint();
		const { resetKeyPackageProofBackoffForTests } = await import('./chatKeyPackages.svelte');
		resetKeyPackageProofBackoffForTests();
		keyPackageDecoderMock.mockReset();
		verifyLeafAccountIdentityProofMock.mockReset().mockReturnValue(false);
		fetchQueryMock.mockReset();
		publishKeyPackageMock.mockReset().mockResolvedValue({ last_resort: true });
		makeKeyPackageRefMock.mockReset().mockResolvedValue(new Uint8Array([7]));
		encodeMock.mockReset().mockReturnValue(new Uint8Array([1]));
		isLastResortKeyPackageMock.mockReset().mockReturnValue(true);
		lastMintedLifetime = undefined;
		generateKeyPackageWithKeyMock.mockImplementation(
			async (params: { lifetime: { notBefore: bigint; notAfter: bigint } }) => {
				lastMintedLifetime = params.lifetime;
				return {
					publicPackage: { leafNode: { lifetime: params.lifetime } },
					privatePackage: {}
				};
			}
		);
		listKnownCoordinatorKeysMock.mockReset().mockReturnValue([COORD_A, COORD_B]);
		isAutoCoverageRetiredMock.mockReset().mockReturnValue(false);
		withCoordinatorClientMock.mockClear();
	});

	test('fitToServe requires proof and half-life remaining within the chosen lifetime', async () => {
		const nowSec = Math.floor(Date.now() / 1000);
		const make = installFakeKpFacts({
			unproved: { proven: false },
			fresh: { proven: true, lifetimeDays: 60, mintedAtSec: nowSec },
			overHalf: { proven: true, lifetimeDays: 60, mintedAtSec: nowSec - 20 * 86_400 },
			pastHalf: { proven: true, lifetimeDays: 60, mintedAtSec: nowSec - 31 * 86_400 },
			long100y: { proven: true, lifetimeDays: 36_500, mintedAtSec: nowSec },
			short30: { proven: true, lifetimeDays: 30, mintedAtSec: nowSec }
		});
		const { isLastResortFitToServe } = await import('./chatKeyPackages.svelte');
		expect(isLastResortFitToServe(make('unproved', []))).toBe(false);
		expect(isLastResortFitToServe(make('fresh', []))).toBe(true);
		expect(isLastResortFitToServe(make('overHalf', []))).toBe(true);
		expect(isLastResortFitToServe(make('pastHalf', []))).toBe(false);
		// Old ~100-year KPs are replaced down to the 60-day lifetime.
		expect(isLastResortFitToServe(make('long100y', []))).toBe(false);
		// A 30-day package is unfit while the account's choice is default 60.
		expect(isLastResortFitToServe(make('short30', []))).toBe(false);
	});

	test('canonical pick prefers a fit package over an older published unproved one', async () => {
		const make = installFakeKpFacts({
			'kp-unproved': { proven: false, mintedAtSec: 1_700_000_000 },
			'kp-fit': { proven: true, mintedAtSec: 1_700_010_000 }
		});
		const { chatKeyPackagesStore, getLastResortKeyPackageRef } =
			await import('./chatKeyPackages.svelte');
		chatKeyPackagesStore.keyPackages = [
			make('kp-unproved', [COORD_A, COORD_B], { createdAt: 1_700_000_000_000 }),
			make('kp-fit', [], { createdAt: 1_700_010_000_000 })
		];
		expect(getLastResortKeyPackageRef()).toBe('kp-fit');
	});

	test('pass replaces an unfit served last-resort with ONE fresh proven package on all eligible coordinators and withdraws old held ones', async () => {
		const make = installFakeKpFacts({ 'kp-old': { proven: false, lifetimeDays: 100 } });
		const removeMock = vi.fn().mockResolvedValue({});
		withCoordinatorClientMock.mockImplementation(
			(_account: unknown, _key: string, op: (c: unknown) => Promise<unknown>) =>
				op({ RemoveKeyPackages: removeMock })
		);
		const {
			chatKeyPackagesStore,
			maintainReachability,
			getLastResortKeyPackageRef,
			reachabilityStore
		} = await import('./chatKeyPackages.svelte');
		const onMeta = (await import('./multiDevice.svelte')).onMetaStateChange as ReturnType<
			typeof vi.fn
		>;
		chatKeyPackagesStore.keyPackages = [make('kp-old', [COORD_A])];
		fetchQueryMock.mockImplementation((opts: { queryKey: string[] }) => {
			const c = coordinatorKeyFromQueryKey(opts.queryKey);
			return Promise.resolve(
				c === COORD_A ? [{ pk: OWNER, kp_ref: 'kp-old', last_resort: true, at: 1 }] : []
			);
		});

		await maintainReachability();

		// Exactly one fresh last-resort minted and held.
		const lastResorts = chatKeyPackagesStore.keyPackages.filter((kp) => kp.isLastResort);
		expect(lastResorts).toHaveLength(2);
		const nextRef = getLastResortKeyPackageRef();
		expect(nextRef).toBeDefined();
		expect(nextRef).not.toBe('kp-old');
		// Published once on each of the two coordinators (2 total publishes).
		expect(publishKeyPackageMock).toHaveBeenCalledTimes(2);
		// Old held last-resort withdrawn on COORD_A where it was still listed; markers dropped.
		expect(removeMock).toHaveBeenCalledWith({ kp_refs: ['kp-old'] });
		const oldRecord = lastResorts.find((kp) => kp.keyPackageRef === 'kp-old')!;
		expect(oldRecord.publishedCoordinatorKeys).not.toContain(COORD_A);
		expect(onMeta).toHaveBeenCalled();
		expect(reachabilityStore.uncoveredCoordinatorKeys).toEqual([]);

		// Once coordinators serve the fit canonical, a later pass mints and publishes nothing.
		const keygenBefore = keygenMock.mock.calls.length;
		publishKeyPackageMock.mockClear();
		fetchQueryMock.mockImplementation(() =>
			Promise.resolve([{ pk: OWNER, kp_ref: nextRef, last_resort: true, at: 2 }])
		);
		await maintainReachability();
		expect(keygenMock.mock.calls.length).toBe(keygenBefore);
		expect(publishKeyPackageMock).not.toHaveBeenCalled();
	});

	test('unfit rotation never evicts on decline and never touches a foreign last-resort', async () => {
		const make = installFakeKpFacts({ 'kp-old': { proven: false, lifetimeDays: 60 } });
		const removeMock = vi.fn().mockResolvedValue({});
		withCoordinatorClientMock.mockImplementation(
			(_account: unknown, _key: string, op: (c: unknown) => Promise<unknown>) =>
				op({ RemoveKeyPackages: removeMock })
		);
		const { chatKeyPackagesStore, maintainReachability } = await import('./chatKeyPackages.svelte');
		chatKeyPackagesStore.keyPackages = [make('kp-old', [COORD_A])];
		listKnownCoordinatorKeysMock.mockReturnValue([COORD_A, COORD_B]);
		fetchQueryMock.mockImplementation((opts: { queryKey: string[] }) => {
			const c = coordinatorKeyFromQueryKey(opts.queryKey);
			return Promise.resolve(
				c === COORD_A
					? [{ pk: OWNER, kp_ref: 'kp-old', last_resort: true, at: 1 }]
					: [{ pk: OWNER, kp_ref: 'kp-foreign', last_resort: true, at: 1 }]
			);
		});

		// Automatic rotation declined: nothing published over old, signer not re-asked on next auto pass.
		requestAccountIdentityProofMock.mockRejectedValue(new Error('declined'));
		await maintainReachability();
		await maintainReachability();
		expect(requestAccountIdentityProofMock).toHaveBeenCalledTimes(1);
		expect(publishKeyPackageMock).not.toHaveBeenCalled();

		// Explicit pass retries and replaces only our held last-resort, never foreign on COORD_B.
		requestAccountIdentityProofMock.mockResolvedValue(new Uint8Array(104).fill(8));
		await maintainReachability({ publish: true, asked: true });
		expect(publishKeyPackageMock).toHaveBeenCalledTimes(1);
		expect(removeMock).not.toHaveBeenCalledWith({ kp_refs: ['kp-foreign'] });
		const publishedRefs = publishKeyPackageMock.mock.calls.map(
			(c) => (c[0] as { kp_ref: string }).kp_ref
		);
		expect(publishedRefs).not.toContain('kp-old');
	});

	test('explicit Rotate mints a fresh proven package and publishes it', async () => {
		const { chatKeyPackagesStore, rotateLastResort, getLastResortKeyPackageRef } =
			await import('./chatKeyPackages.svelte');
		const make = installFakeKpFacts({
			'kp-existing': { proven: true, mintedAtSec: 1_700_000_000 }
		});
		chatKeyPackagesStore.keyPackages = [make('kp-existing', [COORD_A])];
		// Generated KP uses notBefore ~ now (newer than kp-existing), distinct ref via makeKeyPackageRefMock.
		const ref = await rotateLastResort(COORD_A);
		expect(ref).not.toBe('kp-existing');
		expect(getLastResortKeyPackageRef()).toBe(ref);
		expect(publishKeyPackageMock).toHaveBeenCalledTimes(1);
		expect(requestAccountIdentityProofMock).toHaveBeenCalledTimes(1);
		expect(
			chatKeyPackagesStore.keyPackages.find((kp) => kp.keyPackageRef === 'kp-existing')!
				.publishedCoordinatorKeys
		).not.toContain(COORD_A);
	});

	test('lifetime choice 30 days forces fresh 30d package and follows newer replicated shared choice without fighting', async () => {
		const nowSec = Math.floor(Date.now() / 1000);
		const make = installFakeKpFacts({
			'kp-60': { proven: true, lifetimeDays: 60, mintedAtSec: nowSec - 100 }
		});
		const {
			chatKeyPackagesStore,
			setKeyPackageLifetimeDays,
			getKeyPackageLifetimeDays,
			maintainReachability,
			isLastResortFitToServe,
			loadLastResortKeyPackage
		} = await import('./chatKeyPackages.svelte');
		chatKeyPackagesStore.keyPackages = [make('kp-60', [COORD_A])];
		listKnownCoordinatorKeysMock.mockReturnValue([COORD_A]);
		fetchQueryMock.mockImplementation(() =>
			Promise.resolve([{ pk: OWNER, kp_ref: 'kp-60', last_resort: true, at: 1 }])
		);

		setKeyPackageLifetimeDays(30, OWNER);
		await maintainReachability({ publish: false }); // join serialized chain after kicked pass
		expect(getKeyPackageLifetimeDays(OWNER)).toBe(30);
		const fresh = chatKeyPackagesStore.keyPackages.find((kp) => kp.keyPackageRef !== 'kp-60');
		expect(fresh).toBeDefined();
		expect(isLastResortFitToServe(fresh!, nowSec)).toBe(true);

		// Replicated shared package with a 90-day span from a sibling wins when newer than every held proven mint.
		makeKeyPackageRefMock.mockResolvedValueOnce(new Uint8Array(32).fill(0xab));
		privateKeyPackageDecoderMock.mockReturnValueOnce([{}]);
		// keyPackageDecoderMock for the incoming base64 gives a 90d span minted after everything held.
		const repMintSec = nowSec + 10_000;
		const repB64 = toB64('replicated-90');
		const prevDecoderImpl = keyPackageDecoderMock.getMockImplementation();
		keyPackageDecoderMock.mockImplementation((bytes: Uint8Array, offset?: number) => {
			if (new TextDecoder().decode(bytes) === 'replicated-90') {
				return [
					{
						leafNode: {
							credential: { identity: new TextEncoder().encode(OWNER) },
							signaturePublicKey: new Uint8Array(32).fill(9),
							extensions: [{ extensionType: 6 }],
							lifetime: {
								notBefore: BigInt(repMintSec - 86_400),
								notAfter: BigInt(repMintSec + 90 * 86_400)
							}
						}
					}
				];
			}
			return prevDecoderImpl ? prevDecoderImpl(bytes, offset) : undefined;
		});
		await loadLastResortKeyPackage({
			keyPackage: repB64,
			privateKeyPackage: toB64('pk'),
			coordinators: [COORD_A]
		});
		expect(getKeyPackageLifetimeDays(OWNER)).toBe(90);
	});
});

describe('retractLastResortFromCoordinator()', () => {
	beforeEach(() => {
		withCoordinatorClientMock.mockReset();
		withCoordinatorClientMock.mockImplementation(
			<T>(_account: unknown, _coordinatorKey: string, operation: (client: T) => Promise<unknown>) =>
				operation({ RemoveKeyPackages: vi.fn().mockResolvedValue({}) } as unknown as T)
		);
		retireAutoCoverageMock.mockClear();
		fetchCoordinatorAvailableKeyPackagesMock.mockReset().mockResolvedValue([]);
	});

	test('drops the claim only on that coordinator, removes only what it serves, and refreshes the meta', async () => {
		const { chatKeyPackagesStore, retractLastResortFromCoordinator } =
			await import('./chatKeyPackages.svelte');
		const { onMetaStateChange } = await import('$lib/services/multiDevice.svelte');
		chatKeyPackagesStore.keyPackages = [
			makeRecord('kp-own', [COORD_A, COORD_B], { isLastResort: true }),
			makeRecord('kp-one-time', [COORD_A])
		];
		fetchCoordinatorAvailableKeyPackagesMock.mockResolvedValue([
			{ pk: OWNER, kp_ref: 'kp-own', last_resort: true, at: 1 }
		]);

		await expect(retractLastResortFromCoordinator(COORD_A)).resolves.toBe(true);

		const lastResort = chatKeyPackagesStore.keyPackages.find((entry) => entry.isLastResort)!;
		expect(lastResort.publishedCoordinatorKeys).toEqual([COORD_B]);
		expect(retireAutoCoverageMock).toHaveBeenCalledWith(OWNER, [COORD_A], { force: true });
		expect(onMetaStateChange).toHaveBeenCalled();
		expect(withCoordinatorClientMock).toHaveBeenCalledTimes(1);
		expect(withCoordinatorClientMock.mock.calls[0]?.[1]).toBe(COORD_A);
		expect(
			chatKeyPackagesStore.keyPackages.find((entry) => entry.keyPackageRef === 'kp-one-time')!
				.publishedCoordinatorKeys
		).toEqual([COORD_A]);
	});

	test('reports unconfirmed when the coordinator cannot be asked, after retracting locally', async () => {
		const { chatKeyPackagesStore, retractLastResortFromCoordinator } =
			await import('./chatKeyPackages.svelte');
		chatKeyPackagesStore.keyPackages = [makeRecord('kp-own', [COORD_A], { isLastResort: true })];
		fetchCoordinatorAvailableKeyPackagesMock.mockRejectedValue(new Error('offline'));

		await expect(retractLastResortFromCoordinator(COORD_A)).resolves.toBe(false);
		expect(chatKeyPackagesStore.keyPackages[0].publishedCoordinatorKeys).toEqual([]);
	});
});

describe('removeOrphanedLastResortPackage()', () => {
	beforeEach(() => {
		withCoordinatorClientMock.mockReset();
		withCoordinatorClientMock.mockImplementation(
			<T>(_account: unknown, _coordinatorKey: string, operation: (client: T) => Promise<unknown>) =>
				operation({ RemoveKeyPackages: vi.fn().mockResolvedValue({}) } as unknown as T)
		);
		withCoordinatorClientRetryMock.mockClear();
		publishKeyPackageMock.mockClear();
		invalidateQueriesMock.mockClear();
	});

	test('removes the stray and publishes the held canonical package directly', async () => {
		const { chatKeyPackagesStore, removeOrphanedLastResortPackage } =
			await import('./chatKeyPackages.svelte');
		chatKeyPackagesStore.keyPackages = [makeRecord('kp-own', [], { isLastResort: true })];

		await removeOrphanedLastResortPackage('kp-orphan', COORD_A);

		expect(withCoordinatorClientMock).toHaveBeenCalledTimes(1);
		expect(withCoordinatorClientMock.mock.calls[0]?.[1]).toBe(COORD_A);
		expect(withCoordinatorClientRetryMock).toHaveBeenCalledTimes(1);
		expect(withCoordinatorClientRetryMock.mock.calls[0]?.[1]).toBe(COORD_A);
		expect(publishKeyPackageMock).toHaveBeenCalledWith({ kp_ref: 'kp-own', kp_64: 'AA==' });
		expect(
			chatKeyPackagesStore.keyPackages.find((entry) => entry.keyPackageRef === 'kp-own')!
				.publishedCoordinatorKeys
		).toEqual([COORD_A]);
	});
});

describe('retired coordinator withdrawal retry', () => {
	test('asks a retired coordinator to drop a served last-resort without publishing there', async () => {
		const { chatKeyPackagesStore, maintainReachability } = await import('./chatKeyPackages.svelte');
		withCoordinatorClientMock.mockReset();
		withCoordinatorClientMock.mockImplementation(
			<T>(_account: unknown, _coordinatorKey: string, operation: (client: T) => Promise<unknown>) =>
				operation({ RemoveKeyPackages: vi.fn().mockResolvedValue({}) } as unknown as T)
		);
		publishKeyPackageMock.mockClear();
		isAutoCoverageRetiredMock.mockImplementation((_owner: string, key: string) => key === COORD_A);
		chatKeyPackagesStore.keyPackages = [makeRecord('kp-own', [], { isLastResort: true })];
		listKnownCoordinatorKeysMock.mockReturnValue([COORD_A]);
		fetchQueryMock
			.mockReset()
			.mockResolvedValue([{ pk: OWNER, kp_ref: 'kp-own', last_resort: true, at: 1 }]);
		try {
			await maintainReachability();
			expect(withCoordinatorClientMock).toHaveBeenCalledTimes(1);
			expect(withCoordinatorClientMock.mock.calls[0]?.[1]).toBe(COORD_A);
			expect(publishKeyPackageMock).not.toHaveBeenCalled();
		} finally {
			isAutoCoverageRetiredMock.mockImplementation(() => false);
		}
	});
});

describe('dead last-resort adoption after a day', () => {
	test('replaces a foreign last-resort only after the 24h grace and only once', async () => {
		const { chatKeyPackagesStore, maintainReachability } = await import('./chatKeyPackages.svelte');
		publishKeyPackageMock.mockClear();
		chatKeyPackagesStore.keyPackages = [makeRecord('kp-own', [], { isLastResort: true })];
		listKnownCoordinatorKeysMock.mockReturnValue([COORD_A, COORD_B]);
		fetchQueryMock.mockReset().mockImplementation((opts: { queryKey: string[] }) => {
			const coordinatorKey = coordinatorKeyFromQueryKey(opts.queryKey);
			return Promise.resolve([
				{ pk: OWNER, kp_ref: `kp-dead-${coordinatorKey.slice(0, 4)}`, last_resort: true, at: 1 }
			]);
		});
		const baseNow = Date.now();
		const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
		try {
			await maintainReachability();
			expect(publishKeyPackageMock).not.toHaveBeenCalled();

			nowSpy.mockReturnValue(baseNow + 25 * 60 * 60 * 1000);
			await maintainReachability();
			expect(publishKeyPackageMock).toHaveBeenCalledTimes(2);
		} finally {
			nowSpy.mockRestore();
		}
	});
});

describe('stored last-resort mint ordering', () => {
	test('normalizes legacy local/replicated timestamps from the authenticated bytes', async () => {
		// This must be a fresh module: storage is loaded once at module init.
		vi.resetModules();
		listStoredKeyPackagesMock.mockResolvedValueOnce([
			{
				id: 'legacy-local',
				ownerPubkey: OWNER,
				label: 'Last resort',
				isLastResort: true,
				keyPackageRef: 'kp-legacy',
				keyPackageBytes: new Uint8Array([1]),
				privateKeyPackageBytes: new Uint8Array([2]),
				cipherSuite: '1',
				createdAt: 1_800_000_000_000, // legacy local Date.now() value
				publishedCoordinatorKeys: []
			}
		]);
		keyPackageDecoderMock.mockReset();
		keyPackageDecoderMock.mockReturnValue([
			{ leafNode: { lifetime: { notBefore: 1_700_000_000n } } },
			0
		]);

		vi.doMock('$lib/storage/chatStorage', () => ({
			getChatStorage: async () => ({ listKeyPackages: listStoredKeyPackagesMock })
		}));
		const { chatKeyPackagesStore } = await import('./chatKeyPackages.svelte');
		expect(listStoredKeyPackagesMock).toHaveBeenCalled();
		await vi.waitFor(() => expect(chatKeyPackagesStore.keyPackages).toHaveLength(1));

		expect(chatKeyPackagesStore.keyPackages[0].createdAt).toBe(1_700_086_400_000);
	});
});
