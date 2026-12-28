import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: true }));

const store = new Map<string, string>();
const localStorageStub = {
	getItem: (key: string) => store.get(key) ?? null,
	setItem: (key: string, value: string) => void store.set(key, value),
	removeItem: (key: string) => void store.delete(key)
};

vi.stubGlobal('localStorage', localStorageStub);
const {
	deleteChatGroupPinsForOwner,
	isChatGroupPinned,
	loadChatGroupPinsForOwner,
	removeChatGroupPin,
	toggleChatGroupPin
} = await import('./chatGroupPins.svelte');
const { getFolderDoc, mergeFolderDocFromRemote } = await import('./chatFolderDoc.svelte');
const { decodeFolderDoc, emptyFolderDoc, setPinned } = await import('./folderDoc');
vi.unstubAllGlobals();

const owner = 'aa'.repeat(32);
const otherOwner = 'bb'.repeat(32);
const docKey = `cordn-chat-folder-doc:${owner}`;

describe('chatGroupPins', () => {
	beforeEach(() => {
		vi.stubGlobal('localStorage', localStorageStub);
		store.clear();
		loadChatGroupPinsForOwner(undefined);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	test('toggle persists in the folder document under the active owner key', () => {
		loadChatGroupPinsForOwner(owner);

		expect(isChatGroupPinned('g1')).toBe(false);
		toggleChatGroupPin('g1');
		expect(isChatGroupPinned('g1')).toBe(true);
		toggleChatGroupPin('g1');
		expect(isChatGroupPinned('g1')).toBe(false);

		toggleChatGroupPin('g1');
		toggleChatGroupPin('g2');
		expect(store.has(`cordn-chat-group-pins:${owner}`)).toBe(false);
		const stored = decodeFolderDoc(store.get(docKey)!);
		expect(
			stored.chats
				.filter((entry) => entry.pinned.value)
				.map((entry) => entry.gid)
				.sort()
		).toEqual(['g1', 'g2']);
	});

	test('pins are scoped per owner and reload restores them', () => {
		loadChatGroupPinsForOwner(owner);
		toggleChatGroupPin('g1');

		loadChatGroupPinsForOwner(otherOwner);
		expect(isChatGroupPinned('g1')).toBe(false);

		loadChatGroupPinsForOwner(owner);
		expect(isChatGroupPinned('g1')).toBe(true);
	});

	test('delete wipes state and storage; removeChatGroupPin drops one id', () => {
		loadChatGroupPinsForOwner(owner);
		toggleChatGroupPin('g1');
		toggleChatGroupPin('g2');
		removeChatGroupPin('g1');
		expect(isChatGroupPinned('g1')).toBe(false);
		expect(isChatGroupPinned('g2')).toBe(true);
		// Already unpinned -> no-op.
		const before = getFolderDoc();
		removeChatGroupPin('g1');
		expect(getFolderDoc()).toBe(before);

		deleteChatGroupPinsForOwner(owner);
		expect(isChatGroupPinned('g2')).toBe(false);
		expect(store.has(docKey)).toBe(false);
	});

	test('remote merges update pins and newer unpins win by stamp', () => {
		loadChatGroupPinsForOwner(owner);
		toggleChatGroupPin('g1');
		expect(isChatGroupPinned('g1')).toBe(true);

		const nowSec = Math.floor(Date.now() / 1000);
		const remoteUnpin = setPinned(emptyFolderDoc(), 'g1', false, nowSec + 100, 'bbbb');
		expect(mergeFolderDocFromRemote(remoteUnpin, nowSec)).toBe(true);
		expect(isChatGroupPinned('g1')).toBe(false);
	});

	test('legacy local pins are migrated into the folder doc', () => {
		store.set(`cordn-chat-group-pins:${owner}`, JSON.stringify(['g1', 'g2']));
		loadChatGroupPinsForOwner(owner);

		expect(isChatGroupPinned('g1')).toBe(true);
		expect(isChatGroupPinned('g2')).toBe(true);
		expect(store.has(`cordn-chat-group-pins:${owner}`)).toBe(false);
		expect(store.get(docKey)).toContain('"x_pinned"');
	});

	test('corrupt stored document resets to empty instead of throwing', () => {
		store.set(docKey, '{not json');
		loadChatGroupPinsForOwner(owner);
		expect(isChatGroupPinned('g1')).toBe(false);
	});
});
