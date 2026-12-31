import { beforeEach, describe, expect, test, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { decode, encode, keyPackageDecoder, keyPackageEncoder } from 'ts-mls';

let secretKey = generateSecretKey();
let accountHex = getPublicKey(secretKey);
let signerFails = false;
const signEventMock = vi.fn(
	async (template: { kind: number; created_at: number; tags: string[][]; content: string }) => {
		if (signerFails) throw new Error('user declined signing');
		return finalizeEvent(template, secretKey);
	}
);
const { withCoordinatorClientRetryMock } = vi.hoisted(() => ({
	withCoordinatorClientRetryMock: vi.fn()
}));

vi.mock('$app/environment', () => ({ browser: false }));
vi.mock('$lib/services/chatRuntime', () => ({
	requireActiveAccount: () => ({
		pubkey: accountHex,
		signer: { signEvent: (t: never) => signEventMock(t) }
	}),
	withCoordinatorClient: vi.fn(),
	withCoordinatorClientRetry: withCoordinatorClientRetryMock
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

import {
	chatKeyPackagesStore,
	createChatKeyPackage,
	KeyPackageProofDeclinedError,
	resetKeyPackageProofBackoffForTests
} from '$lib/services/chatKeyPackages.svelte';
import { isLastResortKeyPackage } from '$lib/services/chatMlsUtils';
import { verifyLeafAccountIdentityProof } from '$lib/services/chatAccountIdentityProof';

describe('createChatKeyPackage account identity proof', () => {
	beforeEach(() => {
		signerFails = false;
		secretKey = generateSecretKey();
		accountHex = getPublicKey(secretKey);
		signEventMock.mockClear();
		withCoordinatorClientRetryMock.mockClear();
		chatKeyPackagesStore.keyPackages = [];
		resetKeyPackageProofBackoffForTests();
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

	test('refuses to mint when the signer declines — persists and publishes nothing', async () => {
		signerFails = true;
		await expect(createChatKeyPackage({ isLastResort: true, asked: true })).rejects.toBeInstanceOf(
			KeyPackageProofDeclinedError
		);
		expect(chatKeyPackagesStore.keyPackages).toHaveLength(0);
		expect(withCoordinatorClientRetryMock).not.toHaveBeenCalled();
	});

	test('backs off automatic mint prompts after a decline; explicit asks and account switches retry', async () => {
		signerFails = true;
		await expect(createChatKeyPackage({ isLastResort: true })).rejects.toBeInstanceOf(
			KeyPackageProofDeclinedError
		);
		expect(signEventMock).toHaveBeenCalledTimes(1);

		// Automatic callers do not re-prompt for the rest of the session.
		await expect(createChatKeyPackage({ isLastResort: true })).rejects.toBeInstanceOf(
			KeyPackageProofDeclinedError
		);
		expect(signEventMock).toHaveBeenCalledTimes(1);
		expect(chatKeyPackagesStore.keyPackages).toHaveLength(0);

		// Switching accounts clears the session backoff (and uses the new account keypair).
		secretKey = generateSecretKey();
		accountHex = getPublicKey(secretKey);
		signerFails = false;
		const minted = await createChatKeyPackage({ isLastResort: true });
		expect(signEventMock).toHaveBeenCalledTimes(2);
		expect(
			verifyLeafAccountIdentityProof(
				accountHex,
				minted.keyPackage.leafNode.signaturePublicKey,
				minted.keyPackage.leafNode.extensions
			)
		).toBe(true);

		// A fresh decline still allows an explicit `asked: true` retry on the same account.
		signerFails = true;
		await expect(createChatKeyPackage({ isLastResort: true })).rejects.toBeInstanceOf(
			KeyPackageProofDeclinedError
		);
		expect(signEventMock).toHaveBeenCalledTimes(3);
		signerFails = false;
		const retried = await createChatKeyPackage({ isLastResort: true, asked: true });
		expect(signEventMock).toHaveBeenCalledTimes(4);
		expect(
			verifyLeafAccountIdentityProof(
				accountHex,
				retried.keyPackage.leafNode.signaturePublicKey,
				retried.keyPackage.leafNode.extensions
			)
		).toBe(true);
	});
});
