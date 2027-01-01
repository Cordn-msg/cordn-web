import { describe, expect, it, vi } from 'vitest';

import type { StoredChatMessage } from '$lib/services/chatGroupMessages.svelte';
import type { StoredChatGroup } from './chatGroups.svelte';

const getGroupMessagesPage = vi.fn();
const getGroupMessagesByIds = vi.fn();

vi.mock('$app/environment', () => ({ browser: false }));

// Only what these cases touch: the group page read this module performs, plus
// the key-package list the module loads alongside it at startup.
vi.mock('$lib/storage/chatStorage', () => ({
	getChatStorage: async () => ({
		getGroupMessagesPage,
		getGroupMessagesByIds,
		listKeyPackages: async () => []
	})
}));

// Warm the heavy module graph at file scope: vi.mock is hoisted above this, so
// mocks apply, and the in-test import no longer pays transform+eval against the
// 5s timeout under parallel load (the flake chatGroups.test.ts already avoids).
await import('./chatGroups.svelte');

function rows(cursors: number[]): StoredChatMessage[] {
	return cursors.map((cursor) => ({
		cursor,
		createdAt: cursor,
		direction: 'inbound',
		sender: 'cc'.repeat(32),
		id: `ev-${cursor}`,
		kind: 9,
		tags: [],
		content: `message ${cursor}`
	}));
}

function group(id: string, cursors: number[]): StoredChatGroup {
	return { id, messages: rows(cursors) } as unknown as StoredChatGroup;
}

async function seed(id: string, cursors: number[], pageCursors: number[]) {
	const { chatGroupsStore, ensureChatGroupWindow, loadChatGroupMessagesById } =
		await import('./chatGroups.svelte');
	chatGroupsStore.groups = [group(id, cursors)];
	getGroupMessagesPage.mockResolvedValue(rows(pageCursors));
	return { chatGroupsStore, ensureChatGroupWindow, loadChatGroupMessagesById };
}

describe('ensureChatGroupWindow', () => {
	it('leaves the store untouched when the page adds nothing (the render-loop regression)', async () => {
		// The measured bug: each pass rewrote the group object, re-triggering
		// ChatShell's ensure effect → another storage read → another write, at
		// ~18k IndexedDB callbacks/s while a group under the tail size was open.
		const { chatGroupsStore, ensureChatGroupWindow } = await seed('g1', [1, 2, 3], [1, 2, 3]);
		const groups = chatGroupsStore.groups;

		await ensureChatGroupWindow('g1');

		expect(chatGroupsStore.groups).toBe(groups);
		expect(chatGroupsStore.groups[0]).toBe(groups[0]);
	});

	it('extends the window when the page carries a new cursor', async () => {
		const { chatGroupsStore, ensureChatGroupWindow } = await seed('g2', [1, 2], [1, 2, 3]);

		await ensureChatGroupWindow('g2');

		expect(chatGroupsStore.groups[0].messages.map((message) => message.cursor)).toEqual([1, 2, 3]);
	});

	it('skips the read for a window already settled against storage', async () => {
		const { ensureChatGroupWindow } = await seed('g3', [1, 2], [1, 2]);

		await ensureChatGroupWindow('g3');
		const reads = getGroupMessagesPage.mock.calls.length;
		await ensureChatGroupWindow('g3');

		expect(getGroupMessagesPage.mock.calls.length).toBe(reads);
	});

	it('reads again once the window changes', async () => {
		const { chatGroupsStore, ensureChatGroupWindow } = await seed('g4', [1, 2], [1, 2]);
		await ensureChatGroupWindow('g4');
		const reads = getGroupMessagesPage.mock.calls.length;

		chatGroupsStore.groups = [group('g4', [1, 2, 3])];

		await ensureChatGroupWindow('g4');

		expect(getGroupMessagesPage.mock.calls.length).toBe(reads + 1);
	});
});

describe('loadChatGroupMessagesById', () => {
	it('resolves below-window ids into the side map via getGroupMessagesByIds, never merging into the window', async () => {
		const {
			chatGroupsStore,
			loadChatGroupMessagesById,
			getChatGroupDurableMessage,
			getChatGroupDurableMessages
		} = await import('./chatGroups.svelte');
		await seed('side-g1', [5, 6], [5, 6]);
		getGroupMessagesByIds.mockResolvedValueOnce(rows([3]));

		const groupsRef = chatGroupsStore.groups;
		const groupRef = chatGroupsStore.groups[0];
		const messagesRef = groupRef.messages;
		const pageReadsBefore = getGroupMessagesPage.mock.calls.length;
		const idReadsBefore = getGroupMessagesByIds.mock.calls.length;

		await loadChatGroupMessagesById('side-g1', ['ev-3']);

		expect(getGroupMessagesByIds.mock.calls.length).toBe(idReadsBefore + 1);
		expect(getGroupMessagesByIds).toHaveBeenLastCalledWith('side-g1', ['ev-3']);
		expect(getGroupMessagesPage.mock.calls.length).toBe(pageReadsBefore);
		// Window, group object, and store array references all unchanged:
		// summary cache and virtualizer layout are not invalidated by quote lookups.
		expect(chatGroupsStore.groups).toBe(groupsRef);
		expect(chatGroupsStore.groups[0]).toBe(groupRef);
		expect(chatGroupsStore.groups[0].messages).toBe(messagesRef);
		expect(chatGroupsStore.groups[0].messages.map((m) => m.cursor)).toEqual([5, 6]);
		expect(getChatGroupDurableMessage('side-g1', 'ev-3')?.id).toBe('ev-3');
		expect(getChatGroupDurableMessages('side-g1').map((m) => m.id)).toEqual(['ev-3']);

		// Remembered: a second ask for the same id never hits storage again.
		await loadChatGroupMessagesById('side-g1', ['ev-3']);
		expect(getGroupMessagesByIds.mock.calls.length).toBe(idReadsBefore + 1);
	});

	it('leaves side map and window untouched for unknown ids and does not rescan them', async () => {
		const { chatGroupsStore, loadChatGroupMessagesById, getChatGroupDurableMessage } =
			await import('./chatGroups.svelte');
		await seed('side-g2', [1, 2], [1, 2]);
		getGroupMessagesByIds.mockResolvedValueOnce([]);

		const groupsRef = chatGroupsStore.groups;
		await loadChatGroupMessagesById('side-g2', ['ev-404']);
		expect(chatGroupsStore.groups).toBe(groupsRef);
		expect(getChatGroupDurableMessage('side-g2', 'ev-404')).toBeUndefined();

		const idReads = getGroupMessagesByIds.mock.calls.length;
		await loadChatGroupMessagesById('side-g2', ['ev-404']);
		expect(getGroupMessagesByIds.mock.calls.length).toBe(idReads);
	});

	it('retries an id whose storage read threw (only confirmed results are remembered)', async () => {
		const { loadChatGroupMessagesById, getChatGroupDurableMessage } =
			await import('./chatGroups.svelte');
		await seed('side-g3', [5], [5]);
		getGroupMessagesByIds
			.mockRejectedValueOnce(new Error('idb busy'))
			.mockResolvedValueOnce(rows([1]));

		await expect(loadChatGroupMessagesById('side-g3', ['ev-1'])).rejects.toThrow('idb busy');
		expect(getChatGroupDurableMessage('side-g3', 'ev-1')).toBeUndefined();

		await loadChatGroupMessagesById('side-g3', ['ev-1']);
		expect(getChatGroupDurableMessage('side-g3', 'ev-1')?.id).toBe('ev-1');
	});

	it('concurrent callers never issue duplicate lookups for an already-asked id', async () => {
		const { loadChatGroupMessagesById, getChatGroupDurableMessages } =
			await import('./chatGroups.svelte');
		await seed('side-g4', [5], [5]);
		getGroupMessagesByIds.mockImplementation(async (_groupId: string, ids: string[]) =>
			rows([1, 2]).filter((row) => ids.includes(row.id))
		);

		await Promise.all([
			loadChatGroupMessagesById('side-g4', ['ev-1']),
			loadChatGroupMessagesById('side-g4', ['ev-1', 'ev-2'])
		]);

		const requested = getGroupMessagesByIds.mock.calls
			.filter((call) => call[0] === 'side-g4')
			.flatMap((call) => call[1] as string[]);
		expect(requested.filter((id) => id === 'ev-1')).toHaveLength(1);
		expect(
			getChatGroupDurableMessages('side-g4')
				.map((m) => m.id)
				.sort()
		).toEqual(['ev-1', 'ev-2']);
	});
});
