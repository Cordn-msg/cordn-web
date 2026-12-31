/**
 * Regression suite for the report-05 bug class ("a rename nobody can read
 * past"): own-Commit adoption, self-echo recognition, and the IDB persistence
 * boundary. These tests assert the CORRECT behavior — on the unfixed code the
 * failure cases are red, which is the reproduction evidence; after the fixes
 * they are the permanent guard.
 *
 * The harness runs the REAL flows (ts-mls states, real seal crypto, real
 * ingest ladder, real pending-op matcher) with only the coordinator transport
 * and account edges stubbed. The storage layer is wrapped to enforce
 * IndexedDB's structured-clone semantics, which the in-memory backend hides.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { nip19 } from 'nostr-tools';
import {
	base64ToBytes,
	bytesToBase64,
	clientStateDecoder,
	clientStateEncoder,
	createGroup,
	encode,
	generateKeyPackage,
	generateKeyPackageWithKey,
	keyPackageEncoder,
	privateKeyPackageEncoder,
	unsafeTestingAuthenticationService,
	type ClientState
} from 'ts-mls';
import {
	createCordnMetadataCapabilities,
	createCredential,
	createSelfUpdateCommit,
	getCordnCipherSuite,
	makeCordnGroupMetadataExtension
} from '$lib/services/chatMlsUtils';
import { buildProofLeafExtensions } from '$lib/services/chatAccountIdentityProof';

const accountSecrets = new Map<string, Uint8Array>();
const initialAccountSecret = generateSecretKey();
accountSecrets.set(getPublicKey(initialAccountSecret), initialAccountSecret);
const account = { id: 'acc-1', pubkey: getPublicKey(initialAccountSecret) };
const carolPubkey = 'cd'.repeat(32);
const davePubkey = 'de'.repeat(32);

async function makeKeyPackage(pubkey: string, withOwnProof = false) {
	const cipherSuite = await getCordnCipherSuite();
	const nowSeconds = Math.floor(Date.now() / 1000);
	const params = {
		credential: createCredential(pubkey),
		cipherSuite,
		capabilities: createCordnMetadataCapabilities(),
		lifetime: {
			notBefore: BigInt(nowSeconds - 86400),
			notAfter: BigInt(nowSeconds + 3153600000)
		}
	};
	if (!withOwnProof) return generateKeyPackage(params);
	const secretKey = accountSecrets.get(pubkey)!;
	const signatureKeyPair = await cipherSuite.signature.keygen();
	const proof = await requestAccountIdentityProof(
		{ signEvent: async (t) => finalizeEvent(t, secretKey) },
		pubkey,
		signatureKeyPair.publicKey
	);
	return generateKeyPackageWithKey({
		...params,
		leafNodeExtensions: buildProofLeafExtensions(proof, []),
		signatureKeyPair
	});
}

let carolKeyPackage: Awaited<ReturnType<typeof makeKeyPackage>>;
let daveKeyPackage: Awaited<ReturnType<typeof makeKeyPackage>>;

// ---- fake coordinator: stores msg_64 verbatim like the real server ----------
let postCursor = 0;
let stored: Array<{ cursor: number; gid: string; msg_64: string; at: number }> = [];
const fetchCalls: Array<{ gid: string; after?: number }> = [];
// Test hook: inspect durable state at the moment a post is attempted.
let captureAtPost: (() => Promise<void>) | null = null;
const storeWelcomeCalls: Array<{ welcome_64: string; target_pk: string }> = [];

const fakeClient = {
	async PostGroupMessage(input: { gid: string; msg_64: string }) {
		// Real server: decodeOpaqueMessageBase64 -> record -> encodeBase64 on
		// the way back out. Reproduce the codec round-trip exactly.
		const msg_64 = bytesToBase64(base64ToBytes(input.msg_64));
		const cursor = ++postCursor;
		stored.push({ cursor, gid: input.gid, msg_64, at: Math.floor(Date.now() / 1000) });
		await captureAtPost?.();
		return { cursor, at: Math.floor(Date.now() / 1000), gid: input.gid };
	},
	async FetchManyGroupMessages(input: { groups: Array<{ gid: string; after?: number }> }) {
		const out: typeof stored = [];
		for (const req of input.groups) {
			fetchCalls.push({ gid: req.gid, after: req.after });
			for (const m of stored) {
				if (m.gid !== req.gid) continue;
				if (req.after !== undefined && m.cursor <= req.after) continue;
				out.push(m);
			}
		}
		return { messages: out };
	},
	async ConsumeKeyPackage(input: { id: string }) {
		const dave = input.id === davePubkey;
		return {
			keyPackage: {
				pk: dave ? davePubkey : carolPubkey,
				kp_ref: dave ? 'kp-dave' : 'kp-carol',
				event: { id: dave ? 'ev-dave' : 'ev', sig: 'sig' } as never
			}
		};
	},
	async StoreWelcome(input: { welcome_64: string; target_pk: string }) {
		storeWelcomeCalls.push(input);
		return { ok: true };
	}
};

vi.mock('$app/environment', () => ({ browser: false }));

vi.mock('$lib/services/chatRuntime', () => ({
	assertCoordinatorOperationActive: vi.fn(),
	getCoordinatorClient: vi.fn(() => fakeClient),
	requireActiveAccount: vi.fn(() => account),
	withCoordinatorClient: vi.fn(
		(_a: unknown, _k: string, op: (c: typeof fakeClient) => Promise<unknown>) => op(fakeClient)
	),
	withCoordinatorClientRetry: vi.fn(
		(_a: unknown, _k: string, op: (c: typeof fakeClient) => Promise<unknown>) => op(fakeClient)
	)
}));

vi.mock('$lib/services/accountManager.svelte', () => ({
	manager: {
		getActive: () => account,
		getAccount: () => account,
		active$: { subscribe: () => () => {} },
		accounts$: { subscribe: () => () => {} }
	},
	activeAccount: { subscribe: () => () => {} },
	logout: () => {}
}));

vi.mock('$lib/services/chatCoordinators.svelte', () => ({ markCoordinatorUsed: vi.fn() }));

vi.mock('$lib/services/chatWelcomeNotifications.svelte', () => ({
	getWelcomeNotification: vi.fn(),
	markWelcomeAccepted: vi.fn()
}));

vi.mock('$lib/services/chatJoinRequests.svelte', () => ({ removeSentJoinRequest: vi.fn() }));

vi.mock('$lib/services/chatGroupWatchStatus.svelte', () => ({
	isGroupActivelyWatched: vi.fn(() => true),
	isGroupFeedLive: vi.fn(() => true)
}));

vi.mock('$lib/services/nativeBridge', () => ({
	advanceNativeCursor: vi.fn(),
	groupFetchWatermark: vi.fn(() => 0)
}));

vi.mock('$lib/queries/chatKeyPackageQueries', () => ({
	fetchCoordinatorAvailableKeyPackages: vi.fn(async () => [])
}));
vi.mock('$lib/query-client', () => ({
	queryClient: {
		invalidateQueries: vi.fn(),
		removeQueries: vi.fn(),
		fetchQuery: vi.fn((opts: { queryFn: () => Promise<unknown> }) => opts.queryFn())
	}
}));

// The invite consumes the target's published key package; the publication-event
// parse is orthogonal to what is under test.
vi.mock('$lib/services/chatMlsUtils', async (importOriginal) => {
	const actual = await importOriginal<typeof import('$lib/services/chatMlsUtils')>();
	return {
		...actual,
		parseConsumedPublishedKeyPackage: vi.fn(async ({ stablePubkey }: { stablePubkey: string }) =>
			stablePubkey === davePubkey ? daveKeyPackage.publicPackage : carolKeyPackage.publicPackage
		)
	};
});

// Real multi-device module except the network-facing seams (mirrors
// chatGroups.test.ts). isMultiDeviceActive stays real: no config = off.
vi.mock('$lib/services/multiDevice.svelte', async (importOriginal) => {
	const actual = await importOriginal<typeof import('$lib/services/multiDevice.svelte')>();
	return {
		...actual,
		reconcileTipForOutbound: vi.fn(async () => true),
		reconcileMultiDeviceNow: vi.fn(async () => ({
			status: 'off',
			counts: { seeded: 0, fastForwarded: 0, skipped: 0, dropped: 0, ignored: 0 }
		})),
		isMultiDeviceActive: vi.fn(() => false),
		onGroupStateAdvance: vi.fn(),
		onMetaStateChange: vi.fn()
	};
});

// Key packages: real ts-mls generation, no coordinator publish.
vi.mock('$lib/services/chatKeyPackages.svelte', () => ({
	createChatKeyPackage: vi.fn(async () => {
		const generated = await makeKeyPackage(account.pubkey, true);
		return {
			keyPackage: generated.publicPackage,
			privateKeyPackage: generated.privatePackage,
			record: {
				id: 'kp-1',
				ownerPubkey: account.pubkey,
				label: 'kp',
				isLastResort: false,
				keyPackageRef: 'kp-ref-1',
				keyPackageBase64: bytesToBase64(encode(keyPackageEncoder, generated.publicPackage)),
				privateKeyPackageBase64: bytesToBase64(
					encode(privateKeyPackageEncoder, generated.privatePackage)
				),
				cipherSuite: 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519',
				createdAt: Date.now(),
				publishedCoordinatorKeys: []
			}
		};
	}),
	pruneZombieKeyPackages: vi.fn(async () => {}),
	getChatKeyPackage: vi.fn(),
	decodeStoredKeyPackage: vi.fn()
}));

// IndexedDB semantics: `put` structured-clones the record. Svelte $state
// proxies are not structured-cloneable — DataCloneError — which aborts the
// whole putGroup transaction in the browser. The memory backend spreads
// instead of cloning and would hide the leak, so wrap it.
const putAttempts: Array<{ ok: boolean; error?: string }> = [];
vi.mock('$lib/storage/chatStorage', async (importOriginal) => {
	const actual = await importOriginal<typeof import('$lib/storage/chatStorage')>();
	const real = await actual.getChatStorage();
	return {
		...actual,
		getChatStorage: async () => {
			const storage = Object.create(real) as typeof real;
			storage.putGroup = async (group: Parameters<typeof real.putGroup>[0]) => {
				try {
					structuredClone(group);
					putAttempts.push({ ok: true });
				} catch (error) {
					putAttempts.push({ ok: false, error: String(error) });
					throw error; // IDB put() throws synchronously
				}
				return real.putGroup(group);
			};
			return storage;
		}
	};
});

import {
	createChatGroup,
	getChatGroup,
	updateChatGroupMetadata,
	ingestIncomingChatGroupMessages,
	listChatGroupSyncIssues,
	listChatGroupMessages,
	sendChatGroupMessage,
	inviteChatGroupMembers,
	decodeStoredGroupState,
	persistGroup,
	postOwnLeafAccountProofCommit,
	replaceGroup,
	reloadChatGroupsForOwner,
	repairSharedLeafRatchetDivergence,
	type StoredChatGroup
} from './chatGroups.svelte';
import {
	createApplicationMessageBase64,
	createUnsignedCordnMessageEvent,
	encodeAuthenticatedSender,
	staleGenerationLeafIndex,
	isSiblingCommitMessage,
	unrecoveredDropHorizon
} from './chatGroupMessages.svelte';
import { joinGroupFromWelcome } from '$lib/services/chatMlsUtils';
import { acceptWelcomeToGroup } from '$lib/services/chatGroupLifecycle.svelte';
import { decodeStoredKeyPackage, getChatKeyPackage } from '$lib/services/chatKeyPackages.svelte';
import { isMultiDeviceActive } from '$lib/services/multiDevice.svelte';
import { getChatStorage } from '$lib/storage/chatStorage';
import { encryptGroupPayloadBase64 } from '$lib/services/chatGroupPayloadCrypto';
import { CoordinatorRejectedError } from '$lib/services/coordinatorClient';
import { generateNotificationPreviews } from '$lib/services/chatNotificationPreview';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import {
	requestAccountIdentityProof,
	getConfirmedAccountPubkeys,
	verifyLeafAccountIdentityProof
} from '$lib/services/chatAccountIdentityProof';
import { getOwnLeafNode } from 'ts-mls';

function decodeEpoch(stateBase64: string): bigint {
	const decoded = clientStateDecoder(base64ToBytes(stateBase64), 0);
	if (!decoded) throw new Error('undecodable state');
	return decoded[0].groupContext.epoch;
}

async function deliverEcho(groupId: string) {
	const echo = stored[stored.length - 1];
	return ingestIncomingChatGroupMessages(groupId, [
		{ cursor: echo.cursor, createdAt: echo.at, opaqueMessageBase64: echo.msg_64 }
	]);
}

function issueDetails(groupId: string) {
	return listChatGroupSyncIssues(groupId).map((issue) => issue.detail);
}

beforeEach(async () => {
	postCursor = 0;
	stored = [];
	fetchCalls.length = 0;
	putAttempts.length = 0;
	storeWelcomeCalls.length = 0;
	captureAtPost = null;
	vi.mocked(isMultiDeviceActive).mockReturnValue(false);
	carolKeyPackage = await makeKeyPackage(carolPubkey);
	daveKeyPackage = await makeKeyPackage(davePubkey);
});

describe('own-commit adoption (report-05 regression)', () => {
	test('happy path: the renamer adopts the new epoch and recognizes its own commit echo', async () => {
		const group = await createChatGroup({ name: 'e2e', coordinatorKey: 'ef'.repeat(32) });
		expect(decodeEpoch(getChatGroup(group.id)!.stateBase64)).toBe(0n);

		// rig: "Bob creates a group with Carol in it" — real add-member commit.
		const invite = await inviteChatGroupMembers({
			groupId: group.id,
			targets: [{ identifier: carolPubkey, expectedStablePubkey: carolPubkey }]
		});
		expect(invite.failures, 'the invite must succeed').toEqual([]);
		expect(decodeEpoch(getChatGroup(group.id)!.stateBase64)).toBe(1n);

		// rig: "they exchange a message" before the rename (exercises the
		// adoptOwnCommitEvidence probe path over earlier messages).
		await sendChatGroupMessage({ groupId: group.id, content: 'hello' });

		await updateChatGroupMetadata({ groupId: group.id, name: 'e2e renamed' });

		// The renamer must have adopted the post-Commit state, and the durable
		// record must carry it plus the pending op for the self-echo match.
		expect(decodeEpoch(getChatGroup(group.id)!.stateBase64), 'adopt the new epoch').toBe(2n);
		const storage = await getChatStorage();
		const record = await storage.getGroup(group.id);
		expect(record?.pendingEpochOperations?.length ?? 0, 'op persisted').toBeGreaterThanOrEqual(1);
		expect(
			putAttempts.filter((attempt) => !attempt.ok),
			'all puts clone-clean'
		).toEqual([]);

		// Deliver the self-echo through the real ingest path (watch route).
		await deliverEcho(group.id);
		expect(issueDetails(group.id), 'no sync issues on the self-echo').toEqual([]);
		expect(decodeEpoch(getChatGroup(group.id)!.stateBase64)).toBe(2n);
	});

	test('bug 1: an ambiguous post must not strand the epoch — op + state durable before post', async () => {
		const group = await createChatGroup({ name: 'ambiguous', coordinatorKey: 'ef'.repeat(32) });
		await sendChatGroupMessage({ groupId: group.id, content: 'hello' });

		// Invariant under test: at the moment the Commit hits the wire, the
		// pending op and the adopted post-Commit state are already durable.
		const storage = await getChatStorage();
		let epochAtPost: bigint | undefined;
		let opsAtPost = 0;
		captureAtPost = async () => {
			const record = await storage.getGroup(group.id);
			epochAtPost = record ? decodeEpoch(bytesToBase64(record.stateBytes)) : undefined;
			opsAtPost = record?.pendingEpochOperations?.length ?? 0;
		};

		const originalPost = fakeClient.PostGroupMessage;
		fakeClient.PostGroupMessage = async (input) => {
			await originalPost(input); // server stores it...
			throw new Error('Request timed out'); // ...but the ack is lost
		};
		let flowError: unknown;
		try {
			await updateChatGroupMetadata({ groupId: group.id, name: 'renamed' });
		} catch (error) {
			flowError = error;
		} finally {
			fakeClient.PostGroupMessage = originalPost;
		}
		expect(String(flowError), 'the post failure still surfaces').toContain('timed out');

		// (a) durable record already carries the Commit's epoch + its op.
		expect(epochAtPost, 'adopted state must be durable before the post').toBe(1n);
		expect(opsAtPost, 'pending op must be durable before the post').toBeGreaterThanOrEqual(1);

		// (b) even a reload straight after the failed flow cannot lose them,
		// and the late self-echo is recognized instead of sibling-skipped.
		await reloadChatGroupsForOwner(account.pubkey);
		await deliverEcho(group.id);
		expect(issueDetails(group.id), 'no skip / no decrypt noise on the echo').toEqual([]);
		expect(decodeEpoch(getChatGroup(group.id)!.stateBase64), 'not deaf: epoch adopted').toBe(1n);
	});

	test('bug 2: a redelivered self-echo is permanently recognized as consumed', async () => {
		const group = await createChatGroup({ name: 'redelivery', coordinatorKey: 'ef'.repeat(32) });

		// Self-update Commit #1: synthesizes NO system message, so nothing records
		// its cursor as consumed — exactly the class where re-delivery bites.
		await repairSharedLeafRatchetDivergence(group.id, '0');
		const firstEcho = stored[stored.length - 1];
		const firstDelivery = {
			cursor: firstEcho.cursor,
			createdAt: firstEcho.at,
			opaqueMessageBase64: firstEcho.msg_64
		};
		await ingestIncomingChatGroupMessages(group.id, [firstDelivery]);
		expect(issueDetails(group.id), 'first delivery is clean').toEqual([]);

		// Commit #2 forces the pending-op reconcile that finalizes op #1
		await repairSharedLeafRatchetDivergence(group.id, '1');
		const secondEcho = stored[stored.length - 1];
		await ingestIncomingChatGroupMessages(group.id, [
			{
				cursor: secondEcho.cursor,
				createdAt: secondEcho.at,
				opaqueMessageBase64: secondEcho.msg_64
			}
		]);

		// a backlog/subscription race re-delivers echo #1: it must dedupe like
		// any already-consumed message instead of failing decryption
		await ingestIncomingChatGroupMessages(group.id, [firstDelivery]);
		expect(issueDetails(group.id), 'a re-delivered own commit must not fail decrypt').toEqual([]);
	});

	test('bug 3: records handed to storage must be structured-clone-clean (IDB put boundary)', async () => {
		const group = await createChatGroup({ name: 'idb', coordinatorKey: 'ef'.repeat(32) });
		putAttempts.length = 0;

		// Simulate the reactive store handing over $state-proxied nested fields
		// (what the browser store does): the storage boundary must unwrap them,
		// or the IDB transaction aborts wholesale (DataCloneError).
		persistGroup({
			...getChatGroup(group.id)!,
			branch: new Proxy({ kind: 'live', sinceEpoch: '0' }, {}) as StoredChatGroup['branch'],
			skippedSiblingCommit: new Proxy(
				{ epoch: '1', cursor: 3 },
				{}
			) as StoredChatGroup['skippedSiblingCommit']
		});
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(
			putAttempts.filter((attempt) => !attempt.ok),
			'putGroup receives clone-clean data'
		).toEqual([]);
		const storage = await getChatStorage();
		const record = await storage.getGroup(group.id);
		expect(record, 'the write must actually land').toBeTruthy();
		expect(() => structuredClone(record)).not.toThrow();
	});

	test('bug 4: a failing StoreWelcome must not abort ingestion (wedge)', async () => {
		const group = await createChatGroup({ name: 'welcome', coordinatorKey: 'ef'.repeat(32) });
		const originalWelcome = fakeClient.StoreWelcome;
		fakeClient.StoreWelcome = async () => {
			throw new Error('key package expired'); // permanent rejection
		};
		let inviteResult: Awaited<ReturnType<typeof inviteChatGroupMembers>> | undefined;
		try {
			// Pre-fix the failing welcome aborts the whole sync and the invite
			// throws — nothing persists and the group is wedged forever.
			inviteResult = await inviteChatGroupMembers({
				groupId: group.id,
				targets: [{ identifier: carolPubkey, expectedStablePubkey: carolPubkey }]
			});
		} finally {
			fakeClient.StoreWelcome = originalWelcome;
		}
		expect(inviteResult?.failures, 'the invite survives the welcome failure').toEqual([]);
		expect(decodeEpoch(getChatGroup(group.id)!.stateBase64)).toBe(1n);

		// the op stays pending so a later sync can retry the welcome
		const storage = await getChatStorage();
		const record = await storage.getGroup(group.id);
		expect(record?.pendingEpochOperations?.length ?? 0).toBeGreaterThanOrEqual(1);

		// and the group is not wedged: a follow-up message still lands
		await sendChatGroupMessage({ groupId: group.id, content: 'still alive' });
		expect(
			listChatGroupMessages(group.id).some((message) => message.content === 'still alive')
		).toBe(true);
	});

	test('an add keeps the base epoch readable for its post-commit catch-up', async () => {
		const group = await createChatGroup({
			name: 'pre-add traffic',
			coordinatorKey: 'ef'.repeat(32)
		});
		const preState = clientStateDecoder(base64ToBytes(getChatGroup(group.id)!.stateBase64), 0)![0];
		const made = await createApplicationMessageBase64({
			state: preState,
			event: createUnsignedCordnMessageEvent({
				pubkey: account.pubkey,
				content: 'just before the add',
				kind: 9,
				tags: [],
				createdAt: Math.floor(Date.now() / 1000)
			}),
			authenticatedData: encodeAuthenticatedSender(account.pubkey)
		});
		const { encryptedBase64 } = await encryptGroupPayloadBase64({
			state: preState,
			opaqueMessageBase64: made.opaqueMessageBase64
		});

		// The message lands after the pre-commit catch-up and before our Commit:
		// exactly the window the invite's post-commit fetch replays at the new epoch.
		const originalPost = fakeClient.PostGroupMessage;
		fakeClient.PostGroupMessage = async (input) => {
			const cursor = ++postCursor;
			stored.push({
				cursor,
				gid: group.id,
				msg_64: encryptedBase64,
				at: Math.floor(Date.now() / 1000)
			});
			return originalPost(input);
		};
		try {
			const first = await inviteChatGroupMembers({
				groupId: group.id,
				targets: [{ identifier: carolPubkey, expectedStablePubkey: carolPubkey }]
			});
			expect(first.failures).toEqual([]);
			expect(getChatGroup(group.id)!.staleMark, 'no false missed-update mark').toBeUndefined();
			expect(
				listChatGroupMessages(group.id).some(
					(message) => message.content === 'just before the add'
				),
				'pre-add traffic is retained'
			).toBe(true);
			expect(
				getChatGroup(group.id)!.snapshots.some((snapshot) => snapshot.status === 'tentative'),
				'the new epoch is still tentative'
			).toBe(true);

			// A second add needs no exogenous message: the tentative epoch is usable.
			const second = await inviteChatGroupMembers({
				groupId: group.id,
				targets: [{ identifier: davePubkey, expectedStablePubkey: davePubkey }]
			});
			expect(second.failures).toEqual([]);
			expect(decodeEpoch(getChatGroup(group.id)!.stateBase64)).toBe(2n);
		} finally {
			fakeClient.PostGroupMessage = originalPost;
		}
	});

	test('guard: a failed probe fetch in adoptOwnCommitEvidence does not break adoption', async () => {
		const group = await createChatGroup({ name: 'probe', coordinatorKey: 'ef'.repeat(32) });
		await inviteChatGroupMembers({
			groupId: group.id,
			targets: [{ identifier: carolPubkey, expectedStablePubkey: carolPubkey }]
		});
		await sendChatGroupMessage({ groupId: group.id, content: 'hello' });

		const originalFetch = fakeClient.FetchManyGroupMessages;
		let failFetch = false;
		fakeClient.FetchManyGroupMessages = async (input) => {
			if (failFetch) throw new Error('coordinator unreachable');
			return originalFetch(input);
		};
		failFetch = true;
		try {
			await updateChatGroupMetadata({ groupId: group.id, name: 'renamed' });
		} finally {
			failFetch = false;
			fakeClient.FetchManyGroupMessages = originalFetch;
		}

		expect(decodeEpoch(getChatGroup(group.id)!.stateBase64)).toBe(2n);
		const storage = await getChatStorage();
		const record = await storage.getGroup(group.id);
		expect(record?.pendingEpochOperations?.length ?? 0).toBe(1);
	});
});

describe('behind-group guard and rejection rollback (report-05 amplifiers)', () => {
	test('bug 5: a group behind a skipped sibling commit must refuse sends and commits', async () => {
		const group = await createChatGroup({ name: 'behind', coordinatorKey: 'ef'.repeat(32) });
		// The skip path leaves this evidence on the record; without multi-device
		// there is no fast-forward that can heal it — staging from the stale
		// state is how forks and "kicked" members happen (spec §10).
		replaceGroup(group.id, {
			...getChatGroup(group.id)!,
			skippedSiblingCommit: { epoch: '0', cursor: 5 }
		});

		await expect(
			sendChatGroupMessage({ groupId: group.id, content: 'nope' })
		).rejects.toMatchObject({ name: 'GroupBehindSiblingError' });
		await expect(
			updateChatGroupMetadata({ groupId: group.id, name: 'nope' })
		).rejects.toMatchObject({ name: 'GroupBehindSiblingError' });
	});

	test('bug 6: a definitively rejected commit must roll the intent back', async () => {
		const group = await createChatGroup({ name: 'keep me', coordinatorKey: 'ef'.repeat(32) });
		const originalPost = fakeClient.PostGroupMessage;
		fakeClient.PostGroupMessage = async () => {
			// The coordinator answered with an error: the commit was NOT applied.
			throw new CoordinatorRejectedError('rate limited');
		};
		let flowError: unknown;
		try {
			await updateChatGroupMetadata({ groupId: group.id, name: 'renamed' });
		} catch (error) {
			flowError = error;
		} finally {
			fakeClient.PostGroupMessage = originalPost;
		}
		expect(String(flowError)).toContain('rate limited');

		// the intent rolls back: no ahead-of-stream state, no stranded op
		const after = getChatGroup(group.id)!;
		expect(decodeEpoch(after.stateBase64), 'state must roll back').toBe(0n);
		expect(after.metadata?.name, 'metadata must roll back').toBe('keep me');
		const storage = await getChatStorage();
		const record = await storage.getGroup(group.id);
		expect(record?.pendingEpochOperations?.length ?? 0, 'the op must be dropped').toBe(0);
	});
});

describe('sibling-commit detector (spec §10, cross-device)', () => {
	test('guard: a sibling commit is detected, recorded, and contains the damage', async () => {
		const group = await createChatGroup({ name: 'sibling', coordinatorKey: 'ef'.repeat(32) });

		// What a SECOND device of ours posts: a self-update Commit from the same
		// identity sealed at the shared epoch — this device has no pending op for
		// it, which is exactly the cross-device shape the skip detector keys on.
		const decoded = clientStateDecoder(base64ToBytes(getChatGroup(group.id)!.stateBase64), 0);
		const siblingState = decoded![0];
		const siblingCommit = await createSelfUpdateCommit({ state: siblingState });
		const { encryptedBase64 } = await encryptGroupPayloadBase64({
			state: siblingState,
			opaqueMessageBase64: siblingCommit.commitMessageBase64
		});
		await ingestIncomingChatGroupMessages(group.id, [
			{ cursor: 1, createdAt: Math.floor(Date.now() / 1000), opaqueMessageBase64: encryptedBase64 }
		]);

		// detection: the skip is recorded as fork evidence + a sync issue,
		// and the group neither self-removes nor poisons nor advances
		expect(
			issueDetails(group.id).some((detail) => detail.startsWith('Skipped sibling commit'))
		).toBe(true);
		expect(getChatGroup(group.id)?.skippedSiblingCommit).toBeTruthy();
		expect(decodeEpoch(getChatGroup(group.id)!.stateBase64)).toBe(0n);
		expect(getChatGroup(group.id)!.removedAtCursor).toBeUndefined();
		expect(getChatGroup(group.id)!.poisonedAtCursor).toBeUndefined();

		// containment: the stale state stages nothing (spec §10)
		await expect(
			sendChatGroupMessage({ groupId: group.id, content: 'nope' })
		).rejects.toMatchObject({ name: 'GroupBehindSiblingError' });
		await expect(
			updateChatGroupMetadata({ groupId: group.id, name: 'nope' })
		).rejects.toMatchObject({ name: 'GroupBehindSiblingError' });
	});
});

describe('notification preview isolation', () => {
	test('decrypts a staged row without touching authoritative state, and rejects another owner', async () => {
		const group = await createChatGroup({
			name: 'preview isolation',
			coordinatorKey: 'ef'.repeat(32)
		});
		await inviteChatGroupMembers({
			groupId: group.id,
			targets: [{ identifier: carolPubkey, expectedStablePubkey: carolPubkey }]
		});
		await deliverEcho(group.id);
		const welcome = storeWelcomeCalls.at(-1)!;
		const carolState = await joinGroupFromWelcome({
			welcomeBase64: welcome.welcome_64,
			keyPackage: carolKeyPackage.publicPackage,
			privateKeyPackage: carolKeyPackage.privatePackage
		});
		const made = await createApplicationMessageBase64({
			state: carolState,
			event: createUnsignedCordnMessageEvent({
				pubkey: carolPubkey,
				// Mention token: the preview runtime has no profile store, so only the
				// native name map can turn it into a name.
				content: `hello from carol nostr:${nip19.npubEncode(carolPubkey)}`,
				kind: 9,
				tags: [],
				createdAt: Math.floor(Date.now() / 1000)
			}),
			authenticatedData: encodeAuthenticatedSender(carolPubkey)
		});
		const { encryptedBase64 } = await encryptGroupPayloadBase64({
			state: carolState,
			opaqueMessageBase64: made.opaqueMessageBase64
		});
		const rows = [
			{
				gid: group.id,
				cursor: 2,
				msg64: encryptedBase64,
				at: Date.now()
			}
		];
		const storage = await getChatStorage();
		const before = await storage.getGroup(group.id);

		const previews = await generateNotificationPreviews({
			accountPubkey: account.pubkey,
			rows,
			// The cached label names the mention; it must NOT prefix the 1:1 line
			// (the title already names the peer).
			displayNames: { [group.id]: { [carolPubkey]: 'Carol' } }
		});
		expect(previews).toEqual([
			expect.objectContaining({
				gid: group.id,
				body: 'hello from carol @Carol',
				count: 1,
				cursor: 2
			})
		]);

		// The clone must not advance the real ratchet or write any history.
		const after = await storage.getGroup(group.id);
		expect(after?.stateBytes).toEqual(before?.stateBytes);
		expect(after?.fetchCursor).toBe(before?.fetchCursor);
		expect(after?.messages).toHaveLength(before?.messages.length ?? 0);

		// A sweep for a different account must not decrypt this account's group.
		expect(await generateNotificationPreviews({ accountPubkey: 'ff'.repeat(32), rows })).toEqual(
			[]
		);
	});
});

describe('ratchet-repair trigger discipline (fork-MR scenario I)', () => {
	// A generation chain from one state: message N seals generation N. ts-mls
	// retains the newest 10 generations (`retainKeysForGenerations`), so a
	// re-sent generation only fails once the chain has moved past the window —
	// the shape of a shared-leaf sibling whose ratchet replica is behind (own
	// leaf) or an account's two devices colliding (their leaf).
	async function craftGenerationChain(state: ClientState, pubkey: string, count: number) {
		const out: string[] = [];
		let current = state;
		for (let i = 0; i < count; i++) {
			const made = await createApplicationMessageBase64({
				state: current,
				event: createUnsignedCordnMessageEvent({
					pubkey,
					content: `gen-${i}`,
					kind: 9,
					tags: [],
					createdAt: Math.floor(Date.now() / 1000)
				}),
				authenticatedData: encodeAuthenticatedSender(pubkey)
			});
			const { encryptedBase64 } = await encryptGroupPayloadBase64({
				state,
				opaqueMessageBase64: made.opaqueMessageBase64
			});
			out.push(encryptedBase64);
			current = made.newState;
		}
		return out;
	}

	async function deliver(groupId: string, cursor: number, opaqueMessageBase64: string) {
		await ingestIncomingChatGroupMessages(groupId, [
			{ cursor, createdAt: Math.floor(Date.now() / 1000), opaqueMessageBase64 }
		]);
	}

	test('an own-leaf stale generation is attributed to our leaf and asks for the repair', async () => {
		vi.mocked(isMultiDeviceActive).mockReturnValue(true);
		const group = await createChatGroup({ name: 'repair', coordinatorKey: 'ef'.repeat(32) });
		const state = clientStateDecoder(base64ToBytes(getChatGroup(group.id)!.stateBase64), 0)![0];
		const chain = await craftGenerationChain(state, account.pubkey, 12);
		for (let i = 0; i < chain.length; i++) await deliver(group.id, i + 1, chain[i]);
		// the sibling's shape: generation 0 re-sent after the chain moved on
		await deliver(group.id, chain.length + 1, chain[0]);

		// the failure carries the sender leaf, and it is ours (creator = leaf 0)
		const stale = issueDetails(group.id).find((detail) =>
			detail.startsWith('Desired gen in the past')
		);
		expect(stale, 'the collision is recorded').toBeTruthy();
		expect(staleGenerationLeafIndex(stale!)).toBe(0);

		// The randomized 2–10s defer lets a sibling's repair land first.
		await vi.waitFor(() => expect(postCursor).toBeGreaterThan(0), { timeout: 12_000 });
		expect(decodeEpoch(getChatGroup(group.id)!.stateBase64)).toBe(1n);
	}, 15_000);

	test("another member's stale generation is recorded but never repaired here", async () => {
		vi.mocked(isMultiDeviceActive).mockReturnValue(true);
		const group = await createChatGroup({ name: 'no-repair', coordinatorKey: 'ef'.repeat(32) });
		await inviteChatGroupMembers({
			groupId: group.id,
			targets: [{ identifier: carolPubkey, expectedStablePubkey: carolPubkey }]
		});
		await deliverEcho(group.id); // add commit confirmed → welcome stored
		const welcome = storeWelcomeCalls.at(-1)!;
		const carolState = await joinGroupFromWelcome({
			welcomeBase64: welcome.welcome_64,
			keyPackage: carolKeyPackage.publicPackage,
			privateKeyPackage: carolKeyPackage.privatePackage
		});
		const chain = await craftGenerationChain(carolState, carolPubkey, 12);
		for (let i = 0; i < chain.length; i++) await deliver(group.id, i + 2, chain[i]);
		const postsBefore = postCursor;
		// carol's own generation 0 re-sent: HER account's devices collided
		await deliver(group.id, chain.length + 2, chain[0]);

		// the collision is recorded and attributed — to CAROL's leaf, not ours
		const stale = issueDetails(group.id).find((detail) =>
			detail.startsWith('Desired gen in the past')
		);
		expect(stale, 'the collision is recorded').toBeTruthy();
		expect(staleGenerationLeafIndex(stale!)).toBeGreaterThan(0);

		// ...and nothing is repaired here: her two devices colliding is their
		// account's to settle (a repair from every member was 7 commits in 8
		// minutes in the live incident this guards)
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(postCursor, 'no repair commit').toBe(postsBefore);
		expect(decodeEpoch(getChatGroup(group.id)!.stateBase64)).toBe(1n); // unchanged
	});

	test('an unattributed stale-generation failure never asks for a repair', () => {
		expect(staleGenerationLeafIndex('Desired gen in the past')).toBeUndefined();
	});
});

describe('stale-epoch discipline (staircase StaleEpochTest)', () => {
	const garbage = () => bytesToBase64(new Uint8Array(64).fill(7));

	async function deliverPayload(groupId: string, cursor: number, opaqueMessageBase64: string) {
		await ingestIncomingChatGroupMessages(groupId, [
			{ cursor, createdAt: Math.floor(Date.now() / 1000), opaqueMessageBase64 }
		]);
	}

	async function craftReadableMessage(stateBase64: string, content: string) {
		const state = clientStateDecoder(base64ToBytes(stateBase64), 0)![0];
		const made = await createApplicationMessageBase64({
			state,
			event: createUnsignedCordnMessageEvent({
				pubkey: account.pubkey,
				content,
				kind: 9,
				tags: [],
				createdAt: Math.floor(Date.now() / 1000)
			}),
			authenticatedData: encodeAuthenticatedSender(account.pubkey)
		});
		const { encryptedBase64 } = await encryptGroupPayloadBase64({
			state,
			opaqueMessageBase64: made.opaqueMessageBase64
		});
		return encryptedBase64;
	}

	test('one unopenable payload refuses changes but not sends', async () => {
		const group = await createChatGroup({ name: 'stale', coordinatorKey: 'ef'.repeat(32) });
		await deliverPayload(group.id, 1, garbage());

		// a Commit staged from this view could split the group (seen live: an
		// approval from 10 epochs back) — refused
		await expect(
			updateChatGroupMetadata({ groupId: group.id, name: 'nope' })
		).rejects.toMatchObject({ name: 'GroupBehindSiblingError' });
		// one stray message must not block chat
		await sendChatGroupMessage({ groupId: group.id, content: 'still fine' });
		expect(listChatGroupMessages(group.id).some((m) => m.content === 'still fine')).toBe(true);
	});

	test('a run of two holds sends while unproven; a converged catch-up or a readable message clears it', async () => {
		const group = await createChatGroup({ name: 'stale2', coordinatorKey: 'ef'.repeat(32) });
		await deliverPayload(group.id, 1, garbage());
		await deliverPayload(group.id, 2, garbage());
		expect(getChatGroup(group.id)!.staleMark?.unopenableCount).toBe(2);

		// two in a row: the device MAY be behind — holds sends while the
		// catch-up cannot prove otherwise (here: the coordinator unreachable).
		const originalFetch = fakeClient.FetchManyGroupMessages;
		fakeClient.FetchManyGroupMessages = async () => {
			throw new Error('Network error');
		};
		await expect(
			sendChatGroupMessage({ groupId: group.id, content: 'nope' })
		).rejects.toMatchObject({ name: 'GroupBehindSiblingError' });
		fakeClient.FetchManyGroupMessages = originalFetch;

		// The wedged-send heal: a SUCCESSFUL catch-up fetch that returns
		// nothing beyond our cursor (plus a drained drop-recovery window)
		// proves convergence — the unopenables are lagging/garbage traffic,
		// not missed updates. The hold lifts and the send goes through.
		await sendChatGroupMessage({ groupId: group.id, content: 'proven fine' });
		expect(getChatGroup(group.id)!.staleMark).toBeUndefined();
		expect(listChatGroupMessages(group.id).some((m) => m.content === 'proven fine')).toBe(true);

		// the mark is gone: commits work again
		await updateChatGroupMetadata({ groupId: group.id, name: 'back to normal' });
		expect(getChatGroup(group.id)!.metadata?.name).toBe('back to normal');
	});

	test('a readable message clears the mark on the live path without any send', async () => {
		const group = await createChatGroup({ name: 'stale3', coordinatorKey: 'ef'.repeat(32) });
		await deliverPayload(group.id, 1, garbage());
		await deliverPayload(group.id, 2, garbage());
		expect(getChatGroup(group.id)!.staleMark?.unopenableCount).toBe(2);

		// a message sealed for our epoch proves we are on the group's line
		const readable = await craftReadableMessage(getChatGroup(group.id)!.stateBase64, 'readable');
		await deliverPayload(group.id, 3, readable);
		expect(getChatGroup(group.id)!.staleMark).toBeUndefined();
	});

	test('scenario E: a held payload keeps the cursor from passing it', async () => {
		vi.mocked(isMultiDeviceActive).mockReturnValue(true);
		const group = await createChatGroup({ name: 'floor', coordinatorKey: 'ef'.repeat(32) });
		const readable = await craftReadableMessage(getChatGroup(group.id)!.stateBase64, 'readable');
		// one batch: an unopenable payload @1 then a readable message @2
		await ingestIncomingChatGroupMessages(group.id, [
			{ cursor: 1, createdAt: Math.floor(Date.now() / 1000), opaqueMessageBase64: garbage() },
			{ cursor: 2, createdAt: Math.floor(Date.now() / 1000), opaqueMessageBase64: readable }
		]);

		// later messages may still be read in the same pass (and the readable one
		// proves we are on the group's line — the mark goes), but NO message may
		// carry fetchCursor past the held one: the coordinator never resends by
		// cursor, so passing it would make it unrecoverable
		expect(getChatGroup(group.id)!.fetchCursor).toBe(0);
		expect(listChatGroupMessages(group.id).some((m) => m.content === 'readable')).toBe(true);
		expect(getChatGroup(group.id)!.staleMark).toBeUndefined();
	});
});

describe('commit race and settlement (staircase RaceTest / OwnCommitTest)', () => {
	async function carolJoinsAGroup(name: string) {
		const group = await createChatGroup({ name, coordinatorKey: 'ef'.repeat(32) });
		await inviteChatGroupMembers({
			groupId: group.id,
			targets: [{ identifier: carolPubkey, expectedStablePubkey: carolPubkey }]
		});
		await deliverEcho(group.id); // add commit confirmed → welcome stored
		const welcome = storeWelcomeCalls.at(-1)!;
		const carolState = await joinGroupFromWelcome({
			welcomeBase64: welcome.welcome_64,
			keyPackage: carolKeyPackage.publicPackage,
			privateKeyPackage: carolKeyPackage.privatePackage
		});
		return { group, carolState };
	}

	test('bug 8: a lost commit race rolls back and fails with CommitRaceLostError', async () => {
		const { group, carolState } = await carolJoinsAGroup('keep me');

		// carol's Commit from the SAME base epoch lands on the stream before
		// ours: the coordinator stored hers first and she won the race
		const carolCommit = await createSelfUpdateCommit({ state: carolState });
		const { encryptedBase64: carolSealed } = await encryptGroupPayloadBase64({
			state: carolState,
			opaqueMessageBase64: carolCommit.commitMessageBase64
		});
		// her Commit is stored BEFORE ours: postCursor moves so our post lands at
		// cursor 3 and hers at 2 (the coordinator stored hers first — she won)
		postCursor = 2;
		captureAtPost = async () => {
			const mine = stored[stored.length - 1];
			stored.push({
				cursor: 2,
				gid: mine.gid,
				msg_64: carolSealed,
				at: Math.floor(Date.now() / 1000)
			});
			stored.sort((a, b) => a.cursor - b.cursor);
		};

		await expect(
			updateChatGroupMetadata({ groupId: group.id, name: 'the rename' })
		).rejects.toMatchObject({ name: 'CommitRaceLostError' });
		captureAtPost = null;

		// the change did not happen; the winner's did — and this device is on it
		const settled = getChatGroup(group.id)!;
		expect(settled.metadata?.name).toBe('keep me');
		expect(decodeEpoch(settled.stateBase64)).toBe(2n); // carol's commit applied
		expect(
			listChatGroupMessages(group.id).some((m) => m.content.includes('"systemKind":"commit-lost"')),
			'the chat says the edit did not happen'
		).toBe(true);
		expect(settled.skippedSiblingCommit).toBeUndefined(); // never a sibling's
		const record = await (await getChatStorage()).getGroup(group.id);
		expect(record?.pendingEpochOperations?.every((op) => op.status === 'lost')).toBe(true);

		// ...and the operation is retryable on the winner's state
		await updateChatGroupMetadata({ groupId: group.id, name: 'retried' });
		expect(getChatGroup(group.id)!.metadata?.name).toBe('retried');
		expect(decodeEpoch(getChatGroup(group.id)!.stateBase64)).toBe(3n);
	});

	test('bug 9: a commit that never landed settles as lost and the next one proceeds', async () => {
		const group = await createChatGroup({ name: 'keep me', coordinatorKey: 'ef'.repeat(32) });
		const originalPost = fakeClient.PostGroupMessage;
		fakeClient.PostGroupMessage = async () => {
			throw new Error('network down'); // ambiguous: not a coordinator rejection
		};
		try {
			await expect(updateChatGroupMetadata({ groupId: group.id, name: 'first' })).rejects.toThrow(
				'network down'
			);
		} finally {
			fakeClient.PostGroupMessage = originalPost;
		}
		// adopt-early kept the intent (its fate was unknown)
		expect(decodeEpoch(getChatGroup(group.id)!.stateBase64)).toBe(1n);

		// the next commit settles it: the confirm fetch shows the bytes never
		// landed → lost + rolled back → the second proceeds on the old epoch
		await updateChatGroupMetadata({ groupId: group.id, name: 'second' });
		expect(decodeEpoch(getChatGroup(group.id)!.stateBase64)).toBe(1n);
		expect(getChatGroup(group.id)!.metadata?.name).toBe('second');
		expect(
			listChatGroupMessages(group.id).some((m) => m.content.includes('"systemKind":"commit-lost"'))
		).toBe(true);
	});

	test('bug 10: an unsettled commit blocks the next one (CommitUnconfirmedError)', async () => {
		const group = await createChatGroup({ name: 'keep me', coordinatorKey: 'ef'.repeat(32) });
		const originalPost = fakeClient.PostGroupMessage;
		fakeClient.PostGroupMessage = async () => {
			throw new Error('network down');
		};
		try {
			await expect(updateChatGroupMetadata({ groupId: group.id, name: 'first' })).rejects.toThrow(
				'network down'
			);
		} finally {
			fakeClient.PostGroupMessage = originalPost;
		}

		// the settlement can learn nothing (the confirm fetch fails too) — wait
		// instead of staging a second Commit on a phantom epoch
		const originalFetch = fakeClient.FetchManyGroupMessages;
		fakeClient.FetchManyGroupMessages = async () => {
			throw new Error('coordinator unreachable');
		};
		try {
			await expect(
				updateChatGroupMetadata({ groupId: group.id, name: 'second' })
			).rejects.toMatchObject({ name: 'CommitUnconfirmedError' });
		} finally {
			fakeClient.FetchManyGroupMessages = originalFetch;
		}
		// the intent survives for its echo
		const record = await (await getChatStorage()).getGroup(group.id);
		expect(record?.pendingEpochOperations?.some((op) => op.status !== 'lost')).toBe(true);
	});
});

describe('former-epoch keys (report-05 disappearing messages)', () => {
	const garbage = () => bytesToBase64(new Uint8Array(64).fill(7));

	async function deliverPayload(groupId: string, cursor: number, opaqueMessageBase64: string) {
		await ingestIncomingChatGroupMessages(groupId, [
			{ cursor, createdAt: Math.floor(Date.now() / 1000), opaqueMessageBase64 }
		]);
	}

	async function craftReadableMessage(stateBase64: string, content: string) {
		const state = clientStateDecoder(base64ToBytes(stateBase64), 0)![0];
		const made = await createApplicationMessageBase64({
			state,
			event: createUnsignedCordnMessageEvent({
				pubkey: account.pubkey,
				content,
				kind: 9,
				tags: [],
				createdAt: Math.floor(Date.now() / 1000)
			}),
			authenticatedData: encodeAuthenticatedSender(account.pubkey)
		});
		const { encryptedBase64 } = await encryptGroupPayloadBase64({
			state,
			opaqueMessageBase64: made.opaqueMessageBase64
		});
		return encryptedBase64;
	}

	test('bug 11: a message sealed at the pre-commit epoch is not lost', async () => {
		const group = await createChatGroup({ name: 'formers', coordinatorKey: 'ef'.repeat(32) });
		// sealed at epoch 0 by a sender who had not seen our rename yet
		const lagging = await craftReadableMessage(getChatGroup(group.id)!.stateBase64, 'lagging');
		await updateChatGroupMetadata({ groupId: group.id, name: 'renamed' });
		expect(decodeEpoch(getChatGroup(group.id)!.stateBase64)).toBe(1n);

		// it slips in on the stream BEFORE our commit's echo — report-05's
		// "disappearing messages": pre-fix the outer seal fails at the new epoch
		// and the message is gone for good
		await deliverPayload(group.id, 2, lagging);
		expect(listChatGroupMessages(group.id).some((m) => m.content === 'lagging')).toBe(true);
		expect(getChatGroup(group.id)!.staleMark).toBeUndefined(); // it opened
	});

	test('bug 11b: a former-epoch decrypt is not liveness and keeps the mark', async () => {
		const group = await createChatGroup({ name: 'formers2', coordinatorKey: 'ef'.repeat(32) });
		const lagging = await craftReadableMessage(getChatGroup(group.id)!.stateBase64, 'lagging');
		await updateChatGroupMetadata({ groupId: group.id, name: 'renamed' });

		await deliverPayload(group.id, 2, garbage());
		expect(getChatGroup(group.id)!.staleMark).toBeTruthy();

		// the lagging message opens with a retained former-epoch key — but a
		// message sealed for OUR epoch is the only thing that proves this device
		// is on the group's line (staircase: formerEpoch is not liveness)
		await deliverPayload(group.id, 3, lagging);
		expect(getChatGroup(group.id)!.staleMark).toBeTruthy();

		const current = await craftReadableMessage(getChatGroup(group.id)!.stateBase64, 'current');
		await deliverPayload(group.id, 4, current);
		expect(getChatGroup(group.id)!.staleMark).toBeUndefined();
	});
});

test('bug 12 (fork-MR scenario K): a key package for another identity is refused', async () => {
	const group = await createChatGroup({ name: 'readd', coordinatorKey: 'ef'.repeat(32) });
	const kpQueries = await import('$lib/queries/chatKeyPackageQueries');
	// the listing names carol's slot…
	vi.mocked(kpQueries.fetchCoordinatorAvailableKeyPackages).mockResolvedValueOnce([
		{ pk: carolPubkey, kp_ref: 'kp-carol', last_resort: false, at: 1 }
	] as never);
	const original = fakeClient.ConsumeKeyPackage;
	// …but the coordinator hands out ANOTHER identity's package for it (the
	// re-add case: a stale/orphaned package from before a reinstall)
	fakeClient.ConsumeKeyPackage = async () => ({
		keyPackage: {
			pk: 'ee'.repeat(32),
			kp_ref: 'kp-stranger',
			event: { id: 'ev', sig: 'sig' } as never
		}
	});
	let result: Awaited<ReturnType<typeof inviteChatGroupMembers>> | undefined;
	try {
		result = await inviteChatGroupMembers({
			groupId: group.id,
			targets: [{ identifier: carolPubkey, expectedStablePubkey: carolPubkey }]
		});
	} finally {
		fakeClient.ConsumeKeyPackage = original;
	}
	// refused — never added under the requested name
	expect(result?.failures).toHaveLength(1);
	expect(result?.failures[0].error).toContain('different identity');
	expect(decodeEpoch(getChatGroup(group.id)!.stateBase64)).toBe(0n); // nothing committed
});

describe('sibling-commit rule (spec multi-device §10, named predicate)', () => {
	test('a Commit from our own shared leaf is the sibling; everything else is not', () => {
		expect(
			isSiblingCommitMessage({
				kind: 'commit',
				senderStablePubkey: 'a'.repeat(64),
				localStablePubkey: 'A'.repeat(64)
			})
		).toBe(true);
		// another member's commit
		expect(
			isSiblingCommitMessage({
				kind: 'commit',
				senderStablePubkey: 'b'.repeat(64),
				localStablePubkey: 'a'.repeat(64)
			})
		).toBe(false);
		// an application message is never a sibling commit
		expect(
			isSiblingCommitMessage({
				kind: 'application',
				senderStablePubkey: 'a'.repeat(64),
				localStablePubkey: 'a'.repeat(64)
			})
		).toBe(false);
		// unattributed (no local identity): never skipped
		expect(
			isSiblingCommitMessage({
				kind: 'commit',
				senderStablePubkey: 'a'.repeat(64),
				localStablePubkey: undefined
			})
		).toBe(false);
	});
});

describe('dropped-message recovery (the disappearing-messages class)', () => {
	async function deliverPayload(groupId: string, cursor: number, opaqueMessageBase64: string) {
		await ingestIncomingChatGroupMessages(groupId, [
			{ cursor, createdAt: Math.floor(Date.now() / 1000), opaqueMessageBase64 }
		]);
	}

	async function craftReadableMessage(stateBase64: string, content: string) {
		const state = clientStateDecoder(base64ToBytes(stateBase64), 0)![0];
		const made = await createApplicationMessageBase64({
			state,
			event: createUnsignedCordnMessageEvent({
				pubkey: account.pubkey,
				content,
				kind: 9,
				tags: [],
				createdAt: Math.floor(Date.now() / 1000)
			}),
			authenticatedData: encodeAuthenticatedSender(account.pubkey)
		});
		const { encryptedBase64 } = await encryptGroupPayloadBase64({
			state,
			opaqueMessageBase64: made.opaqueMessageBase64
		});
		return encryptedBase64;
	}

	test('the horizon is the oldest unrecovered decrypt-failure issue without a row', () => {
		expect(
			unrecoveredDropHorizon({
				messages: [{ cursor: 7 }],
				syncIssues: [
					{ cursor: 5, createdAt: 1, detail: 'Sealed payload decrypt failed: invalid tag' },
					{
						cursor: 6,
						createdAt: 1,
						detail: 'Sealed payload decrypt failed: invalid tag',
						recovered: true
					},
					// a row exists at 7 — it is not lost
					{ cursor: 7, createdAt: 1, detail: 'Sealed payload decrypt failed: invalid tag' },
					// a different issue class (sibling-skip converges via documents)
					{ cursor: 3, createdAt: 1, detail: 'Skipped sibling commit (own shared leaf)' }
				]
			})
		).toBe(5);
		expect(unrecoveredDropHorizon({ messages: [], syncIssues: [] })).toBeUndefined();
	});

	test('a message dropped by the old pipeline comes back as a row', async () => {
		const group = await createChatGroup({ name: 'recover', coordinatorKey: 'ef'.repeat(32) });
		const dropped = await craftReadableMessage(getChatGroup(group.id)!.stateBase64, 'came back');
		await ingestIncomingChatGroupMessages(group.id, []); // hydrate the store first
		// the old pipeline: the message failed to open at its time, the fetch
		// cursor advanced past it, and the drop was recorded — no row survives
		const record = getChatGroup(group.id)!;
		record.syncIssues = [
			...record.syncIssues,
			{ cursor: 5, createdAt: 1, detail: 'Sealed payload decrypt failed: invalid tag' }
		];
		record.fetchCursor = 9; // past the drop — the normal path can never see it
		// the coordinator still has it: it resends when asked by cursor
		const originalFetch = fakeClient.FetchManyGroupMessages;
		fakeClient.FetchManyGroupMessages = async (input) => {
			const request = input.groups[0];
			if (request.after !== undefined && request.after < 5) {
				return {
					messages: [{ gid: request.gid, cursor: 5, at: 1, msg_64: dropped }]
				};
			}
			return { messages: [] };
		};
		try {
			// any later delivery runs the recovery pass
			const later = await craftReadableMessage(record.stateBase64, 'later');
			await deliverPayload(group.id, 10, later);
		} finally {
			fakeClient.FetchManyGroupMessages = originalFetch;
		}
		expect(listChatGroupMessages(group.id).some((m) => m.content === 'came back')).toBe(true);
		// and the drop is recorded so the fetch never repeats
		expect(getChatGroup(group.id)!.syncIssues.find((issue) => issue.cursor === 5)?.recovered).toBe(
			true
		);
	});

	test('a failed recovery fetch leaves the drops unrecovered for the next pass', async () => {
		const group = await createChatGroup({ name: 'recover2', coordinatorKey: 'ef'.repeat(32) });
		await ingestIncomingChatGroupMessages(group.id, []); // hydrate the store first
		const record = getChatGroup(group.id)!;
		record.syncIssues = [
			...record.syncIssues,
			{ cursor: 5, createdAt: 1, detail: 'Sealed payload decrypt failed: invalid tag' }
		];
		record.fetchCursor = 9;
		const originalFetch = fakeClient.FetchManyGroupMessages;
		fakeClient.FetchManyGroupMessages = async () => {
			throw new Error('coordinator unreachable');
		};
		try {
			const later = await craftReadableMessage(record.stateBase64, 'later');
			await deliverPayload(group.id, 10, later);
		} finally {
			fakeClient.FetchManyGroupMessages = originalFetch;
		}
		// nothing recovered — the pass must run again later
		expect(
			getChatGroup(group.id)!.syncIssues.find((issue) => issue.cursor === 5)?.recovered
		).toBeUndefined();
	});
});

describe('fresh-group catch-up skip (start-conversation trim)', () => {
	test('creator-born groups start at epoch 0n and skip the pre-op fetch', async () => {
		const group = await createChatGroup({ name: 'fresh-skip', coordinatorKey: 'ef'.repeat(32) });
		expect(group.joinEpoch).toBe(0n);

		// Mismatched expected identity stops the invite right after the
		// catch-up boundary — the fetch either happened by then or it did not.
		fetchCalls.length = 0;
		await inviteChatGroupMembers({
			groupId: group.id,
			targets: [{ identifier: 'kp-dave', expectedStablePubkey: 'de'.repeat(32) }]
		});
		expect(fetchCalls, 'nothing to catch up on a creator-born fresh group').toEqual([]);
	});

	test('a welcome-adopted group without a cursor hint is pristine yet must catch up', async () => {
		const aliceGroup = await createChatGroup({
			name: 'adopted-skip',
			coordinatorKey: 'ef'.repeat(32)
		});
		await inviteChatGroupMembers({
			groupId: aliceGroup.id,
			targets: [{ identifier: carolPubkey, expectedStablePubkey: carolPubkey }]
		});
		const welcome = storeWelcomeCalls.at(-1)!;
		// Post-join traffic exists by the time the joiner acts (the inviter's
		// group is live): the newest message opens at carol's epoch and proves
		// the group is on its line — the same self-heal production relies on.
		await sendChatGroupMessage({ groupId: aliceGroup.id, content: 'hi' });

		// carol adopts the group through the REAL birth path: real welcome
		// bytes, and no cursor hint (an inviter that never recorded one).
		vi.mocked(getChatKeyPackage).mockReturnValueOnce({ id: 'kp-carol' } as never);
		vi.mocked(decodeStoredKeyPackage).mockReturnValueOnce({
			keyPackage: carolKeyPackage.publicPackage,
			privateKeyPackage: carolKeyPackage.privatePackage
		} as never);
		const carolGroup = await acceptWelcomeToGroup({
			welcome: {
				id: 'w1',
				coordinatorKey: aliceGroup.coordinatorKey,
				kpRef: 'kp-carol',
				at: 1,
				fetchedAt: 1,
				welcomeBase64: welcome.welcome_64
			},
			encodeState: (state) => bytesToBase64(encode(clientStateEncoder, state))
		});

		// The real birth path produces exactly the shape a wrong predicate
		// would call "fresh": pristine cursors, no messages — but born at a
		// welcome epoch, where the coordinator can already hold post-join
		// traffic the joiner has never seen.
		expect(carolGroup.joinEpoch).toBeGreaterThanOrEqual(1n);
		expect(carolGroup.fetchCursor).toBe(0);
		expect(carolGroup.lastCursor).toBe(0);
		expect(carolGroup.messages).toEqual([]);

		replaceGroup(aliceGroup.id, carolGroup);
		fetchCalls.length = 0;
		await inviteChatGroupMembers({
			groupId: carolGroup.id,
			targets: [{ identifier: 'kp-dave', expectedStablePubkey: 'de'.repeat(32) }]
		});
		expect(fetchCalls, 'welcome-adopted groups always catch up first').toHaveLength(1);
		expect(fetchCalls[0].gid).toBe(carolGroup.id);
	});
});

describe('account identity proof self-update and forged notification previews', () => {
	test('postOwnLeafAccountProofCommit attaches a verified proof once and then skips', async () => {
		const sk = generateSecretKey();
		const testPub = getPublicKey(sk);
		const prevPubkey = account.pubkey;
		account.pubkey = testPub;
		accountSecrets.set(testPub, sk);
		try {
			const group = await createChatGroup({ name: 'leaf proof', coordinatorKey: 'ef'.repeat(32) });
			// Simulate a pre-proof group leaf (joined/created before this client proved).
			const unprovedOwn = await makeKeyPackage(testPub);
			const unprovedState = await createGroup({
				context: {
					cipherSuite: await getCordnCipherSuite(),
					authService: unsafeTestingAuthenticationService
				},
				groupId: new TextEncoder().encode(group.id),
				keyPackage: unprovedOwn.publicPackage,
				privateKeyPackage: unprovedOwn.privatePackage,
				extensions: [makeCordnGroupMetadataExtension({ name: 'leaf proof' })]
			});
			const stateBase64 = bytesToBase64(encode(clientStateEncoder, unprovedState));
			await replaceGroup(group.id, {
				...getChatGroup(group.id)!,
				stateBase64,
				snapshots: []
			});
			const epochBefore = decodeEpoch(getChatGroup(group.id)!.stateBase64);
			const storedCountBefore = stored.length;

			const ownLeaf = getOwnLeafNode(decodeStoredGroupState(getChatGroup(group.id)!));
			const proof = await requestAccountIdentityProof(
				{
					signEvent: async (t) => finalizeEvent(t, sk)
				},
				testPub,
				ownLeaf.signaturePublicKey
			);

			expect(await postOwnLeafAccountProofCommit(group.id, proof)).toBe('posted');
			const after = getChatGroup(group.id)!;
			expect(decodeEpoch(after.stateBase64)).toBe(epochBefore + 1n);
			const afterState = decodeStoredGroupState(after);
			const afterLeaf = getOwnLeafNode(afterState);
			expect(
				verifyLeafAccountIdentityProof(testPub, afterLeaf.signaturePublicKey, afterLeaf.extensions)
			).toBe(true);
			expect(getConfirmedAccountPubkeys(afterState).has(testPub)).toBe(true);

			// Idempotent: second call skips and posts nothing to the coordinator.
			const countAfterFirst = stored.length;
			expect(stored.length).toBeGreaterThan(storedCountBefore);
			expect(await postOwnLeafAccountProofCommit(group.id, proof)).toBe('skipped');
			expect(stored.length).toBe(countAfterFirst);
		} finally {
			accountSecrets.delete(testPub);
			account.pubkey = prevPubkey;
		}
	});

	test('hidden notification preview drops Carol’s forged message impersonating Alice but still notifies for real Carol', async () => {
		const group = await createChatGroup({
			name: 'preview sender check',
			coordinatorKey: 'ef'.repeat(32)
		});
		await inviteChatGroupMembers({
			groupId: group.id,
			targets: [{ identifier: carolPubkey, expectedStablePubkey: carolPubkey }]
		});
		await deliverEcho(group.id);
		const welcome = storeWelcomeCalls.at(-1)!;
		const carolState = await joinGroupFromWelcome({
			welcomeBase64: welcome.welcome_64,
			keyPackage: carolKeyPackage.publicPackage,
			privateKeyPackage: carolKeyPackage.privatePackage
		});

		// Carol forges an envelope from Alice (account.pubkey), signed by Carol's MLS leaf.
		const forged = await createApplicationMessageBase64({
			state: carolState,
			event: createUnsignedCordnMessageEvent({
				pubkey: account.pubkey,
				content: 'forged from alice via carol leaf',
				kind: 9,
				tags: [],
				createdAt: Math.floor(Date.now() / 1000)
			}),
			authenticatedData: encodeAuthenticatedSender(account.pubkey)
		});
		const forgedSeal = await encryptGroupPayloadBase64({
			state: carolState,
			opaqueMessageBase64: forged.opaqueMessageBase64
		});

		const genuine = await createApplicationMessageBase64({
			state: forged.newState,
			event: createUnsignedCordnMessageEvent({
				pubkey: carolPubkey,
				content: 'real message from carol',
				kind: 9,
				tags: [],
				createdAt: Math.floor(Date.now() / 1000) + 1
			}),
			authenticatedData: encodeAuthenticatedSender(carolPubkey)
		});
		const genuineSeal = await encryptGroupPayloadBase64({
			state: carolState,
			opaqueMessageBase64: genuine.opaqueMessageBase64
		});

		const baseCursor = group.fetchCursor;
		const previews = await generateNotificationPreviews({
			accountPubkey: account.pubkey,
			rows: [
				{
					gid: group.id,
					cursor: baseCursor + 1,
					msg64: forgedSeal.encryptedBase64,
					at: Date.now()
				},
				{
					gid: group.id,
					cursor: baseCursor + 2,
					msg64: genuineSeal.encryptedBase64,
					at: Date.now()
				}
			]
		});

		expect(previews).toHaveLength(1);
		expect(previews[0].count).toBe(1);
		expect(previews[0].body).toContain('real message from carol');
		expect(previews[0].body).not.toContain('forged from alice');
	});
});
