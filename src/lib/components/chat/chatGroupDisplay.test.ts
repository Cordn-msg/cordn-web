import { describe, it, expect } from 'vitest';
import { nip19 } from 'nostr-tools';
import {
	formatChatMessagePreviewText,
	formatChatNotificationBody,
	formatChatNotificationLine,
	getChatGroupTitlePersonPubkey,
	getGroupActivityAt,
	getChatMessagePreviewText,
	resolveWelcomeInviterLabel,
	nextUnreadGroupId
} from '$lib/components/chat/chatGroupDisplay';
import { clearChatPetname, setChatPetname } from '$lib/services/chatPetnames.svelte';
import { SYSTEM_MESSAGE_KIND } from '$lib/chat/kinds';
import type { StoredChatMessage } from '$lib/services/chatGroupMessages.svelte';
import type { StoredChatGroup } from '$lib/services/chatGroups.svelte';

const ALICE = 'aa'.repeat(32);
const BOB = 'bb'.repeat(32);

function message(overrides: Partial<StoredChatMessage>): StoredChatMessage {
	return {
		cursor: 1,
		createdAt: 1000,
		direction: 'inbound',
		sender: ALICE,
		id: 'evt1',
		kind: 9,
		tags: [],
		content: '',
		...overrides
	};
}

describe('formatChatMessagePreviewText', () => {
	const token = `nostr:${nip19.npubEncode(ALICE)}`;

	it('renders mention tokens as @Name when hints cover the profile', () => {
		expect(formatChatMessagePreviewText(`hey ${token} look`, { [ALICE]: { name: 'alice' } })).toBe(
			'hey @alice look'
		);
	});

	it('falls back to a short npub for unknown profiles', () => {
		const shortNpub = `${nip19.npubEncode(ALICE).slice(0, 12)}…`;
		expect(formatChatMessagePreviewText(`hey ${token}`)).toBe(`hey @${shortNpub}`);
	});

	it('preserves plain text and links', () => {
		expect(formatChatMessagePreviewText('see https://cordn.net now')).toBe(
			'see https://cordn.net now'
		);
	});
});

describe('formatChatNotificationBody', () => {
	it('never falls back to a raw pubkey', () => {
		expect(formatChatNotificationBody(message({ content: 'hi' }))).toBe('hi');
		expect(formatChatNotificationBody(message({ content: '   ' }))).toBe('New message');
	});
});

describe('formatChatNotificationLine', () => {
	const token = `nostr:${nip19.npubEncode(ALICE)}`;
	const hints = { [ALICE]: { name: 'alice' } };

	it('prefixes the sender in a group', () => {
		expect(formatChatNotificationLine(message({ content: 'hey' }), { profileHints: hints })).toBe(
			'alice: hey'
		);
	});

	it('leaves a 1:1 line bare — the title already names the peer', () => {
		expect(
			formatChatNotificationLine(message({ content: 'hey' }), {
				representativePubkey: ALICE,
				profileHints: hints
			})
		).toBe('hey');
	});

	it('never labels an unknown sender with a raw pubkey', () => {
		expect(formatChatNotificationLine(message({ content: 'hi' }))).toBe('hi');
		// Mentions of unknown profiles keep the npub shorthand: no name is knowable.
		expect(formatChatNotificationLine(message({ content: `hey ${token}` }))).toBe(
			`hey @${nip19.npubEncode(ALICE).slice(0, 12)}…`
		);
	});

	it('labels senders and mentions with a local petname', () => {
		setChatPetname(ALICE, 'mom');
		try {
			expect(
				formatChatNotificationLine(message({ content: `hey ${token}` }), {
					profileHints: { [ALICE]: { name: 'alice' } }
				})
			).toBe('mom: hey @mom');
		} finally {
			clearChatPetname(ALICE);
		}
	});
});

describe('getChatGroupTitlePersonPubkey', () => {
	const ME = 'cc'.repeat(32);

	function group(name?: string): StoredChatGroup {
		return { id: 'g1', metadata: name === undefined ? {} : { name } } as StoredChatGroup;
	}

	it('names the single other member of a 1:1', () => {
		expect(
			getChatGroupTitlePersonPubkey({ group: group(), activePubkey: ME, memberPubkeys: [ME, BOB] })
		).toBe(BOB);
		expect(
			getChatGroupTitlePersonPubkey({
				group: group(`:direct_chat:${BOB}`),
				activePubkey: ME,
				memberPubkeys: [ME, BOB]
			})
		).toBe(BOB);
	});

	it('has no single person for an explicit group name or a member summary', () => {
		expect(
			getChatGroupTitlePersonPubkey({
				group: group('Team'),
				activePubkey: ME,
				memberPubkeys: [ME, BOB]
			})
		).toBeUndefined();
		expect(
			getChatGroupTitlePersonPubkey({
				group: group(),
				activePubkey: ME,
				memberPubkeys: [ME, BOB, ALICE]
			})
		).toBeUndefined();
	});
});

describe('getChatMessagePreviewText', () => {
	function imetaTag(mime: string, filename: string, extra: string[] = []) {
		return [
			'imeta',
			'url https://cdn.example/x',
			`m ${mime}`,
			`filename ${filename}`,
			'x deadbeef',
			'n 00ff',
			'v 1',
			...extra
		];
	}

	it('labels media, appending the caption when present', () => {
		const tags = [imetaTag('image/jpeg', 'a.jpg')];
		expect(getChatMessagePreviewText(message({ tags, content: '' }))).toBe('📷 Photo');
		expect(getChatMessagePreviewText(message({ tags, content: '  look\n here ' }))).toBe(
			'📷 Photo: look here'
		);
		expect(
			getChatMessagePreviewText(message({ tags: [imetaTag('application/pdf', 'q3.pdf')] }))
		).toBe('📎 q3.pdf');
		expect(
			getChatMessagePreviewText(
				message({ tags: [imetaTag('audio/webm', 'note.webm', ['duration 1234'])] })
			)
		).toBe('🎤 Voice message');
	});

	it('never lets a duration hint override the MIME type', () => {
		expect(
			getChatMessagePreviewText(
				message({ tags: [imetaTag('video/mp4', 'clip.mp4', ['duration 1234'])] })
			)
		).toBe('🎥 Video');
		expect(
			getChatMessagePreviewText(
				message({ tags: [imetaTag('image/jpeg', 'photo.jpg', ['duration 1234'])] })
			)
		).toBe('📷 Photo');
		expect(getChatMessagePreviewText(message({ tags: [imetaTag('audio/mpeg', 'song.mp3')] }))).toBe(
			'📎 song.mp3'
		);
	});

	it('renders system sentences with name tokens the card pipeline resolves', () => {
		const content = JSON.stringify({ systemKind: 'member-added', committer: ALICE, target: BOB });
		const preview = getChatMessagePreviewText(message({ kind: SYSTEM_MESSAGE_KIND, content }));
		const hints = { [ALICE]: { name: 'alice' }, [BOB]: { name: 'bob' } };
		expect(formatChatMessagePreviewText(preview, hints)).toBe('@alice added @bob to the group');
	});

	it('handles metadata-changed and unknown/corrupt system payloads', () => {
		const base = (payload: string) =>
			getChatMessagePreviewText(message({ kind: SYSTEM_MESSAGE_KIND, content: payload }));
		expect(base(JSON.stringify({ systemKind: 'metadata-changed', committer: ALICE }))).toContain(
			'changed group settings'
		);
		expect(
			base(
				JSON.stringify({
					systemKind: 'metadata-changed',
					committer: ALICE,
					detail: 'the group name'
				})
			)
		).toContain('changed the group name');
		expect(base('{not json')).toBe('');
	});

	it('passes plain text through and collapses whitespace', () => {
		expect(getChatMessagePreviewText(message({ content: 'hi\n  there ' }))).toBe('hi there');
	});
});

describe('getGroupActivityAt', () => {
	it('ignores trailing unknown kinds', () => {
		const group = {
			createdAt: 10,
			messages: [
				message({ cursor: 1, createdAt: 100, kind: 9 }),
				message({ cursor: 2, createdAt: 200, kind: 1014 })
			]
		} as StoredChatGroup;
		expect(getGroupActivityAt(group)).toBe(100);
		group.messages.push(message({ cursor: 3, createdAt: 300, kind: 1014, tags: [['alt', 'x']] }));
		expect(getGroupActivityAt(group)).toBe(300);
	});
});

describe('getChatMessagePreviewText for unknown kinds', () => {
	it('shows the NIP-31 alt summary, never the raw content', () => {
		expect(
			getChatMessagePreviewText(
				message({ kind: 30023, content: '# raw', tags: [['alt', 'Long-form article']] })
			)
		).toBe('Long-form article');
		expect(getChatMessagePreviewText(message({ kind: 1014, content: '{"x":1}' }))).toBe('');
	});
});

describe('resolveWelcomeInviterLabel', () => {
	const CAROL = 'cc'.repeat(32);
	const DAVE = 'dd'.repeat(32);
	const ERIN = 'ee'.repeat(32);

	it('names the single other admin from profile hints, excluding self', () => {
		expect(
			resolveWelcomeInviterLabel({
				preview: { adminPubkeys: [ALICE, BOB], memberPubkeys: [ALICE, BOB] },
				activePubkey: ALICE,
				profileHints: { [BOB]: { name: 'Bob Profile' } }
			})
		).toBe('Invited by Bob Profile');
	});

	it('uses honest "one of" wording for multiple admins with >3 truncation', () => {
		expect(
			resolveWelcomeInviterLabel({
				preview: { adminPubkeys: [BOB, CAROL] },
				activePubkey: ALICE,
				profileHints: { [BOB]: { name: 'Bob' }, [CAROL]: { name: 'Carol' } }
			})
		).toBe('Invited by one of Bob, Carol');

		const five = [BOB, CAROL, DAVE, ERIN, 'ff'.repeat(32)];
		const label = resolveWelcomeInviterLabel({
			preview: { adminPubkeys: five },
			activePubkey: ALICE,
			profileHints: {
				[BOB]: { name: 'B1' },
				[CAROL]: { name: 'C2' },
				[DAVE]: { name: 'D3' }
			}
		});
		expect(label).toMatch(/^Invited by one of B1, C2, D3/);
		expect(label).toContain('…');
	});

	it('falls back to non-self members only for small (egalitarian) groups', () => {
		const small = resolveWelcomeInviterLabel({
			preview: { memberPubkeys: [ALICE, BOB] },
			activePubkey: ALICE,
			profileHints: { [BOB]: { name: 'Bob' } }
		});
		expect(small).toBe('Invited by Bob');

		const large = resolveWelcomeInviterLabel({
			preview: { memberPubkeys: [ALICE, BOB, CAROL, DAVE, ERIN] },
			activePubkey: ALICE
		});
		expect(large).toBeUndefined();
	});

	it('prefers a local petname over the inviter profile name and cleans up', () => {
		setChatPetname(BOB, 'Pet Bobby');
		try {
			expect(
				resolveWelcomeInviterLabel({
					preview: { adminPubkeys: [BOB] },
					activePubkey: ALICE,
					profileHints: { [BOB]: { name: 'Bob Profile' } }
				})
			).toBe('Invited by Pet Bobby');
		} finally {
			clearChatPetname(BOB);
		}
	});
});

describe('nextUnreadGroupId', () => {
	it('cycles in order after lastJumpedId and wraps', () => {
		const ids = ['a', 'b', 'c'];
		expect(nextUnreadGroupId(ids, undefined)).toBe('a');
		expect(nextUnreadGroupId(ids, 'a')).toBe('b');
		expect(nextUnreadGroupId(ids, 'c')).toBe('a');
		expect(nextUnreadGroupId(ids, 'read-now')).toBe('a');
		expect(nextUnreadGroupId([], 'a')).toBeUndefined();
	});
});
