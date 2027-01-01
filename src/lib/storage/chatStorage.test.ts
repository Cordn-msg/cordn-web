import { describe, expect, it } from 'vitest';

import {
	dedupeSyncIssues,
	getChatStorage,
	type StoredChatGroupData
} from '$lib/storage/chatStorage';
import type { StoredChatMessage } from '$lib/services/chatGroupMessages.svelte';

function makeMessage(cursor: number): StoredChatMessage {
	return {
		cursor,
		createdAt: 1_000 + cursor,
		direction: 'inbound',
		sender: 'ab'.repeat(32),
		id: `ev-${cursor}`,
		kind: 1,
		tags: [],
		content: `message ${cursor}`
	};
}

function makeGroup(id: string, cursors: number[]): StoredChatGroupData {
	return {
		id,
		coordinatorKey: 'wss://relay.test',
		createdAt: 1_000,
		lastCursor: cursors.at(-1) ?? 0,
		fetchCursor: cursors.at(-1) ?? 0,
		stateBytes: new Uint8Array([1, 2, 3]),
		messages: cursors.map(makeMessage),
		syncIssues: []
	};
}

const cursorsOf = (messages: StoredChatMessage[]) => messages.map((message) => message.cursor);

describe('dedupeSyncIssues', () => {
	it('keeps the newest issue per cursor and sorts by cursor', () => {
		const deduped = dedupeSyncIssues([
			{ cursor: 10, createdAt: 2, detail: 'newer at 10', recovered: true },
			{ cursor: 5, createdAt: 3, detail: 'only at 5' },
			{ cursor: 10, createdAt: 1, detail: 'older at 10' }
		]);

		expect(deduped).toEqual([
			{ cursor: 5, createdAt: 3, detail: 'only at 5' },
			{ cursor: 10, createdAt: 2, detail: 'newer at 10', recovered: true }
		]);
	});
});

describe('message ledger rows', () => {
	it('round-trips rows and clears them with the group', async () => {
		const storage = await getChatStorage();
		await storage.putMessageLedgerRows([
			{ groupId: 'ledger-mem', cursor: 5, countable: true },
			{ groupId: 'ledger-mem', cursor: 1, refTargetId: 'ev-1' }
		]);
		const rows = await storage.listMessageLedgerRows('ledger-mem');
		expect(rows.map((row) => row.cursor)).toEqual([1, 5]);
		expect(rows.find((row) => row.cursor === 1)?.refTargetId).toBe('ev-1');
		await storage.deleteGroup('ledger-mem');
		expect(await storage.listMessageLedgerRows('ledger-mem')).toEqual([]);
	});
});

describe('getGroupMessagesPage', () => {
	it('returns tail, before and after pages in ascending cursor order', async () => {
		const storage = await getChatStorage();
		await storage.putGroup(makeGroup('page-modes', [1, 2, 3, 5, 8]));

		// tail: newest `limit`
		expect(cursorsOf(await storage.getGroupMessagesPage('page-modes', { limit: 3 }))).toEqual([
			3, 5, 8
		]);
		// prepend page: newest `limit` below `before`, boundaries exclusive
		expect(
			cursorsOf(await storage.getGroupMessagesPage('page-modes', { before: 5, limit: 2 }))
		).toEqual([2, 3]);
		// append page: oldest `limit` above `after`
		expect(
			cursorsOf(await storage.getGroupMessagesPage('page-modes', { after: 2, limit: 2 }))
		).toEqual([3, 5]);
		expect(
			cursorsOf(await storage.getGroupMessagesPage('page-modes', { after: 2, before: 8, limit: 5 }))
		).toEqual([3, 5]);
		expect(cursorsOf(await storage.getGroupMessagesPage('page-modes', { limit: 0 }))).toEqual([]);
		expect(cursorsOf(await storage.getGroupMessagesPage('page-missing', { limit: 3 }))).toEqual([]);

		await storage.deleteGroup('page-modes');
	});
});

describe('getGroupMessagesByIds', () => {
	it('returns matching ids sorted by cursor, deduped, scoped to the group, and cloned', async () => {
		const storage = await getChatStorage();
		await storage.putGroup({
			...makeGroup('byids-a', [1, 2, 3]),
			messages: [
				{ ...makeMessage(1), id: 'shared', tags: [['a']] },
				{ ...makeMessage(2), id: 'only-a' },
				{ ...makeMessage(3), id: 'third' }
			]
		});
		await storage.putGroup({
			...makeGroup('byids-b', [1]),
			messages: [{ ...makeMessage(1), id: 'shared', content: 'other group' }]
		});

		const rows = await storage.getGroupMessagesByIds('byids-a', [
			'third',
			'only-a',
			'third',
			'missing'
		]);
		expect(rows.map((row) => row.id)).toEqual(['only-a', 'third']);
		rows[0].tags.push(['mutated']);
		expect((await storage.getGroupMessagesByIds('byids-a', ['shared']))[0].tags).toEqual([['a']]);
		expect((await storage.getGroupMessagesByIds('byids-a', ['shared']))[0].id).toBe('shared');
		expect(await storage.getGroupMessagesByIds('byids-a', [])).toEqual([]);

		await storage.deleteGroup('byids-a');
		await storage.deleteGroup('byids-b');
	});
});
