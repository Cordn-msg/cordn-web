import { isCalendarEventKind } from './calendar';
import { ChatKinds, SYSTEM_MESSAGE_KIND } from './kinds';
import type { ChatMessage } from '$lib/components/chat/chat.types';

/** True for confirmed rows (or incoming rows): the actions that send an anchor
 *  event (edit, react, calendar updates) need a stored event id. Mirrors the
 *  per-item `isStoredEvent` rule. */
export function isStoredChatEvent(message: ChatMessage): boolean {
	return message.deliveryState === undefined || message.deliveryState === 'sent';
}

/** System rows (including folded reactions) and deleted rows never enter selection. */
export function isSelectableMessage(message: ChatMessage): boolean {
	return message.kind !== SYSTEM_MESSAGE_KIND && !message.systemKind && !message.deleted;
}

/** Must stay in lockstep with the per-message Delete slots in ChatMessageItem:
 *  own, non-deleted, not a call announcement, and not a confirmed calendar
 *  event (events cancel through their addressable `a` deletion instead). A
 *  queued/revision bubble of an event is still discardable. */
export function canDeleteMessage(message: ChatMessage): boolean {
	if (!message.isOwn || message.deleted) return false;
	if (message.kind === ChatKinds.Call) return false;
	if (isStoredChatEvent(message) && isCalendarEventKind(message.kind)) return false;
	return true;
}

export function canReplyMessage(message: ChatMessage): boolean {
	return !message.deleted && isStoredChatEvent(message);
}

export function canPinMessage(message: ChatMessage): boolean {
	return !message.deleted && isStoredChatEvent(message);
}

export function canEditMessage(message: ChatMessage): boolean {
	return (
		Boolean(message.isOwn) &&
		!message.deleted &&
		isStoredChatEvent(message) &&
		message.kind !== ChatKinds.Poll &&
		message.kind !== ChatKinds.Call &&
		!isCalendarEventKind(message.kind)
	);
}

export function canEditEventMessage(message: ChatMessage): boolean {
	return (
		Boolean(message.isOwn) &&
		!message.deleted &&
		!message.calendarCancelled &&
		isStoredChatEvent(message) &&
		isCalendarEventKind(message.kind)
	);
}

export function canCancelEventMessage(message: ChatMessage): boolean {
	return canEditEventMessage(message);
}

export function canCopySelection(messages: readonly ChatMessage[]): boolean {
	return formatSelectedMessagesForCopy(messages).length > 0;
}

/** Text-only copy, chronological as given; media-only and deleted rows add no line. */
export function formatSelectedMessagesForCopy(messages: readonly ChatMessage[]): string {
	return messages
		.filter((message) => !message.deleted)
		.map((message) => message.text)
		.filter((text) => text.length > 0)
		.join('\n');
}
