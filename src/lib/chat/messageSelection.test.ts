import { describe, expect, it } from 'vitest';
import { ChatKinds, SYSTEM_MESSAGE_KIND } from './kinds';
import {
	canCancelEventMessage,
	canCopySelection,
	canDeleteMessage,
	canEditEventMessage,
	canEditMessage,
	canPinMessage,
	canReplyMessage,
	formatSelectedMessagesForCopy,
	isSelectableMessage
} from './messageSelection';
import type { ChatMessage } from '$lib/components/chat/chat.types';

function message(overrides: Partial<ChatMessage> = {}): ChatMessage {
	return {
		id: 'id:1',
		eventId: 'id',
		author: 'author',
		text: 'hello',
		kind: ChatKinds.Text,
		createdAt: 1,
		timeLabel: '12:00',
		...overrides
	};
}

describe('message selection rules', () => {
	it('excludes system and deleted rows, keeps foreign and pending rows', () => {
		expect(isSelectableMessage(message())).toBe(true);
		expect(isSelectableMessage(message({ isOwn: true, deliveryState: 'queued' }))).toBe(true);
		expect(isSelectableMessage(message({ systemKind: 'member-added' }))).toBe(false);
		expect(isSelectableMessage(message({ kind: SYSTEM_MESSAGE_KIND }))).toBe(false);
		expect(isSelectableMessage(message({ deleted: true }))).toBe(false);
	});

	it('allows deleting own regular and pending rows only', () => {
		expect(canDeleteMessage(message({ isOwn: true }))).toBe(true);
		expect(canDeleteMessage(message({ isOwn: true, deliveryState: 'queued' }))).toBe(true);
		expect(canDeleteMessage(message({ isOwn: false }))).toBe(false);
		expect(canDeleteMessage(message({ isOwn: true, deleted: true }))).toBe(false);
		expect(canDeleteMessage(message({ isOwn: true, kind: ChatKinds.Call }))).toBe(false);
	});

	it('treats confirmed calendar events as cancel/edit, not delete; pending revisions remain deletable', () => {
		const confirmed = message({ isOwn: true, kind: ChatKinds.CalendarDate, deliveryState: 'sent' });
		const pending = message({ isOwn: true, kind: ChatKinds.CalendarDate, deliveryState: 'queued' });
		expect(canDeleteMessage(confirmed)).toBe(false);
		expect(canDeleteMessage(pending)).toBe(true);
		expect(canEditEventMessage(confirmed)).toBe(true);
		expect(canCancelEventMessage(confirmed)).toBe(true);
		expect(canEditMessage(confirmed)).toBe(false);
		expect(
			canEditEventMessage(
				message({ isOwn: true, kind: ChatKinds.CalendarDate, calendarCancelled: true })
			)
		).toBe(false);
	});

	it('keeps edit rules in lockstep with the message menu', () => {
		expect(canEditMessage(message({ isOwn: true }))).toBe(true);
		expect(
			canEditMessage(message({ isOwn: true, kind: ChatKinds.Poll, deliveryState: 'sent' }))
		).toBe(false);
		expect(
			canEditMessage(message({ isOwn: true, kind: ChatKinds.Call, deliveryState: 'sent' }))
		).toBe(false);
		expect(canEditMessage(message({ isOwn: false }))).toBe(false);
		expect(canEditMessage(message({ isOwn: true, deliveryState: 'error' }))).toBe(false);
	});

	it('only replies to and pins stored, non-deleted rows', () => {
		expect(canReplyMessage(message())).toBe(true);
		expect(canPinMessage(message())).toBe(true);
		expect(canReplyMessage(message({ deliveryState: 'queued' }))).toBe(false);
		expect(canPinMessage(message({ deliveryState: 'sending' }))).toBe(false);
		expect(canReplyMessage(message({ deleted: true }))).toBe(false);
		expect(canPinMessage(message({ deleted: true }))).toBe(false);
	});

	it('copies chronological text and skips empty/deleted rows', () => {
		const rows = [
			message({ text: 'one' }),
			message({ text: '' }),
			message({ text: 'gone', deleted: true }),
			message({ text: 'two' })
		];
		expect(formatSelectedMessagesForCopy(rows)).toBe('one\ntwo');
		expect(canCopySelection(rows)).toBe(true);
		expect(canCopySelection([message({ text: '' })])).toBe(false);
	});
});
