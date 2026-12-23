import { describe, expect, test, vi } from 'vitest';

const { owner, other, account } = vi.hoisted(() => {
	const owner = 'aa'.repeat(32);
	const other = 'bb'.repeat(32);
	return {
		owner,
		other,
		account: {
			id: 'acct-1',
			pubkey: owner,
			type: 'local',
			nip44: undefined as unknown
		}
	};
});

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/services/accountManager.svelte', () => ({
	manager: {
		getActive: () => account,
		toJSON: () => [],
		accounts: [account],
		getAccount: () => undefined,
		getAccountForPubkey: () => undefined,
		fromJSON: () => {},
		setActive: () => {}
	}
}));
vi.mock('$lib/services/chatGroups.svelte', () => ({
	ensureGroupsLoaded: async () => {},
	listChatGroups: () => [],
	reloadChatGroupsForOwner: async () => {},
	importChatGroups: async () => {}
}));
vi.mock('$lib/services/chatKeyPackages.svelte', () => ({
	getLastResortKeyPackageEntry: () => ({
		keyPackage: 'kp',
		privateKeyPackage: 'priv',
		coordinators: ['cc'.repeat(32)]
	})
}));
vi.mock('$lib/services/multiDevice.svelte', () => ({
	getMultiDeviceConfig: () => ({
		ownerPubkey: owner,
		relays: ['wss://relay.example'],
		blossomServers: ['https://blossom.example']
	}),
	buildConnectionString: () => 'connection-string'
}));
vi.mock('$lib/services/chatCoordinators.svelte', () => ({
	chatCoordinatorsStore: { coordinators: [] },
	importChatCoordinators: () => {}
}));
vi.mock('$lib/services/chatRuntime', () => ({
	requireActiveAccount: () => account
}));
vi.mock('$lib/storage/chatStorage', () => ({
	getChatStorage: async () => ({ getGroup: async () => ({ messages: [] }) })
}));

import {
	exportClientData,
	importClientData,
	readBackupLock
} from '$lib/services/chatBackup.svelte';

function fakeFile(text: string): File {
	return { text: async () => text } as unknown as File;
}

const signerEnvelope = {
	magic: 'cordn-web-backup',
	encrypted: true,
	kdf: {
		algorithm: 'nip44',
		pubkey: owner,
		wrappedKey: 'wrapped'
	},
	cipher: { algorithm: 'AES-GCM', iv: 'iv' },
	ciphertext: 'ct'
};

describe('chat backup Staircase interop extension', () => {
	test('writes staircase.multiDevice and lastResortKeyPackage on plain export', async () => {
		const text = await exportClientData({ includeMessages: false });
		const doc = JSON.parse(text);
		expect(doc.staircase).toEqual({
			formatVersion: 1,
			multiDevice: {
				connection: 'connection-string',
				blossomServers: ['https://blossom.example']
			},
			lastResortKeyPackage: {
				keyPackage: 'kp',
				privateKeyPackage: 'priv',
				coordinators: ['cc'.repeat(32)]
			}
		});
		expect(doc.manifest.encrypted).toBe(false);
	});

	test('reads a signer lock header without unlocking', async () => {
		expect(await readBackupLock(fakeFile(JSON.stringify(signerEnvelope)))).toEqual({
			kind: 'nip44',
			pubkey: owner
		});
		expect(await readBackupLock(fakeFile('not json'))).toEqual({ kind: 'none' });
	});

	test('refuses a signer-locked import for another active account by name', async () => {
		account.pubkey = other;
		try {
			await expect(importClientData(fakeFile(JSON.stringify(signerEnvelope)))).rejects.toThrow(
				`This backup is locked to ${owner} — sign in as that account to open it`
			);
		} finally {
			account.pubkey = owner;
		}
	});

	test('refuses unsupported encryption parameters before unlocking', async () => {
		const bad = {
			...signerEnvelope,
			kdf: { algorithm: 'weird', pubkey: owner, wrappedKey: 'wrapped' }
		};
		await expect(importClientData(fakeFile(JSON.stringify(bad)))).rejects.toThrow(
			'Unsupported encryption parameters in backup'
		);
	});
});
