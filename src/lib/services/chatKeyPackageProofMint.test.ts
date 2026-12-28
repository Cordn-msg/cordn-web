import { beforeEach, describe, expect, test, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { decode, encode, keyPackageDecoder, keyPackageEncoder } from 'ts-mls';

const secretKey = generateSecretKey();
const accountHex = getPublicKey(secretKey);
let signerFails = false;
const signEventMock = vi.fn(
	async (template: { kind: number; created_at: number; tags: string[][]; content: string }) => {
		if (signerFails) throw new Error('user declined signing');
		return finalizeEvent(template, secretKey);
	}
);

vi.mock('$app/environment', () => ({ browser: false }));
vi.mock('$lib/services/chatRuntime', () => ({
	requireActiveAccount: () => ({
		pubkey: accountHex,
		signer: { signEvent: (t: never) => signEventMock(t) }
	}),
	withCoordinatorClient: vi.fn(),
	withCoordinatorClientRetry: vi.fn()
}));
vi.mock('$lib/services/accountManager.svelte', () => ({
	manager: {
		getActive: () => ({ pubkey: accountHex }),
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

import { createChatKeyPackage } from '$lib/services/chatKeyPackages.svelte';
import { isLastResortKeyPackage } from '$lib/services/chatMlsUtils';
import {
	accountProofOfLeaf,
	verifyLeafAccountIdentityProof
} from '$lib/services/chatAccountIdentityProof';

describe('createChatKeyPackage account identity proof', () => {
	beforeEach(() => {
		signerFails = false;
		signEventMock.mockClear();
	});

	test('mints a last-resort key package carrying a valid leaf proof and outer 0x0004 marker', async () => {
		const { keyPackage } = await createChatKeyPackage({ isLastResort: true });
		expect(signEventMock).toHaveBeenCalledTimes(1);
		expect(signEventMock.mock.calls[0][0].kind).toBe(450);
		expect(
			verifyLeafAccountIdentityProof(
				accountHex,
				keyPackage.leafNode.signaturePublicKey,
				keyPackage.leafNode.extensions
			)
		).toBe(true);
		expect(isLastResortKeyPackage(keyPackage)).toBe(true);

		// Serialized key-package bytes carry the proof for invitees.
		const wire = decode(keyPackageDecoder, encode(keyPackageEncoder, keyPackage));
		expect(wire).toBeDefined();
		expect(
			verifyLeafAccountIdentityProof(
				accountHex,
				wire!.leafNode.signaturePublicKey,
				wire!.leafNode.extensions
			)
		).toBe(true);
	});

	test('falls back to an unproved key package when the signer declines or fails', async () => {
		signerFails = true;
		const { keyPackage } = await createChatKeyPackage({ isLastResort: true });
		expect(isLastResortKeyPackage(keyPackage)).toBe(true);
		expect(accountProofOfLeaf(keyPackage.leafNode.extensions)).toBeNull();
	});
});
