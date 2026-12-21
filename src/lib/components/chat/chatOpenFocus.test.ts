import { expect, test } from 'vitest';
import { resolveOpenFocusCursor } from './chatOpenFocus';
import type { StoredChatMessage } from '$lib/services/chatGroupMessages.svelte';

function message(cursor: number, kind = 9): StoredChatMessage {
	return {
		id: `m-${cursor}`,
		cursor,
		kind,
		direction: 'inbound',
		sender: 'aa'.repeat(32),
		content: 'x',
		createdAt: cursor,
		tags: []
	};
}

function range(from: number, to: number): StoredChatMessage[] {
	const rows: StoredChatMessage[] = [];
	for (let cursor = from; cursor <= to; cursor++) rows.push(message(cursor));
	return rows;
}

test('a backlog deeper than the loaded tail window focuses the read boundary', () => {
	// 100 unread, but the idle window only holds the newest 50 rows.
	const tail = range(51, 100);
	expect(resolveOpenFocusCursor({ messages: tail, lastReadCursor: 0, unreadExists: true })).toBe(1);
});

test('a read boundary inside the loaded window focuses the first shown unread', () => {
	const rows = [message(1, -1), ...range(2, 60)];
	expect(resolveOpenFocusCursor({ messages: rows, lastReadCursor: 10, unreadExists: true })).toBe(
		11
	);
});

test('hidden rows between the read mark and the first shown unread are skipped', () => {
	// Cursor 11 is hidden (poll response), 12 is the first shown unread.
	const rows = [message(10), message(11, 1018), message(12)];
	expect(resolveOpenFocusCursor({ messages: rows, lastReadCursor: 10, unreadExists: true })).toBe(
		12
	);
});

test('an unread gap of only hidden rows falls back to the bottom pin', () => {
	const rows = [message(10), message(11, 1018)];
	expect(resolveOpenFocusCursor({ messages: rows, lastReadCursor: 10, unreadExists: true })).toBe(
		0
	);
});

test('no unread or a deep link opens at the bottom', () => {
	expect(
		resolveOpenFocusCursor({ messages: range(1, 50), lastReadCursor: 50, unreadExists: false })
	).toBe(0);
	expect(
		resolveOpenFocusCursor({
			messages: range(1, 50),
			lastReadCursor: 0,
			unreadExists: true,
			deepLink: true
		})
	).toBe(0);
});
