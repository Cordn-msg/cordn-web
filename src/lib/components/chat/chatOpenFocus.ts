/**
 * Open-at-first-unread focus cursor (pure and DOM-free so the windowed-history
 * edge is unit-testable). The open group's window may hold only the newest
 * tail rows (`IDLE_WINDOW_ROWS`), so an unread row found there is not
 * necessarily the first unread: when the oldest loaded row is itself unread,
 * the read boundary sits below the window and the focus must point at the gap
 * start so the list loads its page around it (docs/long-history.md decision 6).
 */
import { SYSTEM_MESSAGE_KIND, isShownMessage, isStreamHiddenKind } from '$lib/chat/kinds';
import type { StoredChatMessage } from '$lib/services/chatGroupMessages.svelte';

export function resolveOpenFocusCursor({
	messages,
	lastReadCursor,
	unreadExists,
	deepLink = false
}: {
	messages: readonly StoredChatMessage[];
	lastReadCursor: number;
	unreadExists: boolean;
	deepLink?: boolean;
}): number {
	if (deepLink || !unreadExists) return 0;
	const windowFloor = messages[0]?.cursor ?? Infinity;
	if (windowFloor > lastReadCursor) return lastReadCursor + 1;
	const firstUnread = messages.find(
		(message) =>
			message.cursor > lastReadCursor &&
			message.kind !== SYSTEM_MESSAGE_KIND &&
			!isStreamHiddenKind(message.kind) &&
			isShownMessage(message)
	);
	return firstUnread?.cursor ?? 0;
}
