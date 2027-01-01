/**
 * Browser lane: real Chromium + real IndexedDB — exercises the compound-key
 * cursor walk in IndexedDbChatStorage.getGroupMessagesPage and the putGroup
 * write memo against the real message store.
 */
import { describe, expect, test } from 'vitest';

import { getChatStorage, type StoredChatGroupData } from '$lib/storage/chatStorage';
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

describe('getGroupMessagesPage (indexeddb)', () => {
	test('pages by cursor range from real IndexedDB', async () => {
		const storage = await getChatStorage();
		const id = `page-${crypto.randomUUID()}`;
		await storage.putGroup(makeGroup(id, [1, 2, 3, 5, 8]));

		expect(cursorsOf(await storage.getGroupMessagesPage(id, { limit: 3 }))).toEqual([3, 5, 8]);
		expect(cursorsOf(await storage.getGroupMessagesPage(id, { before: 5, limit: 2 }))).toEqual([
			2, 3
		]);
		expect(cursorsOf(await storage.getGroupMessagesPage(id, { after: 2, limit: 2 }))).toEqual([
			3, 5
		]);
		expect(
			cursorsOf(await storage.getGroupMessagesPage(id, { after: 2, before: 8, limit: 5 }))
		).toEqual([3, 5]);
		expect(cursorsOf(await storage.getGroupMessagesPage(id, { limit: 0 }))).toEqual([]);

		await storage.deleteGroup(id);
	});

	test('windowed group reads return the newest rows in ascending order', async () => {
		const storage = await getChatStorage();
		const id = `window-${crypto.randomUUID()}`;
		await storage.putGroup(makeGroup(id, [1, 2, 3, 5, 8]));

		const group = await storage.getGroup(id, { messageLimit: 2 });
		expect(cursorsOf(group?.messages ?? [])).toEqual([5, 8]);

		await storage.deleteGroup(id);
	});

	test('putGroup writes ledger rows only for newly written messages', async () => {
		const storage = await getChatStorage();
		const id = `ledger-${crypto.randomUUID()}`;
		await storage.putGroup({
			...makeGroup(id, [8]),
			messageLedger: [
				{ groupId: id, cursor: 8, countable: true },
				// No message at cursor 99: rows ride message writes, so this must
				// never reach storage.
				{ groupId: id, cursor: 99, countable: true }
			]
		});
		await storage.putGroup({
			...makeGroup(id, [3, 8]),
			messageLedger: [
				{ groupId: id, cursor: 3, refTargetId: 'ev-3' },
				{ groupId: id, cursor: 8, countable: true }
			]
		});

		const rows = await storage.listMessageLedgerRows(id);
		expect(rows.map((row) => row.cursor)).toEqual([3, 8]);
		expect(rows.find((row) => row.cursor === 3)?.refTargetId).toBe('ev-3');

		await storage.deleteGroup(id);
		expect(await storage.listMessageLedgerRows(id)).toEqual([]);
	});

	test('putGroup memo still writes messages below the stored high-water', async () => {
		const storage = await getChatStorage();
		const id = `memo-${crypto.randomUUID()}`;
		// fastForward gap: cursor 8 lands first (advances fetchCursor past 3),
		// cursor 3 arrives later via recovery. The write memo must not skip it.
		await storage.putGroup(makeGroup(id, [8]));
		await storage.putGroup(makeGroup(id, [3, 8]));
		await storage.putGroup(makeGroup(id, [3, 8]));

		const group = await storage.getGroup(id);
		expect(cursorsOf(group?.messages ?? [])).toEqual([3, 8]);

		await storage.deleteGroup(id);
	});

	test('putGroup removes stored sync issues that were dropped or renamed in memory', async () => {
		const storage = await getChatStorage();
		const id = `issues-${crypto.randomUUID()}`;
		const base = makeGroup(id, [5]);
		await storage.putGroup({
			...base,
			syncIssues: [
				{ cursor: 3, createdAt: 1, detail: 'Sealed payload decrypt failed: old tag' },
				{ cursor: 4, createdAt: 1, detail: 'Sealed payload decrypt failed: other' }
			]
		});
		await storage.putGroup({
			...base,
			syncIssues: [{ cursor: 4, createdAt: 1, detail: 'Sealed payload decrypt failed: other' }]
		});

		const group = await storage.getGroup(id);
		expect(group?.syncIssues).toEqual([
			{ cursor: 4, createdAt: 1, detail: 'Sealed payload decrypt failed: other' }
		]);

		await storage.deleteGroup(id);
	});

	test('getGroup dedupes legacy same-cursor rows and next putGroup prunes the loser from IDB', async () => {
		const storage = await getChatStorage();
		const id = `dedupe-${crypto.randomUUID()}`;
		const base = makeGroup(id, [5]);
		await storage.putGroup({
			...base,
			syncIssues: [
				{ cursor: 3, createdAt: 1, detail: 'Sealed payload decrypt failed: old' },
				{
					cursor: 3,
					createdAt: 2,
					detail: 'Moved past a message sealed with keys this group does not use'
				}
			]
		});

		const loaded = await storage.getGroup(id);
		expect(loaded?.syncIssues).toHaveLength(1);
		expect(loaded?.syncIssues[0].createdAt).toBe(2);

		if (!loaded) throw new Error('expected stored group');
		await storage.putGroup({ ...loaded, messages: [] });
		expect((await storage.getGroup(id))?.syncIssues).toEqual(loaded.syncIssues);

		await storage.deleteGroup(id);
	});
});

function watchIdbMethods(methodNames: Array<'put' | 'delete' | 'get'>) {
	const proto = IDBObjectStore.prototype as unknown as Record<
		string,
		(...args: unknown[]) => unknown
	>;
	const originals = new Map<string, (...args: unknown[]) => unknown>();
	const counts = new Map<string, Map<string, number>>();
	for (const method of methodNames) {
		const original = proto[method];
		originals.set(method, original);
		const byStore = new Map<string, number>();
		counts.set(method, byStore);
		proto[method] = function (this: IDBObjectStore, ...args: unknown[]) {
			if (this.transaction.db.name === 'cordn-web') {
				byStore.set(this.name, (byStore.get(this.name) ?? 0) + 1);
			}
			return original.apply(this, args);
		};
	}
	return {
		count(method: 'put' | 'delete' | 'get', store: string) {
			return counts.get(method)?.get(store) ?? 0;
		},
		reset() {
			for (const byStore of counts.values()) byStore.clear();
		},
		restore() {
			for (const [method, original] of originals) proto[method] = original;
		}
	};
}

describe('IndexedDbChatStorage v9 id index, write-skip and stored facts', () => {
	test('has groupIdId index (alongside groupIdKind) and getGroupMessagesByIds resolves exact rows', async () => {
		const storage = await getChatStorage();
		const groupA = `byid-a-${crypto.randomUUID()}`;
		const groupB = `byid-b-${crypto.randomUUID()}`;
		try {
			await storage.putGroup({
				...makeGroup(groupA, [1, 2, 3, 4]),
				messages: [
					{ ...makeMessage(1), id: 'ev-one', tags: [['t', 'keep']] },
					{ ...makeMessage(2), id: 'ev-shared', content: 'group A copy' },
					{ ...makeMessage(3), id: 'ev-three' }
				]
			});
			await storage.putGroup({
				...makeGroup(groupB, [1]),
				messages: [{ ...makeMessage(1), id: 'ev-shared', content: 'group B copy' }]
			});

			const names = await new Promise<DOMStringList>((resolve, reject) => {
				const open = indexedDB.open('cordn-web');
				open.onerror = () => reject(open.error);
				open.onsuccess = () => {
					const db = open.result;
					const names = db.transaction('messages', 'readonly').objectStore('messages').indexNames;
					resolve(names);
					db.close();
				};
			});
			expect(Array.from(names)).toEqual(
				expect.arrayContaining(['groupId', 'groupIdKind', 'groupIdId'])
			);

			const rows = await storage.getGroupMessagesByIds(groupA, [
				'ev-three',
				'ev-one',
				'ev-one',
				'ev-missing'
			]);
			expect(rows.map((row) => row.id)).toEqual(['ev-one', 'ev-three']);
			expect(rows.map((row) => row.cursor)).toEqual([1, 3]);
			rows[0].tags.push(['mutated', '1']);
			const reread = await storage.getGroupMessagesByIds(groupA, ['ev-one']);
			expect(reread[0].tags).toEqual([['t', 'keep']]);

			const isolated = await storage.getGroupMessagesByIds(groupA, ['ev-shared']);
			expect(isolated.map((row) => row.content)).toEqual(['group A copy']);
			await expect(storage.getGroupMessagesByIds(groupA, [])).resolves.toEqual([]);
			await expect(storage.getGroupMessagesByIds(groupA, ['nope'])).resolves.toEqual([]);
		} finally {
			await storage.deleteGroup(groupA);
			await storage.deleteGroup(groupB);
		}
	});

	test('listGroups returns metadata and stateFacts without touching groupStates store', async () => {
		const storage = await getChatStorage();
		const owner = 'ab'.repeat(32);
		const id = `facts-${crypto.randomUUID()}`;
		const metadata = { name: 'List Meta', description: 'fast path' };
		const stateFacts = {
			members: [{ leafIndex: 0, stablePubkey: 'cd'.repeat(32) }],
			removed: false,
			gid: 'gid-list-facts',
			epoch: '3'
		};
		await storage.putGroup({
			...makeGroup(id, [1]),
			ownerPubkey: owner,
			lineCursor: 7,
			metadata,
			stateFacts
		});

		const watch = watchIdbMethods(['get']);
		try {
			const records = await storage.listGroups(owner);
			expect(watch.count('get', 'groupStates')).toBe(0);
			expect(watch.count('get', 'snapshots')).toBe(0);
			const record = records.find((entry) => entry.id === id)!;
			expect(record.metadata).toEqual(metadata);
			expect(record.stateFacts).toEqual(stateFacts);
			expect('stateBytes' in record).toBe(false);
		} finally {
			watch.restore();
			await storage.deleteGroup(id);
		}
	});

	test('putGroup skips unchanged state/snapshot writes and writes only real changes', async () => {
		const storage = await getChatStorage();
		const id = `skipwrites-${crypto.randomUUID()}`;
		const snapshots = [
			{
				groupId: id,
				status: 'healthy' as const,
				epoch: '1',
				cursor: 1,
				createdAt: 100,
				stateBytes: new Uint8Array([5, 6, 7]),
				triggerCursor: 1
			},
			{
				groupId: id,
				status: 'tentative' as const,
				epoch: '2',
				cursor: 2,
				createdAt: 200,
				stateBytes: new Uint8Array([8, 9]),
				triggerMessageId: 'trig-2'
			}
		];
		const base = {
			...makeGroup(id, [1, 2]),
			stateBytes: new Uint8Array([1, 2, 3, 4]),
			snapshots
		};
		await storage.putGroup(base);
		const firstLoaded = (await storage.getGroup(id))!;

		const watch = watchIdbMethods(['put', 'delete']);
		try {
			// Ordinary message ingest: new message rows + bumped fetchCursor, same MLS state & snapshots.
			await storage.putGroup({
				...firstLoaded,
				stateBytes: new Uint8Array(firstLoaded.stateBytes),
				snapshots: firstLoaded.snapshots!.map((snap) => ({
					...snap,
					stateBytes: new Uint8Array(snap.stateBytes)
				})),
				messages: [...firstLoaded.messages, makeMessage(3)],
				fetchCursor: 3
			});

			expect(watch.count('put', 'groupStates')).toBe(0);
			expect(watch.count('put', 'snapshots')).toBe(0);
			expect(watch.count('delete', 'snapshots')).toBe(0);
			expect(watch.count('put', 'messages')).toBeGreaterThanOrEqual(1);
			expect(watch.count('put', 'groups')).toBe(1);

			const afterMessages = (await storage.getGroup(id))!;
			expect(afterMessages.messages.map((m) => m.cursor)).toEqual([1, 2, 3]);
			expect(Array.from(afterMessages.stateBytes)).toEqual([1, 2, 3, 4]);
			expect(afterMessages.snapshots?.map((s) => Array.from(s.stateBytes))).toEqual([
				[5, 6, 7],
				[8, 9]
			]);

			// Real state change → state written once, snapshots still skipped.
			watch.reset();
			await storage.putGroup({ ...afterMessages, stateBytes: new Uint8Array([1, 2, 3, 9]) });
			expect(watch.count('put', 'groupStates')).toBe(1);
			expect(watch.count('put', 'snapshots')).toBe(0);

			// Snapshot descriptor change → snapshots written once with matching bytes.
			watch.reset();
			const updatedSnapshots = snapshots.map((snap) =>
				snap.status === 'tentative' ? { ...snap, status: 'healthy' as const, createdAt: 201 } : snap
			);
			await storage.putGroup({
				...(await storage.getGroup(id))!,
				snapshots: updatedSnapshots
			});
			expect(watch.count('put', 'snapshots')).toBe(1);
			const afterSnaps = (await storage.getGroup(id))!;
			expect(afterSnaps.snapshots?.map((s) => s.status)).toEqual(['healthy', 'healthy']);

			// rebaseStateCursor forces state write and persists cursor verbatim.
			watch.reset();
			await storage.putGroup({
				...afterSnaps,
				stateBytes: new Uint8Array([7, 7]),
				fetchCursor: 1,
				rebaseStateCursor: true
			});
			expect(watch.count('put', 'groupStates')).toBe(1);
			const rebased = (await storage.getGroup(id))!;
			expect(rebased.fetchCursor).toBe(1);
			expect(Array.from(rebased.stateBytes)).toEqual([7, 7]);

			// Clearing snapshots deletes once, then skips redundant deletes.
			watch.reset();
			await storage.putGroup({ ...rebased, snapshots: [] });
			expect(watch.count('delete', 'snapshots')).toBe(1);
			watch.reset();
			await storage.putGroup({ ...(await storage.getGroup(id))!, snapshots: [] });
			expect(watch.count('delete', 'snapshots')).toBe(0);
			expect((await storage.getGroup(id))?.snapshots).toBeUndefined();
		} finally {
			watch.restore();
			await storage.deleteGroup(id);
		}
	});

	test('putGroup keeps metadata/stateFacts paired with retained stateBytes on stale writes', async () => {
		const storage = await getChatStorage();
		const id = `stalefacts-${crypto.randomUUID()}`;
		const freshFacts = {
			members: [{ leafIndex: 0, stablePubkey: 'aa'.repeat(32) }],
			removed: false,
			gid: 'gid-fresh',
			epoch: '5'
		};
		const staleFacts = { ...freshFacts, gid: 'gid-stale', epoch: '3' };
		const fresh = {
			...makeGroup(id, [1, 2, 3]),
			stateBytes: new Uint8Array([9, 9, 9]),
			fetchCursor: 3,
			metadata: { name: 'Fresh', description: 'new' },
			stateFacts: freshFacts
		};
		await storage.putGroup(fresh);
		try {
			await storage.putGroup({
				...fresh,
				stateBytes: new Uint8Array([4, 4, 4]),
				fetchCursor: 1,
				metadata: { name: 'Stale', description: 'old' },
				stateFacts: staleFacts
			});
			const retained = (await storage.getGroup(id))!;
			expect(Array.from(retained.stateBytes)).toEqual([9, 9, 9]);
			expect(retained.metadata).toEqual({ name: 'Fresh', description: 'new' });
			expect(retained.stateFacts).toEqual(freshFacts);
			expect(retained.fetchCursor).toBe(3);

			// Explicit rebase writes state and facts together at the lower cursor.
			await storage.putGroup({
				...fresh,
				stateBytes: new Uint8Array([4, 4, 4]),
				fetchCursor: 1,
				metadata: { name: 'Rebased', description: 're' },
				stateFacts: staleFacts,
				rebaseStateCursor: true
			});
			const rebased = (await storage.getGroup(id))!;
			expect(Array.from(rebased.stateBytes)).toEqual([4, 4, 4]);
			expect(rebased.metadata).toEqual({ name: 'Rebased', description: 're' });
			expect(rebased.stateFacts).toEqual(staleFacts);
			expect(rebased.fetchCursor).toBe(1);
		} finally {
			await storage.deleteGroup(id);
		}
	});
});
