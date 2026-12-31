import { beforeEach, describe, expect, test, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { generateKeyPackage, generateKeyPackageWithKey } from 'ts-mls';

const aliceSecret = generateSecretKey();
const alicePubkey = getPublicKey(aliceSecret);

vi.mock('$app/environment', () => ({ browser: false }));
vi.mock('$lib/services/chatRuntime', () => ({
	requireActiveAccount: () => ({
		pubkey: alicePubkey,
		signer: { signEvent: async (t: never) => finalizeEvent(t as never, aliceSecret) }
	}),
	withCoordinatorClient: vi.fn(),
	withCoordinatorClientRetry: vi.fn()
}));
vi.mock('$lib/services/accountManager.svelte', () => ({
	manager: {
		getActive: () => ({ pubkey: alicePubkey }),
		active$: { subscribe: () => () => {} },
		accounts$: { subscribe: () => () => {} }
	}
}));
vi.mock('$lib/storage/chatStorage', () => ({
	getChatStorage: vi.fn(async () => ({
		replaceKeyPackages: vi.fn(async () => undefined),
		listKeyPackages: async () => []
	}))
}));
vi.mock('$lib/services/multiDevice.svelte', () => ({
	isMultiDeviceActive: vi.fn(() => false),
	hasUnpublishedLastResortChange: vi.fn(() => false),
	onMetaStateChange: vi.fn()
}));
vi.mock('$lib/services/chatCoordinators.svelte', () => ({
	getCoordinatorLabel: vi.fn((key: string) => key),
	isAutoCoverageRetired: vi.fn(() => false),
	listKnownCoordinatorKeys: vi.fn(() => []),
	markCoordinatorUsed: vi.fn(),
	retireAutoCoverage: vi.fn()
}));
vi.mock('$lib/query-client', () => ({
	queryClient: { invalidateQueries: vi.fn(), fetchQuery: vi.fn() }
}));
vi.mock('$lib/queries/chatKeyPackageQueries', () => ({
	fetchCoordinatorAvailableKeyPackages: vi.fn(async () => [])
}));

import { createInitialGroupState } from '$lib/services/chatGroupLifecycle.svelte';
import { createChatKeyPackage } from '$lib/services/chatKeyPackages.svelte';
import {
	createCredential,
	createCordnMetadataCapabilities,
	getCordnCipherSuite
} from '$lib/services/chatMlsUtils';
import {
	buildProofLeafExtensions,
	requestAccountIdentityProof,
	verifyLeafAccountIdentityProof
} from '$lib/services/chatAccountIdentityProof';

describe('createInitialGroupState mandatory creator proof', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	test('creates a group when the creator key package carries a valid proof for the owner', async () => {
		const created = await createChatKeyPackage({ asked: true });
		const state = await createInitialGroupState({
			metadata: { name: 'Proved group' },
			memberArtifacts: {
				keyPackage: created.keyPackage,
				privateKeyPackage: created.privateKeyPackage
			},
			ownerPubkey: alicePubkey
		});
		expect(state.groupContext.epoch).toBe(0n);
		const ownLeaf = state.ratchetTree[0];
		expect(ownLeaf?.nodeType).toBe(1);
		if (ownLeaf?.nodeType !== 1) throw new Error('missing own leaf');
		expect(
			verifyLeafAccountIdentityProof(
				alicePubkey,
				ownLeaf.leaf.signaturePublicKey,
				ownLeaf.leaf.extensions
			)
		).toBe(true);
	});

	test('refuses an unproved creator key package and one naming another account', async () => {
		const cipherSuite = await getCordnCipherSuite();
		const now = Math.floor(Date.now() / 1000);
		const unproved = await generateKeyPackage({
			credential: createCredential(alicePubkey),
			cipherSuite,
			capabilities: createCordnMetadataCapabilities(),
			lifetime: { notBefore: BigInt(now - 3600), notAfter: BigInt(now + 86400) }
		});
		await expect(
			createInitialGroupState({
				metadata: { name: 'Unproved' },
				memberArtifacts: {
					keyPackage: unproved.publicPackage,
					privateKeyPackage: unproved.privatePackage
				},
				ownerPubkey: alicePubkey
			})
		).rejects.toThrow(/confirmed account proof/);

		// A valid proof for someone else does not authorize creating under Alice's identity.
		const otherSecret = generateSecretKey();
		const otherPub = getPublicKey(otherSecret);
		const keyPair = await cipherSuite.signature.keygen();
		const proof = await requestAccountIdentityProof(
			{ signEvent: async (t) => finalizeEvent(t, otherSecret) },
			otherPub,
			keyPair.publicKey
		);
		const otherProved = await generateKeyPackageWithKey({
			credential: createCredential(otherPub),
			cipherSuite,
			capabilities: createCordnMetadataCapabilities(),
			lifetime: { notBefore: BigInt(now - 3600), notAfter: BigInt(now + 86400) },
			leafNodeExtensions: buildProofLeafExtensions(proof, []),
			signatureKeyPair: keyPair
		});
		await expect(
			createInitialGroupState({
				metadata: { name: 'Mismatched owner' },
				memberArtifacts: {
					keyPackage: otherProved.publicPackage,
					privateKeyPackage: otherProved.privatePackage
				},
				ownerPubkey: alicePubkey
			})
		).rejects.toThrow(/confirmed account proof/);
	});
});
