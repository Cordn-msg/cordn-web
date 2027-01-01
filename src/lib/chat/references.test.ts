import { describe, expect, test } from 'vitest';

import { ChatKinds, isAnnotationKind, isSystemKind, SYSTEM_MESSAGE_KIND } from './kinds';
import {
	buildAnnotationIndex,
	getMessageDeleteReference,
	getMessageEditReference,
	getMessagePinReference,
	getMessageReactionReference,
	getMessageThreadReference,
	resolveMessageOverlay,
	resolveOutboundMessage
} from './references';
import { buildMediaTag, MEDIA_VERSION } from '$lib/services/chatMediaCipher';
import { EMOJI_MEDIA_TAG } from '$lib/chat/emoji';
import type { StoredChatMessage } from '$lib/services/chatGroupMessages.svelte';

function msg(
	overrides: Partial<StoredChatMessage> & Pick<StoredChatMessage, 'id' | 'kind'>
): StoredChatMessage {
	return {
		cursor: 0,
		createdAt: 0,
		direction: 'inbound',
		sender: 'aaaaaaaa',
		tags: [],
		content: '',
		...overrides
	} as StoredChatMessage;
}

describe('kind catalog', () => {
	test('classifies annotation and system kinds', () => {
		expect(isAnnotationKind(ChatKinds.Reaction)).toBe(true);
		expect(isAnnotationKind(ChatKinds.Edit)).toBe(true);
		expect(isAnnotationKind(ChatKinds.Deletion)).toBe(true);
		expect(isAnnotationKind(ChatKinds.Pin)).toBe(true);
		expect(isSystemKind(SYSTEM_MESSAGE_KIND)).toBe(true);
		// unknown future kinds are not annotations — they render
		expect(isAnnotationKind(30023)).toBe(false);
	});
});

describe('reference parsers', () => {
	test('reaction reference needs kind 7, e/p/k tags, and content', () => {
		expect(
			getMessageReactionReference(7, '🔥', [
				['e', 't1'],
				['p', 'pk'],
				['k', '9']
			])
		).toEqual({
			targetId: 't1',
			targetPubkey: 'pk',
			targetKind: 9,
			reaction: '🔥'
		});
		expect(getMessageReactionReference(9, '🔥', [])).toBeNull();
		expect(
			getMessageReactionReference(7, '   ', [
				['e', 't1'],
				['p', 'pk'],
				['k', '9']
			])
		).toBeNull();
	});

	test('thread reference needs uppercase root (E/K) and lowercase parent (e/k) tags', () => {
		expect(
			getMessageThreadReference([
				['E', 'root', '', 'rootpk'],
				['K', '9'],
				['P', 'rootpk'],
				['e', 'parent', '', 'parentpk'],
				['k', '1111'],
				['p', 'parentpk']
			])
		).not.toBeNull();
		expect(
			getMessageThreadReference([
				['e', 'parent'],
				['k', '1111']
			])
		).toBeNull();
	});

	test('edit reference needs kind 1010 and an e tag', () => {
		expect(getMessageEditReference(1010, 'new', [['e', 't1']])).toEqual({ targetId: 't1' });
		expect(getMessageEditReference(1010, '   ', [['e', 't1']])).toBeNull();
		expect(getMessageEditReference(9, 'new', [['e', 't1']])).toBeNull();
	});

	test('delete reference needs kind 5 and an e + k tag', () => {
		expect(
			getMessageDeleteReference(5, [
				['e', 't1'],
				['k', '9']
			])
		).toEqual({
			targetId: 't1',
			targetKind: 9
		});
		expect(getMessageDeleteReference(5, [['e', 't1']])).toBeNull();
	});

	test('pin reference needs kind 1011, an e tag, and an op tag of add/remove', () => {
		expect(
			getMessagePinReference(1011, [
				['e', 't1'],
				['op', 'add']
			])
		).toEqual({ targetId: 't1', op: 'add' });
		expect(
			getMessagePinReference(1011, [
				['e', 't1'],
				['op', 'remove']
			])
		).toEqual({ targetId: 't1', op: 'remove' });
		expect(
			getMessagePinReference(9, [
				['e', 't1'],
				['op', 'add']
			])
		).toBeNull();
		expect(getMessagePinReference(1011, [['op', 'add']])).toBeNull();
		expect(
			getMessagePinReference(1011, [
				['e', 't1'],
				['op', 'toggle']
			])
		).toBeNull();
	});
});

describe('resolveOutboundMessage', () => {
	const target = { id: 't1', pubkey: 'pk', kind: 9, content: 'hi', tags: [] };

	test('plain text → kind 9, trimmed', () => {
		expect(resolveOutboundMessage({ content: '  hi  ' })).toEqual({
			kind: 9,
			content: 'hi',
			tags: []
		});
	});

	test('reply → kind 1111 with thread tags', () => {
		const out = resolveOutboundMessage({ content: 'reply', replyTo: target });
		expect(out.kind).toBe(1111);
		expect(out.tags.some((t) => t[0] === 'E')).toBe(true);
	});

	test('reaction → kind 7, content preserved untrimmed, extra emoji tags kept', () => {
		expect(resolveOutboundMessage({ content: '🔥', reactionTo: target }).kind).toBe(7);
		expect(
			resolveOutboundMessage({
				content: ':cat:',
				reactionTo: target,
				tags: [['emoji-media', 'name cat']]
			}).tags.find((tag) => tag[0] === 'emoji-media')
		).toEqual(['emoji-media', 'name cat']);
	});

	test('poll vote → kind 1018, readable content fallback, alt tag last', () => {
		const out = resolveOutboundMessage({
			content: 'Voted: Yay',
			voteTo: { target, optionIds: ['0'] }
		});
		expect(out.kind).toBe(1018);
		expect(out.content).toBe('Voted: Yay');
		expect(out.tags.find((t) => t[0] === 'response')?.[1]).toBe('0');
		expect(out.tags.at(-1)).toEqual(['alt', 'Poll vote']);
	});

	test('edit → kind 1010, trimmed, with extra tags appended', () => {
		const out = resolveOutboundMessage({
			content: ' edited ',
			editTo: target,
			tags: [['x', 'custom']]
		});
		expect(out.kind).toBe(1010);
		expect(out.content).toBe('edited');
		expect(out.tags.some((t) => t[0] === 'x')).toBe(true);
	});

	test('delete → kind 5, empty content', () => {
		const out = resolveOutboundMessage({ content: '', deleteTo: target });
		expect(out.kind).toBe(5);
		expect(out.content).toBe('');
	});

	test('pin → kind 1011, empty content, op tag defaults to add', () => {
		const add = resolveOutboundMessage({ content: '', pinTo: target });
		expect(add.kind).toBe(1011);
		expect(add.content).toBe('');
		expect(add.tags.find((t) => t[0] === 'op')?.[1]).toBe('add');
		const remove = resolveOutboundMessage({ content: '', pinTo: target, pinOp: 'remove' });
		expect(remove.tags.find((t) => t[0] === 'op')?.[1]).toBe('remove');
	});
});

describe('buildAnnotationIndex', () => {
	test('folds reactions, edits, and deletes onto their targets', () => {
		const original = msg({ id: 'orig', kind: 9, content: 'hello', sender: 'aaaa' });
		const editTarget = msg({ id: 'editTarget', kind: 9, content: 'hello', sender: 'aaaa' });
		const reaction = msg({
			id: 'r1',
			kind: 7,
			content: '🔥',
			sender: 'bbbb',
			tags: [
				['e', 'orig', '', 'aaaa'],
				['p', 'aaaa'],
				['k', '9']
			]
		});
		const edit = msg({
			id: 'e1',
			kind: 1010,
			content: 'hello (edited)',
			createdAt: 2,
			sender: 'aaaa',
			tags: [
				['e', 'editTarget', '', 'aaaa'],
				['p', 'aaaa'],
				['k', '9']
			]
		});
		const del = msg({
			id: 'd1',
			kind: 5,
			sender: 'aaaa',
			tags: [
				['e', 'orig', '', 'aaaa'],
				['k', '9']
			]
		});

		const index = buildAnnotationIndex([original, editTarget, reaction, edit, del]);
		expect(index.reactionMap.get('orig')?.get('🔥')?.reactors.has('bbbb')).toBe(true);
		expect(index.editMap.get('editTarget')?.content).toBe('hello (edited)');
		expect(index.deletedIds.has('orig')).toBe(true);
	});
	test('a custom reaction carries its picture and the key that opens it', () => {
		const original = msg({ id: 'orig', kind: 9, content: 'hello', sender: 'aaaa' });
		const mediaTag = buildMediaTag(EMOJI_MEDIA_TAG, {
			url: 'https://blossom.example/blob',
			mime: 'image/png',
			filename: 'monero.png',
			plaintextHashHex: 'a'.repeat(64),
			nonceHex: 'b'.repeat(24),
			version: MEDIA_VERSION
		});
		mediaTag.splice(1, 0, 'name monero');
		const reaction = msg({
			id: 'r1',
			kind: 7,
			content: ':monero:',
			sender: 'bbbb',
			mediaKeyBase64: 'a2V5',
			tags: [['e', 'orig', '', 'aaaa'], ['p', 'aaaa'], ['k', '9'], mediaTag]
		});
		const entry = buildAnnotationIndex([original, reaction])
			.reactionMap.get('orig')
			?.get(':monero:');
		expect(entry?.display?.media?.name).toBe('monero');
		expect(entry?.mediaKeyBase64).toBe('a2V5');
	});

	test('deleting a reaction event un-chips the author; sibling events survive', () => {
		const original = msg({ id: 'orig', kind: 9, content: 'hello', sender: 'aaaa' });
		const reaction = (id: string) =>
			msg({
				id,
				kind: 7,
				content: '🔥',
				sender: 'bbbb',
				tags: [
					['e', 'orig', '', 'aaaa'],
					['p', 'aaaa'],
					['k', '9']
				]
			});
		const del = msg({
			id: 'd1',
			kind: 5,
			sender: 'bbbb',
			tags: [
				['e', 'r2', '', 'bbbb'],
				['k', '7']
			]
		});

		// Two reaction events from the same author: deleting one keeps the chip.
		const kept = buildAnnotationIndex([original, reaction('r1'), reaction('r2'), del]);
		expect(kept.reactionMap.get('orig')?.get('🔥')?.reactors.has('bbbb')).toBe(true);
		expect(kept.reactionMap.get('orig')?.get('🔥')?.reactors.get('bbbb')).toEqual(new Set(['r1']));

		// Deleting the last one removes the author entirely.
		const delAll = msg({
			id: 'd2',
			kind: 5,
			sender: 'bbbb',
			tags: [
				['e', 'r1', '', 'bbbb'],
				['k', '7']
			]
		});
		const gone = buildAnnotationIndex([original, reaction('r1'), reaction('r2'), del, delAll]);
		expect(gone.reactionMap.get('orig')?.get('🔥')).toBeUndefined();
	});

	test('rejects edit/delete from a sender who did not author the target', () => {
		const original = msg({ id: 'orig', kind: 9, content: 'hi', sender: 'aaaa' });
		const forgedDelete = msg({
			id: 'd1',
			kind: 5,
			sender: 'bbbb',
			tags: [
				['e', 'orig', '', 'aaaa'],
				['k', '9']
			]
		});
		const index = buildAnnotationIndex([original, forgedDelete]);
		expect(index.deletedIds.has('orig')).toBe(false);
	});

	test('pin set is last-write-wins, any-member, and tracks who/when', () => {
		const original = msg({ id: 'orig', kind: 9, content: 'hi', sender: 'aaaa' });
		const pinByB = msg({
			id: 'p1',
			kind: 1011,
			createdAt: 1,
			cursor: 1,
			sender: 'bbbb', // any member, not the author
			tags: [
				['e', 'orig', '', 'aaaa'],
				['op', 'add']
			]
		});
		const unpinByC = msg({
			id: 'p2',
			kind: 1011,
			createdAt: 2,
			cursor: 2,
			sender: 'cccc',
			tags: [
				['e', 'orig', '', 'aaaa'],
				['op', 'remove']
			]
		});

		const afterPin = buildAnnotationIndex([original, pinByB]);
		expect(afterPin.pinSet.get('orig')?.op).toBe('add');
		expect(afterPin.pinSet.get('orig')?.pinnedBy).toBe('bbbb');

		// Later unpin by a different member wins (no author check).
		const afterUnpin = buildAnnotationIndex([original, pinByB, unpinByC]);
		expect(afterUnpin.pinSet.get('orig')?.op).toBe('remove');
	});
});

describe('resolveMessageOverlay', () => {
	test('agrees with buildAnnotationIndex on authorship, kind tag and delete precedence', () => {
		const author = 'ab'.repeat(32);
		const other = 'cd'.repeat(32);
		const target = msg({
			id: 'm1',
			kind: 9,
			sender: author,
			content: 'original',
			createdAt: 10,
			cursor: 1
		});
		const rows = [
			target,
			msg({
				id: 'e1',
				kind: ChatKinds.Edit,
				sender: author,
				content: 'first edit',
				createdAt: 20,
				cursor: 2,
				tags: [['e', 'm1']]
			}),
			msg({
				id: 'e-forge',
				kind: ChatKinds.Edit,
				sender: other,
				content: 'forged edit',
				createdAt: 25,
				cursor: 3,
				tags: [['e', 'm1']]
			}),
			msg({
				id: 'e2',
				kind: ChatKinds.Edit,
				sender: author,
				content: 'second edit',
				createdAt: 30,
				cursor: 4,
				tags: [['e', 'm1']]
			}),
			msg({
				id: 'd-wrong-k',
				kind: ChatKinds.Deletion,
				sender: author,
				createdAt: 35,
				cursor: 5,
				tags: [
					['e', 'm1'],
					['k', String(ChatKinds.Reaction)]
				]
			}),
			msg({
				id: 'd-other-sender',
				kind: ChatKinds.Deletion,
				sender: other,
				createdAt: 36,
				cursor: 6,
				tags: [
					['e', 'm1'],
					['k', '9']
				]
			})
		];

		for (let end = 1; end <= rows.length; end += 1) {
			const slice = rows.slice(0, end);
			const index = buildAnnotationIndex(slice);
			const overlay = resolveMessageOverlay(target, slice);
			expect(overlay.deleted).toBe(index.deletedIds.has('m1'));
			expect(overlay.edit?.id).toBe(index.editMap.get('m1')?.id);
		}

		const withDelete = [
			...rows,
			msg({
				id: 'd-real',
				kind: ChatKinds.Deletion,
				sender: author,
				createdAt: 40,
				cursor: 7,
				tags: [
					['e', 'm1'],
					['k', '9']
				]
			})
		];
		expect(resolveMessageOverlay(target, withDelete).deleted).toBe(true);
		expect(resolveMessageOverlay(target, withDelete).edit).toBeUndefined();
		expect(buildAnnotationIndex(withDelete).deletedIds.has('m1')).toBe(true);
	});
});
