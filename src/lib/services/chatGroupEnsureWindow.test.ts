import { describe, expect, it, vi } from 'vitest';

import type { StoredChatMessage } from '$lib/services/chatGroupMessages.svelte';
import type { StoredChatGroup } from './chatGroups.svelte';

const getGroupMessagesPage = vi.fn();

vi.mock('$app/environment', () => ({ browser: false }));

// Only what these cases touch: the group page read this module performs, plus
// the key-package list the module loads alongside it at startup.
vi.mock('$lib/storage/chatStorage', () => ({
	getChatStorage: async () => ({ getGroupMessagesPage, listKeyPackages: async () => [] })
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
	it('pulls a message the window lacks into it, once', async () => {
		const { chatGroupsStore, loadChatGroupMessagesById } = await seed('g5', [1, 2], [1, 2, 3]);

		await loadChatGroupMessagesById('g5', ['ev-3']);

		expect(chatGroupsStore.groups[0].messages.map((message) => message.cursor)).toEqual([1, 2, 3]);

		// The id is remembered: asking again (a quote still unresolved on screen)
		// must not scan storage again.
		const reads = getGroupMessagesPage.mock.calls.length;
		await loadChatGroupMessagesById('g5', ['ev-3']);
		expect(getGroupMessagesPage.mock.calls.length).toBe(reads);
	});

	it('leaves the window untouched for an id storage does not have, and does not rescan', async () => {
		const { chatGroupsStore, loadChatGroupMessagesById } = await seed('g6', [1, 2], [1, 2]);
		const groups = chatGroupsStore.groups;

		await loadChatGroupMessagesById('g6', ['ev-404']);

		expect(chatGroupsStore.groups).toBe(groups);
		const reads = getGroupMessagesPage.mock.calls.length;
		await loadChatGroupMessagesById('g6', ['ev-404']);
		expect(getGroupMessagesPage.mock.calls.length).toBe(reads);
	});
});
