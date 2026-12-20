import { nameOfWholeShortcode } from '$lib/chat/emoji';
import { loadCustomChatReactions, saveCustomChatReactions } from './chatMessageRenderCache';

export const QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '🎉', '🔥'] as const;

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
