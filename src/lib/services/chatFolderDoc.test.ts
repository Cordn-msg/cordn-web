import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: true }));

const store = new Map<string, string>();
let failingKey = '';
const localStorageStub = {
	getItem: (key: string) => store.get(key) ?? null,
	setItem: (key: string, value: string) => {
		if (key === failingKey) throw new Error('quota');
		store.set(key, value);
	},
	removeItem: (key: string) => void store.delete(key)
};

vi.stubGlobal('localStorage', localStorageStub);
const folders = await import('./chatGroupFolders.svelte');
const mutes = await import('./chatGroupMutes.svelte');
const autoApprove = await import('./chatAutoApprove.svelte');
const greet = await import('./chatGreet.svelte');
const docStore = await import('./chatFolderDoc.svelte');
const folderDoc = await import('./folderDoc');
vi.unstubAllGlobals();

const owner = 'aa'.repeat(32);
const docKey = `cordn-chat-folder-doc:${owner}`;

describe('chatFolderDoc migration and projections', () => {
	beforeEach(() => {
		vi.stubGlobal('localStorage', localStorageStub);
		vi.useRealTimers();
		failingKey = '';
		store.clear();
		docStore.deleteFolderDocForOwner(owner);
		folders.loadChatGroupFoldersForOwner(owner);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	test('migrates all four legacy stores once, preserving multi-folder membership', () => {
		const future = Date.now() + 60 * 60 * 1000;
		store.set(
			`cordn-chat-group-folders:${owner}`,
			JSON.stringify([
				{ id: 'f1', name: '  Work  ', groupIds: ['g1', 'g2'] },
				{ id: 'f2', name: 'Family', groupIds: ['g2'] }
			])
		);
		store.set(`cordn-chat-group-mutes:${owner}`, JSON.stringify({ g1: -1, g3: future }));
		store.set(`cordn-chat-auto-approve:${owner}`, JSON.stringify(['g2']));
		store.set(
			`cordn-chat-auto-approve-limits:${owner}`,
			JSON.stringify({
				caps: { g2: 25, g1: 10 },
				admitted: { g2: [Date.now()] },
				capSaid: { g2: 123 }
			})
		);
		store.set(
			`cordn-chat-greet:${owner}`,
			JSON.stringify({ g2: { on: true, text: '  Howdy  ' }, g3: { on: false } })
		);

		folders.loadChatGroupFoldersForOwner(owner);

		const list = folders.listChatGroupFolders();
		expect(list.map((folder) => folder.name)).toEqual(['Work', 'Family']);
		expect(list.find((folder) => folder.id === 'f1')?.groupIds).toEqual(['g1', 'g2']);
		expect(list.find((folder) => folder.id === 'f2')?.groupIds).toEqual(['g2']);
		const storedDoc = folderDoc.decodeFolderDoc(store.get(docKey)!);
		expect(folderDoc.folderIdsOf(storedDoc, 'g2')).toEqual(['f1', 'f2']);
		expect(store.get(docKey)).toContain('"x_folders"');
		expect(mutes.getChatGroupMuteCutoff('g1')).toBe(mutes.CHAT_GROUP_MUTE_ALWAYS);
		expect(mutes.getChatGroupMuteCutoff('g3')).toBeGreaterThan(Date.now());
		expect(autoApprove.isAutoApproveEnabled('g2')).toBe(true);
		expect(autoApprove.getAutoApproveCap('g2')).toBe(25);
		expect(autoApprove.getAutoApproveCap('g1')).toBe(10);
		expect(greet.isGreetEnabled('g2')).toBe(true);
		expect(greet.getGreetCustomText('g2')).toBe('Howdy');
		expect(greet.isGreetEnabled('g3')).toBe(false);

		expect(store.has(`cordn-chat-group-folders:${owner}`)).toBe(false);
		expect(store.has(`cordn-chat-group-mutes:${owner}`)).toBe(false);
		expect(store.has(`cordn-chat-auto-approve:${owner}`)).toBe(false);
		expect(store.has(`cordn-chat-greet:${owner}`)).toBe(false);
		// admission counters stay device-local and survive migration
		const limits = JSON.parse(store.get(`cordn-chat-auto-approve-limits:${owner}`)!);
		expect(limits.admitted.g2).toHaveLength(1);
		expect(limits.capSaid.g2).toBe(123);
		expect(limits.caps).toBeUndefined();

		// A later edit reloads the new doc, not the removed legacy keys.
		folders.deleteChatGroupFolder('f1');
		folders.loadChatGroupFoldersForOwner(owner);
		expect(folders.listChatGroupFolders().map((folder) => folder.name)).toEqual(['Family']);
	});

	test('all four stores project the same per-owner document and reload from it', () => {
		folders.loadChatGroupFoldersForOwner(owner);
		const { folder } = folders.createChatGroupFolder('Work', ['g1']);
		autoApprove.setAutoApproveEnabled('g1', true);
		autoApprove.setAutoApproveCap('g1', 5);
		greet.setGreetEnabled('g1', true);
		greet.setGreetText('g1', 'Hello');
		mutes.muteChatGroup('g1', 60 * 60 * 1000);

		expect(store.has(docKey)).toBe(true);
		expect(store.has(`cordn-chat-group-folders:${owner}`)).toBe(false);

		folders.loadChatGroupFoldersForOwner(owner);
		expect(folders.listChatGroupFolders().find((entry) => entry.id === folder!.id)?.name).toBe(
			'Work'
		);
		expect(autoApprove.isAutoApproveEnabled('g1')).toBe(true);
		expect(autoApprove.getAutoApproveCap('g1')).toBe(5);
		expect(greet.isGreetEnabled('g1')).toBe(true);
		expect(greet.getGreetCustomText('g1')).toBe('Hello');
		expect(mutes.isChatGroupMuted('g1')).toBe(true);
	});

	test('folder mute covers filed chats; a chat unmute cannot lift it', () => {
		const { folder } = folders.createChatGroupFolder('Work', ['g1']);
		mutes.muteChatGroupFolder(folder!.id, 60 * 60 * 1000);
		expect(mutes.isChatGroupFolderMuted(folder!.id)).toBe(true);
		expect(mutes.isChatGroupMuted('g1')).toBe(true);
		expect(mutes.getChatGroupMuteFolderName('g1')).toBe('Work');
		expect(mutes.getChatGroupMuteLabel('g1')).toBe('Muted by Work');

		mutes.unmuteChatGroup('g1');
		expect(mutes.isChatGroupMuted('g1')).toBe(true);
		expect(mutes.getChatGroupMuteFolderName('g1')).toBe('Work');

		mutes.unmuteChatGroupFolder(folder!.id);
		expect(mutes.isChatGroupMuted('g1')).toBe(false);
		expect(mutes.getChatGroupMuteFolderName('g1')).toBeNull();

		// Deleting a muted folder leaves its chats unmuted.
		mutes.muteChatGroupFolder(folder!.id, mutes.CHAT_GROUP_MUTE_ALWAYS);
		folders.deleteChatGroupFolder(folder!.id);
		expect(mutes.isChatGroupMuted('g1')).toBe(false);
	});

	test('a folder mute on any containing folder wins, and folder deletion refreshes the result', () => {
		const { folder: first } = folders.createChatGroupFolder('Work', ['g1']);
		const { folder: second } = folders.createChatGroupFolder('Quiet', []);
		folders.toggleChatGroupFolderMembership(second!.id, 'g1');
		mutes.muteChatGroupFolder(second!.id, 60 * 60 * 1000);
		expect(mutes.isChatGroupMuted('g1')).toBe(true);
		expect(mutes.getChatGroupMuteFolderName('g1')).toBe('Quiet');
		expect(mutes.getChatGroupMuteLabel('g1')).toBe('Muted by Quiet');

		folders.deleteChatGroupFolder(second!.id);
		expect(mutes.isChatGroupMuted('g1')).toBe(false);
		expect(folderDoc.folderIdsOf(docStore.getFolderDoc(), 'g1')).toEqual([first!.id]);
	});

	test('migration keeps legacy keys when writing the new document fails', () => {
		store.set(
			`cordn-chat-group-folders:${owner}`,
			JSON.stringify([{ id: 'f1', name: 'Work', groupIds: ['g1'] }])
		);
		failingKey = docKey;
		folders.loadChatGroupFoldersForOwner(owner);
		expect(store.has(`cordn-chat-group-folders:${owner}`)).toBe(true);
		expect(store.has(docKey)).toBe(false);
		expect(folders.listChatGroupFolders().map((entry) => entry.name)).toEqual(['Work']);
	});

	test('migration caps legacy folders at the shared maximum', () => {
		store.set(
			`cordn-chat-group-folders:${owner}`,
			JSON.stringify(
				Array.from({ length: folderDoc.FOLDER_MAX + 5 }, (_, index) => ({
					id: `f${index}`,
					name: `Folder ${index}`,
					groupIds: []
				}))
			)
		);
		folders.loadChatGroupFoldersForOwner(owner);
		expect(folders.listChatGroupFolders()).toHaveLength(folderDoc.FOLDER_MAX);
	});

	test('folder document survives a remote-style merge through the central store', () => {
		const { folder } = folders.createChatGroupFolder('Work', ['g1']);
		const remote = folderDoc.mergeFolderDocs(
			folderDoc.emptyFolderDoc(),
			folderDoc.muteChat(
				folderDoc.createFolder(
					folderDoc.emptyFolderDoc(),
					'Remote',
					1_700_000_000,
					'bbbb',
					'remote'
				)!.doc,
				'g2',
				folderDoc.FOLDER_MUTE_FOREVER,
				1_700_000_000,
				'bbbb'
			)
		);
		expect(docStore.mergeFolderDocFromRemote(remote, 1_700_000_000)).toBe(true);
		expect(
			folders
				.listChatGroupFolders()
				.map((entry) => entry.name)
				.sort()
		).toEqual(['Remote', 'Work']);
		expect(mutes.getChatGroupMuteCutoff('g2')).toBe(mutes.CHAT_GROUP_MUTE_ALWAYS);
		expect(folderDoc.folderOf(docStore.getFolderDoc(), 'g1')).toBe(folder!.id);
	});

	test('migrates legacy pins when only the legacy pin key exists', () => {
		const pinKey = `cordn-chat-group-pins:${owner}`;
		store.set(pinKey, JSON.stringify(['g1', 'g2']));
		folders.loadChatGroupFoldersForOwner(owner);

		expect(folderDoc.pinnedOf(docStore.getFolderDoc(), 'g1')).toBe(true);
		expect(folderDoc.pinnedOf(docStore.getFolderDoc(), 'g2')).toBe(true);
		expect(store.has(pinKey)).toBe(false);
		expect(store.get(docKey)).toContain('"x_pinned"');
	});

	test('migrates legacy pins into an existing folder document once without overwriting stamped pins', () => {
		folders.loadChatGroupFoldersForOwner(owner);
		const nowSec = Math.floor(Date.now() / 1000);
		docStore.editFolderDoc((d) => folderDoc.setPinned(d, 'g2', false, nowSec, 'bbbb'));
		const pinKey = `cordn-chat-group-pins:${owner}`;
		store.set(pinKey, JSON.stringify(['g1', 'g2', 42, '']));

		folders.loadChatGroupFoldersForOwner(owner);
		expect(folderDoc.pinnedOf(docStore.getFolderDoc(), 'g1')).toBe(true);
		expect(folderDoc.pinnedOf(docStore.getFolderDoc(), 'g2')).toBe(false);
		expect(store.has(pinKey)).toBe(false);
		expect(folderDoc.pinnedOf(folderDoc.decodeFolderDoc(store.get(docKey)!), 'g1')).toBe(true);
	});

	test('keeps the legacy pin key when migrating into an existing folder document fails to persist', () => {
		folders.createChatGroupFolder('Work', []);
		const pinKey = `cordn-chat-group-pins:${owner}`;
		store.set(pinKey, JSON.stringify(['g1']));
		failingKey = docKey;
		folders.loadChatGroupFoldersForOwner(owner);
		expect(folderDoc.pinnedOf(docStore.getFolderDoc(), 'g1')).toBe(true);
		expect(store.has(pinKey)).toBe(true);

		failingKey = '';
		folders.loadChatGroupFoldersForOwner(owner);
		expect(folderDoc.pinnedOf(docStore.getFolderDoc(), 'g1')).toBe(true);
		expect(store.has(pinKey)).toBe(false);
	});

	test('deleteFolderDocForOwner removes the legacy pins key even when persistence failed', () => {
		const pinKey = `cordn-chat-group-pins:${owner}`;
		store.set(pinKey, JSON.stringify(['g1']));
		failingKey = docKey;
		folders.loadChatGroupFoldersForOwner(owner);
		expect(store.has(pinKey)).toBe(true);

		docStore.deleteFolderDocForOwner(owner);
		expect(store.has(pinKey)).toBe(false);
	});
});
