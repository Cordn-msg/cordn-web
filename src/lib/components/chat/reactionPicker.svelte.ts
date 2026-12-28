import { nameOfWholeShortcode } from '$lib/chat/emoji';
import { loadCustomChatReactions, saveCustomChatReactions } from './chatMessageRenderCache';

export const QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '🎉', '🔥'] as const;

// Tallest the expanded floating picker gets (grid max 8.5rem + custom emoji row
// + form + padding). Keeping room for it means opening and expanding never flip
// the popover to the other side of the message.
const FLOATING_PICKER_MAX_HEIGHT = 252;
// sideOffset 8 + collisionPadding 8.
const FLOATING_PICKER_MARGIN = 16;

export function chooseReactionMenuSide(
	anchor: { top: number; bottom: number },
	column: { top: number; bottom: number }
): 'top' | 'bottom' {
	const above = anchor.top - column.top - FLOATING_PICKER_MARGIN;
	const below = column.bottom - anchor.bottom - FLOATING_PICKER_MARGIN;
	if (above >= FLOATING_PICKER_MAX_HEIGHT) return 'top';
	if (below >= FLOATING_PICKER_MAX_HEIGHT) return 'bottom';
	return above >= below ? 'top' : 'bottom';
}

let savedReactions = $state<string[]>(loadCustomChatReactions());

export function getSavedChatReactions(): string[] {
	return savedReactions;
}

export function normalizeCustomReaction(value: string): string {
	const trimmed = value.trim();
	if (!trimmed) return '';
	if (nameOfWholeShortcode(trimmed)) return trimmed;
	if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) {
		const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
		const [first] = Array.from(segmenter.segment(trimmed));
		return first?.segment ?? '';
	}
	return Array.from(trimmed)[0] ?? '';
}

export function persistCustomReaction(reaction: string): void {
	if (QUICK_REACTIONS.includes(reaction as (typeof QUICK_REACTIONS)[number])) return;
	const current = getSavedChatReactions();
	if (current.includes(reaction)) return;
	savedReactions = [...current, reaction];
	saveCustomChatReactions(savedReactions);
}
