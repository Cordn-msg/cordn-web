import { nip19 } from 'nostr-tools';
import type { StoredChatGroup } from '$lib/services/chatGroups.svelte';
import type {
	StoredChatMessage,
	StoredChatSystemMessageData
} from '$lib/services/chatGroupMessages.svelte';
import {
	ChatKinds,
	SYSTEM_MESSAGE_KIND,
	getAltText,
	isKnownKind,
	isShownMessage
} from '$lib/chat/kinds';
import { findImetaTag, type MediaReference } from '$lib/services/chatMediaCipher';
import { parseChatProfileMentions } from '$lib/services/chatMentions';
import { normalizePubKey, samePubKey } from '$lib/utils';
import { profileDisplayLabel, profileDisplayName } from '$lib/utils/profileName';
import type { ProfileContent } from 'applesauce-core/helpers';

export type ChatGroupProfileHints = Record<string, ProfileContent>;

const DIRECT_CHAT_NAME_PREFIX = ':direct_chat:';

/** Hint-based display name: petname → profile fields → short npub (one policy,
 *  shared with every component-level resolver). */
export function getProfileDisplayName(
	pubkey: string,
	profileHints?: ChatGroupProfileHints
): string {
	return (
		profileDisplayName(profileHints?.[pubkey], pubkey) ??
		`${nip19.npubEncode(pubkey).slice(0, 12)}…`
	);
}

/** "Invited by X" line for a Welcome card when the preview names who could
 *  invite (its admins, or non-self members of a small egalitarian group). */
export function resolveWelcomeInviterLabel(input: {
	preview?: { adminPubkeys?: string[]; memberPubkeys?: string[] };
	activePubkey?: string;
	profileHints?: ChatGroupProfileHints;
}): string | undefined {
	const self = input.activePubkey ? normalizePubKey(input.activePubkey) : '';
	const others = (pubkeys?: string[]): string[] => [
		...new Set(
			(pubkeys ?? [])
				.map((pk) => normalizePubKey(pk))
				.filter((pk): pk is string => Boolean(pk) && pk !== self)
		)
	];
	let inviters = others(input.preview?.adminPubkeys);
	if (inviters.length === 0 && (input.preview?.memberPubkeys?.length ?? 0) <= 4) {
		inviters = others(input.preview?.memberPubkeys);
	}
	if (inviters.length === 0) return undefined;
	const names = inviters.map((pk) => getProfileDisplayName(pk, input.profileHints));
	if (names.length === 1) return `Invited by ${names[0]}`;
	const shown = names.slice(0, 3).join(', ');
	return `Invited by one of ${shown}${names.length > 3 ? ', …' : ''}`;
}

/** Next unread group id in visible feed order after `lastJumpedId` (wrapping;
 *  starts at the first when `lastJumpedId` is unset or no longer unread). */
export function nextUnreadGroupId(
	orderedIds: readonly string[],
	lastJumpedId?: string
): string | undefined {
	if (orderedIds.length === 0) return undefined;
	const lastIndex = lastJumpedId ? orderedIds.indexOf(lastJumpedId) : -1;
	return orderedIds[(lastIndex + 1) % orderedIds.length];
}

/**
 * Plain-text rendering of a message body for previews and notification
 * bodies: `nostr:` mention tokens become `@Name`, mirroring how bubbles render
 * them, with `getProfileDisplayName`'s short-npub fallback for profiles the
 * hints don't cover.
 */
export function formatChatMessagePreviewText(
	content: string,
	profileHints?: ChatGroupProfileHints
): string {
	return parseChatProfileMentions(content)
		.map((part) =>
			part.type === 'profile' ? `@${getProfileDisplayName(part.pubkey, profileHints)}` : part.text
		)
		.join('');
}

/** Latest time anything showable happened: silent messages (another client's
 *  control traffic) never move a group up the list. */
export function getGroupActivityAt(group: StoredChatGroup): number {
	const latest = group.messages.findLast((message) => isShownMessage(message));
	return Math.max(group.createdAt, latest?.createdAt ?? 0);
}

/** One-line preview for a message on group cards and in notification bodies.
 *  Media renders as a labeled placeholder (plus its caption) and system
 *  messages as their human sentence — name slots are `nostr:` mention tokens,
 *  so the existing `formatChatMessagePreviewText` call sites resolve them to
 *  profile names. Plain text passes through; `''` when nothing is showable. */
export function getChatMessagePreviewText(message: StoredChatMessage): string {
	const body = message.content?.replace(/\s+/g, ' ').trim() ?? '';
	if (message.kind === SYSTEM_MESSAGE_KIND) {
		return getSystemMessagePreviewText(message.content);
	}
	if (message.kind === ChatKinds.Call) {
		return message.tags.find((tag) => tag[0] === 'alt')?.[1] || '📞 Call';
	}
	if (message.kind === ChatKinds.Poll) {
		return `📊 Poll: ${body}`;
	}
	if (message.kind === ChatKinds.PollResponse) {
		return '🗳️ Voted';
	}
	if (message.kind === ChatKinds.CalendarDate || message.kind === ChatKinds.CalendarTime) {
		// The title lives in tags; `content` is the (optional) description.
		const title = message.tags.find((tag) => tag[0] === 'title')?.[1]?.trim();
		return `📅 ${title || body || 'Calendar event'}`;
	}
	if (message.kind === ChatKinds.CalendarRsvp) {
		return `📅 RSVP: ${body || 'Responded'}`;
	}
	if (!isKnownKind(message.kind)) {
		// An unknown kind shows only its NIP-31 summary: `content` may not be text.
		return getAltText(message.tags) ?? '';
	}
	const media = findImetaTag(message.tags ?? []);
	if (!media) return body;
	const label = getMediaPreviewLabel(media);
	return body ? `${label}: ${body}` : label;
}

export function formatChatNotificationBody(
	message: StoredChatMessage,
	profileHints: ChatGroupProfileHints = {}
): string {
	// Same mention-token rendering as group-card previews (media labels and
	// system sentences included). Shared with the background preview path so a
	// notification reads identically whether it was built live or from a clone.
	const trimmed = formatChatMessagePreviewText(
		getChatMessagePreviewText(message),
		profileHints
	).trim();
	return trimmed || 'New message';
}

export interface ChatNotificationLineContext {
	/** The single other member of a 1:1 chat — their message needs no sender prefix. */
	representativePubkey?: string;
	profileHints?: ChatGroupProfileHints;
}

/**
 * One notification line: `Name: text` in a group, bare text in a 1:1 chat, and
 * bare text when the sender has no known name (a petname or a profile label).
 * Never announces a raw pubkey — that was why sender labels were dropped once
 * before. Both notification builders (live and background clone) use this, so
 * the shade reads the same whichever built it.
 */
export function formatChatNotificationLine(
	message: StoredChatMessage,
	context: ChatNotificationLineContext = {}
): string {
	const text = formatChatNotificationBody(message, context.profileHints);
	if (context.representativePubkey && samePubKey(message.sender, context.representativePubkey)) {
		return text;
	}
	const sender = profileDisplayLabel(context.profileHints?.[message.sender], message.sender);
	return sender ? `${sender}: ${text}` : text;
}

/** Sender-only notification line: who wrote stays, what they wrote does not. */
export function formatChatNotificationSenderLine(
	message: StoredChatMessage,
	context: ChatNotificationLineContext = {}
): string {
	const sender = profileDisplayLabel(context.profileHints?.[message.sender], message.sender);
	return sender ? `${sender}: New message` : 'New message';
}

function getMediaPreviewLabel(media: MediaReference): string {
	// MIME owns the media type: `duration` is valid metadata for video and audio.
	if (media.mime.startsWith('image/')) return '📷 Photo';
	if (media.mime.startsWith('video/')) return '🎥 Video';
	if (media.mime.startsWith('audio/') && media.durationMs !== undefined) {
		return '🎤 Voice message';
	}
	return `📎 ${media.filename}`;
}

// Mirrors the sentence templates in ChatMessageItem's system markers.
function getSystemMessagePreviewText(content: string): string {
	let data: StoredChatSystemMessageData;
	try {
		data = JSON.parse(content) as StoredChatSystemMessageData;
	} catch {
		return '';
	}
	const committer = nameToken(data.committer);
	if (data.systemKind === 'member-added') {
		return `${committer} added ${nameToken(data.target)} to the group`;
	}
	if (data.systemKind === 'member-removed') {
		return `${committer} removed ${nameToken(data.target)} from the group`;
	}
	if (data.systemKind === 'member-readded') {
		return `${committer} re-added ${nameToken(data.target)} to the group`;
	}
	if (data.systemKind === 'metadata-changed') {
		return `${committer} changed ${data.detail ?? 'group settings'}`;
	}
	if (data.systemKind === 'commit-lost') {
		return data.detail ?? 'A change did not go through';
	}
	return '';
}

function nameToken(pubkey?: string): string {
	if (!pubkey) return 'Someone';
	try {
		return `nostr:${nip19.npubEncode(pubkey)}`;
	} catch {
		return 'Someone';
	}
}

export function getDirectChatTargetPubkey(group: StoredChatGroup) {
	const name = group.metadata?.name ?? '';
	if (name.startsWith(DIRECT_CHAT_NAME_PREFIX)) {
		const targetPubkey = normalizePubKey(name.slice(DIRECT_CHAT_NAME_PREFIX.length));
		if (targetPubkey) return targetPubkey;
	}

	return '';
}

function dedupeOtherMemberPubkeys(memberPubkeys: string[], activePubkey: string): string[] {
	const normalizedActive = activePubkey ? normalizePubKey(activePubkey) : '';
	return [
		...new Set(
			memberPubkeys
				.map((pubkey) => normalizePubKey(pubkey))
				.filter((pubkey) => pubkey && pubkey !== normalizedActive)
		)
	];
}

function resolveMemberDisplayName(
	memberPubkeys: string[],
	activePubkey: string,
	profileHints?: ChatGroupProfileHints
): string | undefined {
	const otherMemberPubkeys = dedupeOtherMemberPubkeys(memberPubkeys, activePubkey);

	if (otherMemberPubkeys.length === 1) {
		return getProfileDisplayName(otherMemberPubkeys[0], profileHints);
	}

	if (otherMemberPubkeys.length > 1) {
		const visibleNames = otherMemberPubkeys
			.slice(0, 1)
			.map((pubkey) => getProfileDisplayName(pubkey, profileHints));
		const remainingCount = otherMemberPubkeys.length - visibleNames.length;
		return remainingCount > 0
			? `${visibleNames.join(', ')} +${remainingCount}`
			: visibleNames.join(', ');
	}

	return undefined;
}

/**
 * The pubkey whose name the title shows — the single other member of a 1:1, or
 * the explicit direct-chat target — or undefined when the title is an explicit
 * group name, a member summary ("Alice +2"), or the fallback id. Mirrors the
 * precedence in `getChatGroupDisplayTitle`; used to mark a petnamed title.
 */
export function getChatGroupTitlePersonPubkey(input: {
	group: StoredChatGroup;
	activePubkey?: string;
	memberPubkeys?: string[];
}): string | undefined {
	const explicitName = input.group.metadata?.name?.trim() ?? '';
	if (explicitName && !explicitName.startsWith(DIRECT_CHAT_NAME_PREFIX)) return undefined;
	const others = dedupeOtherMemberPubkeys(input.memberPubkeys ?? [], input.activePubkey ?? '');
	if (others.length === 1) return others[0];
	if (others.length > 1) return undefined;
	return getDirectChatTargetPubkey(input.group) || undefined;
}

export function getChatGroupDisplayTitle(input: {
	group: StoredChatGroup;
	activePubkey?: string;
	profileHints?: ChatGroupProfileHints;
	memberPubkeys?: string[];
}) {
	const explicitName = input.group.metadata?.name?.trim() ?? '';
	if (explicitName && !explicitName.startsWith(DIRECT_CHAT_NAME_PREFIX)) return explicitName;

	const memberName = resolveMemberDisplayName(
		input.memberPubkeys ?? [],
		input.activePubkey ?? '',
		input.profileHints
	);
	if (memberName) return memberName;

	const targetPubkey = getDirectChatTargetPubkey(input.group);
	if (targetPubkey) {
		return getProfileDisplayName(targetPubkey, input.profileHints);
	}

	return input.group.id || 'Unnamed chat';
}

export function resolveWelcomeDisplayName(input: {
	welcomeName: string;
	profileHints?: ChatGroupProfileHints;
	memberPubkeys?: string[];
	activePubkey?: string;
}): string {
	const targetPubkey = getDirectChatTargetPubkeyFromWelcome(input.welcomeName);
	if (targetPubkey) {
		return getProfileDisplayName(targetPubkey, input.profileHints);
	}
	if (input.welcomeName) return input.welcomeName;

	const memberName = resolveMemberDisplayName(
		input.memberPubkeys ?? [],
		input.activePubkey ?? '',
		input.profileHints
	);
	if (memberName) return memberName;

	return 'New conversation';
}

export function getDirectChatTargetPubkeyFromWelcome(welcomeName: string): string {
	if (welcomeName.startsWith(DIRECT_CHAT_NAME_PREFIX)) {
		const pubkey = welcomeName.slice(DIRECT_CHAT_NAME_PREFIX.length);
		return normalizePubKey(pubkey) ?? '';
	}
	return '';
}

const emojiIconCache = new Map<string, string>();

function emojiToNotificationIcon(emoji: string): string {
	const cached = emojiIconCache.get(emoji);
	if (cached) return cached;

	const canvas = document.createElement('canvas');
	canvas.width = 64;
	canvas.height = 64;
	const ctx = canvas.getContext('2d')!;
	ctx.font = '48px serif';
	ctx.textAlign = 'center';
	ctx.textBaseline = 'middle';
	ctx.fillText(emoji, 32, 32);
	const dataUrl = canvas.toDataURL('image/png');
	emojiIconCache.set(emoji, dataUrl);
	return dataUrl;
}

/**
 * Returns the single member pubkey that represents a 1:1 conversation (the
 * explicit direct-chat target, or the one other member), or `undefined` for
 * group conversations. Mirrors the single-avatar selection rule used by
 * `ChatGroupAvatar.svelte`.
 */
export function getRepresentativeMemberPubkey(
	group: StoredChatGroup,
	ctx: { activePubkey?: string; memberPubkeys?: string[] } = {}
): string | undefined {
	const direct = getDirectChatTargetPubkey(group);
	if (direct) return direct;
	const others = dedupeOtherMemberPubkeys(ctx.memberPubkeys ?? [], ctx.activePubkey ?? '');
	return others.length === 1 ? others[0] : undefined;
}

export interface ChatGroupNotificationIconContext {
	activePubkey?: string;
	memberPubkeys?: string[];
	profileHints?: ChatGroupProfileHints;
}

export type ChatGroupNotificationIconSource =
	{ kind: 'emoji'; emoji: string; key: string } | { kind: 'image'; url: string; key: string };

/**
 * Resolves a chat group's notification icon source without rasterizing it.
 *
 * Precedence matches `ChatGroupAvatar.svelte`: explicit group image → emoji
 * icon → (for 1:1 chats) the other member's profile picture. The stable `key`
 * identifies the source (emoji text or image URL) for change detection without
 * paying for an emoji canvas render.
 */
export function getChatGroupNotificationIconSource(
	group: StoredChatGroup,
	ctx: ChatGroupNotificationIconContext = {}
): ChatGroupNotificationIconSource | undefined {
	if (group.metadata?.imageUrl) {
		return { kind: 'image', url: group.metadata.imageUrl, key: `img:${group.metadata.imageUrl}` };
	}
	if (group.metadata?.icon) {
		return { kind: 'emoji', emoji: group.metadata.icon, key: `emoji:${group.metadata.icon}` };
	}
	const representative = getRepresentativeMemberPubkey(group, ctx);
	const picture = representative ? ctx.profileHints?.[representative]?.picture : undefined;
	return picture ? { kind: 'image', url: picture, key: `img:${picture}` } : undefined;
}

/**
 * Resolves the image URL/data-URL to display as a chat group's notification icon.
 * Returns `undefined` when no suitable image is available so callers can fall
 * back to the default favicon.
 */
export function getChatGroupNotificationIcon(
	group: StoredChatGroup,
	ctx: ChatGroupNotificationIconContext = {}
): string | undefined {
	const source = getChatGroupNotificationIconSource(group, ctx);
	if (!source) return undefined;
	return source.kind === 'emoji' ? emojiToNotificationIcon(source.emoji) : source.url;
}

const NOTIFICATION_ICON_LOAD_TIMEOUT_MS = 10_000;

function loadImageEl(src: string): Promise<HTMLImageElement> {
	return new Promise((resolve, reject) => {
		const img = new Image();
		img.crossOrigin = 'anonymous';
		const timer = setTimeout(() => {
			img.onload = null;
			img.onerror = null;
			reject(new Error('image load timed out'));
		}, NOTIFICATION_ICON_LOAD_TIMEOUT_MS);
		img.onload = () => {
			clearTimeout(timer);
			resolve(img);
		};
		img.onerror = () => {
			clearTimeout(timer);
			reject(new Error('image load failed'));
		};
		img.src = src;
	});
}

function rasterizePngBase64(img: HTMLImageElement, size: number): string {
	const canvas = document.createElement('canvas');
	canvas.width = size;
	canvas.height = size;
	const ctx = canvas.getContext('2d')!;
	// Cover-fit the source into the square (Android masks largeIcon to a circle automatically).
	const sw = img.naturalWidth || size;
	const sh = img.naturalHeight || size;
	const scale = Math.max(size / sw, size / sh);
	const dw = sw * scale;
	const dh = sh * scale;
	ctx.drawImage(img, (size - dw) / 2, (size - dh) / 2, dw, dh);
	return canvas.toDataURL('image/png').slice('data:image/png;base64,'.length);
}

/** Rasterize a resolved icon source URL/data-URL to PNG base64 bytes. */
export async function renderNotificationIconFromSrc(
	src: string | undefined
): Promise<string | null> {
	if (!src) return null;
	try {
		return rasterizePngBase64(await loadImageEl(src), 96);
	} catch {
		return null;
	}
}
