import { describe, expect, it } from 'vitest';

import {
	ChatKinds,
	getAltText,
	isKnownKind,
	isShownMessage,
	isStreamHiddenKind,
	SYSTEM_MESSAGE_KIND
} from './kinds';

describe('isKnownKind', () => {
	it('knows every chat kind and the system kind', () => {
		for (const kind of Object.values(ChatKinds)) expect(isKnownKind(kind)).toBe(true);
		expect(isKnownKind(SYSTEM_MESSAGE_KIND)).toBe(true);
	});

	it("does not know other clients' kinds", () => {
		// Staircase's coordinator list, coordinator repair and call presence.
		for (const kind of [1012, 1013, 1014, 1, 30023]) expect(isKnownKind(kind)).toBe(false);
	});
});

describe('isShownMessage', () => {
	it('shows known kinds with or without tags', () => {
		expect(isShownMessage({ kind: ChatKinds.Text })).toBe(true);
		expect(isShownMessage({ kind: SYSTEM_MESSAGE_KIND, tags: [] })).toBe(true);
	});

	it('silences unknown kinds without an alt summary', () => {
		expect(isShownMessage({ kind: 1014, tags: [] })).toBe(false);
		expect(isShownMessage({ kind: 1012 })).toBe(false);
		expect(isShownMessage({ kind: 1013, tags: [['alt', '   ']] })).toBe(false);
	});

	it('shows unknown kinds that carry a NIP-31 alt summary', () => {
		expect(isShownMessage({ kind: 30023, tags: [['alt', 'Long-form article']] })).toBe(true);
		expect(getAltText([['alt', '  Long-form article ']])).toBe('Long-form article');
		expect(getAltText([['p', 'x']])).toBeUndefined();
	});
});

describe('isStreamHiddenKind', () => {
	it('hides annotation kinds and sparse aggregates', () => {
		for (const kind of [
			ChatKinds.Reaction,
			ChatKinds.Edit,
			ChatKinds.Deletion,
			ChatKinds.Pin,
			ChatKinds.PollResponse,
			ChatKinds.CalendarRsvp
		]) {
			expect(isStreamHiddenKind(kind)).toBe(true);
		}
	});

	it('keeps row kinds visible', () => {
		for (const kind of [
			ChatKinds.Text,
			ChatKinds.ThreadReply,
			ChatKinds.Call,
			ChatKinds.Poll,
			ChatKinds.CalendarDate,
			ChatKinds.CalendarTime,
			SYSTEM_MESSAGE_KIND
		]) {
			expect(isStreamHiddenKind(kind)).toBe(false);
		}
	});
});
