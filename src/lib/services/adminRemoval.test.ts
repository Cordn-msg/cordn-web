/**
 * End-to-end admin-removal role tests on the real MLS + ingestion + persistence
 * stack (transport, account and key-package edges stubbed, mirroring
 * ownCommitRegression.test.ts).
 *
 * Guards Staircase b9fd48e behavior:
 * - removing an admin strips `adminPubkeys` in the SAME atomic Commit (one epoch),
 * - a bystander converges on the same members and adminPubkeys,
 * - re-inviting the removed admin does NOT silently restore admin rights,
 * - a repair Replace of an existing admin PRESERVES their admin role.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import {
	base64ToBytes,
	bytesToBase64,
	clientStateDecoder,
	encode,
	generateKeyPackage,
	generateKeyPackageWithKey,
	keyPackageEncoder,
	privateKeyPackageEncoder,
	type ClientState,
	type KeyPackage,
	type PrivateKeyPackage
} from 'ts-mls';
import {
	createCordnMetadataCapabilities,
	createCredential,
	encodeWelcomeBase64,
	findMemberLeafIndexByStablePubkey,
	getCordnCipherSuite,
	getCordnGroupMetadataExtension,
	joinGroupFromWelcome
} from '$lib/services/chatMlsUtils';
import {
	buildProofLeafExtensions,
	requestAccountIdentityProof
} from '$lib/services/chatAccountIdentityProof';
import { ingestChatGroupMessages } from '$lib/services/chatGroupMessages.svelte';

const accountSecret = generateSecretKey();
const account = { id: 'acc-admin-strip', pubkey: getPublicKey(accountSecret) };
const ADMIN_B = 'bd'.repeat(32);
const MEMBER_C = 'ce'.repeat(32);

const localKeyPackages = new Map<
	string,
	{ publicPackage: KeyPackage; privatePackage: PrivateKeyPackage; ref: string }
>();
let capturedWelcomes: string[] = [];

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
	const signatureKeyPair = await cipherSuite.signature.keygen();
	const proof = await requestAccountIdentityProof(
		{ signEvent: async (template) => finalizeEvent(template, accountSecret) },
		pubkey,
		signatureKeyPair.publicKey
	);
	return generateKeyPackageWithKey({
		...params,
		leafNodeExtensions: buildProofLeafExtensions(proof, []),
		signatureKeyPair
	});
}

// ---- fake coordinator ------------------------------------------------------
let postCursor = 0;
let stored: Array<{ cursor: number; gid: string; msg_64: string; at: number }> = [];

const fakeClient = {
	async PostGroupMessage(input: { gid: string; msg_64: string }) {
		const cursor = ++postCursor;
		stored.push({
			cursor,
			gid: input.gid,
			msg_64: input.msg_64,
			at: Math.floor(Date.now() / 1000)
		});
		return { cursor, at: Math.floor(Date.now() / 1000), gid: input.gid };
	},
	async FetchManyGroupMessages(input: { groups: Array<{ gid: string; after?: number }> }) {
		const out: typeof stored = [];
		for (const req of input.groups) {
			for (const m of stored) {
				if (m.gid !== req.gid) continue;
				if (req.after !== undefined && m.cursor <= req.after) continue;
				out.push(m);
			}
		}
		return { messages: out };
	},
	async ConsumeKeyPackage(input: { id: string }) {
		const entry = localKeyPackages.get(input.id);
		if (!entry) return { keyPackage: undefined };
		return {
			keyPackage: {
				pk: input.id,
				kp_ref: entry.ref,
				event: { id: `ev-${entry.ref}`, sig: 'sig' } as never
			}
		};
	},
	async StoreWelcome() {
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

vi.mock('$lib/services/chatMlsUtils', async (importOriginal) => {
	const actual = await importOriginal<typeof import('$lib/services/chatMlsUtils')>();
	return {
		...actual,
		addMembersToGroup: vi.fn(async (params: Parameters<typeof actual.addMembersToGroup>[0]) => {
			const result = await actual.addMembersToGroup(params);
			capturedWelcomes.push(encodeWelcomeBase64(result.welcome));
			return result;
		}),
		parseConsumedPublishedKeyPackage: vi.fn(async ({ stablePubkey }: { stablePubkey: string }) => {
			const entry = localKeyPackages.get(stablePubkey);
			if (!entry) throw new Error(`no local key package for ${stablePubkey}`);
			return entry.publicPackage;
		})
	};
});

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

vi.mock('$lib/services/chatKeyPackages.svelte', () => ({
	createChatKeyPackage: vi.fn(async () => {
		const generated = await makeKeyPackage(account.pubkey, true);
		return {
			keyPackage: generated.publicPackage,
			privateKeyPackage: generated.privatePackage,
			record: {
				id: 'kp-self',
				ownerPubkey: account.pubkey,
				label: 'kp',
				isLastResort: false,
				keyPackageRef: 'kp-self',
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

import {
	createChatGroup,
	getChatGroup,
	inviteChatGroupMembers,
	listChatGroupMembers,
	listChatGroupMessages,
	removeChatGroupMember,
	updateChatGroupMetadata
} from './chatGroups.svelte';

function decodeEpoch(stateBase64: string): bigint {
	const decoded = clientStateDecoder(base64ToBytes(stateBase64), 0);
	if (!decoded) throw new Error('undecodable state');
	return decoded[0].groupContext.epoch;
}

function systemKinds(groupId: string): string[] {
	const kinds: string[] = [];
	for (const message of listChatGroupMessages(groupId)) {
		if (!message.id.startsWith('system:')) continue;
		try {
			const parsed = JSON.parse(message.content) as { systemKind?: string };
			if (parsed.systemKind) kinds.push(parsed.systemKind);
		} catch {
			// ignore non-JSON rows
		}
	}
	return kinds;
}

beforeEach(async () => {
	postCursor = 0;
	stored = [];
	capturedWelcomes = [];
	localKeyPackages.clear();
	const b = await makeKeyPackage(ADMIN_B);
	const c = await makeKeyPackage(MEMBER_C);
	localKeyPackages.set(ADMIN_B, { ...b, ref: 'kp-admin-b' });
	localKeyPackages.set(MEMBER_C, { ...c, ref: 'kp-member-c' });
});

describe('removeChatGroupMember (real MLS)', () => {
	test('strips admin role atomically, converges a bystander, drops role on re-invite, keeps it on repair', async () => {
		const created = await createChatGroup({
			name: 'Admin stripping',
			coordinatorKey: 'ef'.repeat(32),
			adminPubkeys: [account.pubkey, ADMIN_B]
		});
		const groupId = created.id;

		const invite = await inviteChatGroupMembers({
			groupId,
			targets: [
				{ identifier: ADMIN_B, expectedStablePubkey: ADMIN_B },
				{ identifier: MEMBER_C, expectedStablePubkey: MEMBER_C }
			]
		});
		expect(invite.failures).toEqual([]);

		const beforeRemoveEpoch = decodeEpoch(getChatGroup(groupId)!.stateBase64);
		const membersBefore = listChatGroupMembers(groupId);
		expect(membersBefore.find((m) => m.stablePubkey === ADMIN_B)?.isAdmin).toBe(true);
		expect(membersBefore.find((m) => m.stablePubkey === MEMBER_C)?.isAdmin).toBe(false);

		// Bystander C joins at the invite epoch from the real MLS Welcome A produced.
		expect(capturedWelcomes.length).toBeGreaterThan(0);
		const cKp = localKeyPackages.get(MEMBER_C)!;
		const cState = await joinGroupFromWelcome({
			welcomeBase64: capturedWelcomes[0],
			keyPackage: cKp.publicPackage,
			privateKeyPackage: cKp.privatePackage
		});
		expect(cState.groupContext.epoch).toBe(beforeRemoveEpoch);
		const cTarget = {
			state: cState as ClientState,
			metadata: getCordnGroupMetadataExtension(cState) ?? { name: 'Admin stripping' },
			lastCursor: stored.at(-1)?.cursor ?? 0,
			fetchCursor: stored.at(-1)?.cursor ?? 0,
			messages: [],
			syncIssues: []
		};
		const streamBeforeRemove = stored.length;

		// A removes admin B.
		await removeChatGroupMember({ groupId, targetStablePubkey: ADMIN_B });

		// One atomic epoch bump; adminPubkeys stripped; member gone.
		expect(decodeEpoch(getChatGroup(groupId)!.stateBase64)).toBe(beforeRemoveEpoch + 1n);
		expect(getChatGroup(groupId)!.metadata?.adminPubkeys).toEqual([account.pubkey]);
		const membersAfter = listChatGroupMembers(groupId);
		expect(membersAfter.some((m) => m.stablePubkey === ADMIN_B)).toBe(false);
		expect(membersAfter.find((m) => m.stablePubkey === account.pubkey)?.isAdmin).toBe(true);
		expect(membersAfter.find((m) => m.stablePubkey === MEMBER_C)?.isAdmin).toBe(false);

		const kinds = systemKinds(groupId);
		expect(kinds).toContain('member-removed');
		expect(kinds).not.toContain('member-readded');

		// Bystander C ingests the sealed removal Commit through the real ingest ladder.
		const cIngest = await ingestChatGroupMessages({
			group: cTarget,
			localStablePubkey: MEMBER_C,
			messages: stored.slice(streamBeforeRemove).map((row) => ({
				cursor: row.cursor,
				createdAt: row.at,
				opaqueMessageBase64: row.msg_64
			}))
		});
		expect(cIngest.issues).toEqual([]);
		expect(cTarget.state.groupContext.epoch).toBe(beforeRemoveEpoch + 1n);
		expect(getCordnGroupMetadataExtension(cTarget.state)?.adminPubkeys).toEqual([account.pubkey]);
		expect(findMemberLeafIndexByStablePubkey(cTarget.state, ADMIN_B)).toBe(-1);
		expect(findMemberLeafIndexByStablePubkey(cTarget.state, MEMBER_C)).toBeGreaterThanOrEqual(0);

		// Re-inviting B must NOT silently restore admin rights.
		const reinvite = await inviteChatGroupMembers({
			groupId,
			targets: [{ identifier: ADMIN_B, expectedStablePubkey: ADMIN_B }]
		});
		expect(reinvite.failures).toEqual([]);
		expect(getChatGroup(groupId)!.metadata?.adminPubkeys).toEqual([account.pubkey]);
		expect(listChatGroupMembers(groupId).find((m) => m.stablePubkey === ADMIN_B)?.isAdmin).toBe(
			false
		);

		// A repair (Remove+Add Replace of an existing member) on an admin PRESERVES the role.
		await updateChatGroupMetadata({
			groupId,
			name: 'Admin stripping',
			adminPubkeys: [account.pubkey, MEMBER_C]
		});
		expect(listChatGroupMembers(groupId).find((m) => m.stablePubkey === MEMBER_C)?.isAdmin).toBe(
			true
		);

		const repair = await inviteChatGroupMembers({
			groupId,
			targets: [{ identifier: MEMBER_C, expectedStablePubkey: MEMBER_C }],
			replaceExisting: true,
			skipGreeting: true
		});
		expect(repair.failures).toEqual([]);
		expect(getChatGroup(groupId)!.metadata?.adminPubkeys).toEqual(
			expect.arrayContaining([account.pubkey, MEMBER_C])
		);
		expect(listChatGroupMembers(groupId).find((m) => m.stablePubkey === MEMBER_C)?.isAdmin).toBe(
			true
		);
	}, 30_000);
});
