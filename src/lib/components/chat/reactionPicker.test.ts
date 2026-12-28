import { expect, test } from 'vitest';
import { chooseReactionMenuSide } from './reactionPicker.svelte';

test('opens above when the expanded picker fits above the message', () => {
	expect(chooseReactionMenuSide({ top: 377, bottom: 488 }, { top: 12, bottom: 667 })).toBe('top');
});

test('opens below up front when expanding would not fit above', () => {
	expect(chooseReactionMenuSide({ top: 170, bottom: 280 }, { top: 12, bottom: 667 })).toBe(
		'bottom'
	);
});

test('falls back to the roomier side when neither fits the whole picker', () => {
	expect(chooseReactionMenuSide({ top: 60, bottom: 120 }, { top: 12, bottom: 300 })).toBe('bottom');
	expect(chooseReactionMenuSide({ top: 120, bottom: 200 }, { top: 12, bottom: 260 })).toBe('top');
});
