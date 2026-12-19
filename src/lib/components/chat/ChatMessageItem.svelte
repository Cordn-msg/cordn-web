<script lang="ts" module>
	let sharedSavedReactions = $state<string[] | null>(null);
</script>

<script lang="ts">
	import { Button } from '$lib/components/ui/button';
	import * as Sheet from '$lib/components/ui/sheet';
	import {
		DropdownMenuRoot,
		DropdownMenuContent,
		DropdownMenuItem,
		DropdownMenuTrigger
	} from '$lib/components/ui/dropdown-menu';
	import { Input } from '$lib/components/ui/input';
	import {
		Tooltip,
		TooltipContent,
		TooltipProvider,
		TooltipTrigger
	} from '$lib/components/ui/tooltip';
	import ProfileCard from '$lib/components/ProfileCard.svelte';
	import PetnameMark from '$lib/components/PetnameMark.svelte';
	import BotMark from '$lib/components/BotMark.svelte';
	import Avatar from '$lib/components/Avatar.svelte';
	import CustomEmoji from './CustomEmoji.svelte';
	import EmojiPicker from './EmojiPicker.svelte';
	import { emojiMapFromTags, nameOfWholeShortcode, type EmojiDisplay } from '$lib/chat/emoji';
	import { packEmojiByName } from '$lib/services/chatEmojiPacks.svelte';
	import { useProfile } from '$lib/services/useProfile.svelte';
	import { ensureProfileLoaded } from '$lib/queries/chatProfileQueries';
	import * as Marker from '$lib/components/ui/marker/index.js';
	import MarkerName from './MarkerName.svelte';
	import { formatChatDayLabel } from './chatDayLabel';
	import { profileDisplayName } from '$lib/utils/profileName';
	import { nip19 } from 'nostr-tools';
	import CalendarDays from '@lucide/svelte/icons/calendar-days';
	import Check from '@lucide/svelte/icons/check';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import ChevronUp from '@lucide/svelte/icons/chevron-up';
	import Eye from '@lucide/svelte/icons/eye';
	import Clock from '@lucide/svelte/icons/clock';
	import Copy from '@lucide/svelte/icons/copy';
	import Download from '@lucide/svelte/icons/download';
	import CornerUpLeft from '@lucide/svelte/icons/corner-up-left';
	import Trash2 from '@lucide/svelte/icons/trash-2';
	import Ellipsis from '@lucide/svelte/icons/ellipsis';
	import Info from '@lucide/svelte/icons/info';
	import Pencil from '@lucide/svelte/icons/pencil';
	import SmilePlus from '@lucide/svelte/icons/smile-plus';
	import Smile from '@lucide/svelte/icons/smile';
	import Pin from '@lucide/svelte/icons/pin';
	import X from '@lucide/svelte/icons/x';
	import Plus from '@lucide/svelte/icons/plus';
	import { cn, copyToClipboard, downloadObjectUrl } from '$lib/utils';
	import { openMessageLink } from '$lib/utils/groupShareLink';
	import { resolve } from '$app/paths';
	import type { ChatMessage } from './chat.types';
	import ChatInlineBody from '$lib/chat/ChatInlineBody.svelte';
	import { ChatKinds } from '$lib/chat/kinds';
	import { isCalendarEventKind } from '$lib/chat/calendar';
	import ChatMessageMedia from './ChatMessageMedia.svelte';
	import { peekMessageMedia, resolveMessageMedia } from '$lib/services/chatMediaStorage.svelte';
	import {
		MESSAGE_LINK_WRAP_CLASS,
		MESSAGE_PART_CONTAINER_CLASS,
		MESSAGE_TEXT_WRAP_CLASS
	} from '$lib/chat/messageTextClasses';
	import {
		getCachedChatMessageParts,
		loadCustomChatReactions,
		saveCustomChatReactions
	} from './chatMessageRenderCache';

	const REACTIONS = ['👍', '❤️', '😂', '😮', '🎉', '🔥'] as const;

	let {
		message,
		groupId = '',
		showAuthor = true,
		showAvatar = true,
		showDayLabel = false,
		dayEventCount = 0,
		showUnreadMarker = false,
		onReply = () => {},
		onReact = () => Promise.resolve(),
		onUnreact = () => Promise.resolve(),
		onEdit = () => {},
		onEditEvent = () => {},
		onCancelEvent = () => {},
		onDelete = () => Promise.resolve(),
		onRetrySend = () => {},
		onSendWithoutEmoji = () => {},
		onNavigateToMessage = () => {},
		onOpenRich = () => {},
		onPin = () => {},
		onVote = () => Promise.resolve(false),
		highlighted = false
	}: {
		message: ChatMessage;
		groupId?: string;
		showAuthor?: boolean;
		showAvatar?: boolean;
		showDayLabel?: boolean;
		/** Active calendar events on this row's day (0 = no hint). */
		dayEventCount?: number;
		/** Render the "New messages" divider above this row — set on the message
		 *  the chat was opened at (first unread), anchored to the open session like
		 *  Telegram/WhatsApp: it disappears on the next open once read to the end. */
		showUnreadMarker?: boolean;
		onReply?: (message: ChatMessage) => void;
		onReact?: (message: ChatMessage, reaction: string) => void | Promise<void>;
		onUnreact?: (message: ChatMessage, reaction: string) => void | Promise<void>;
		onEdit?: (message: ChatMessage) => void;
		/** Open the calendar event composer for an own event (same `d`). */
		onEditEvent?: (message: ChatMessage) => void;
		onCancelEvent?: (message: ChatMessage) => void | Promise<void>;
		onDelete?: (message: ChatMessage) => void | Promise<void>;
		onRetrySend?: (message: ChatMessage) => void | Promise<void>;
		/** A send held back only by its custom emoji: send the text without them. */
		onSendWithoutEmoji?: (message: ChatMessage) => void | Promise<void>;
		onNavigateToMessage?: (messageId: string) => void;
		onOpenRich?: (eventId: string) => void;
		onPin?: (message: ChatMessage) => void;
		/** Cast a poll vote (kind 1018): complete selection of option ids. */
		onVote?: (message: ChatMessage, optionIds: string[]) => void | Promise<boolean>;
		highlighted?: boolean;
	} = $props();
	let reactionMenuOpen = $state(false);
	let reactionGroupOpen = $state(false);
	let actionsMenuOpen = $state(false);
	let reactionEmojiPickerOpen = $state(false);
	let customReaction = $state('');
	let interactionControlsActive = $state(false);
	let mobileSheetOpen = $state(false);
	let isHolding = $state(false);
	let holdTimer: ReturnType<typeof setTimeout> | null = null;
	let coarsePointerActive = false;
	let gestureActive = false;
	let touchStartX = 0;
	let touchStartY = 0;
	let swipeOffset = $state(0);
	let isDragging = $state(false);

	const SWIPE_REPLY_THRESHOLD = 56;
	const SWIPE_MAX_OFFSET = 72;
	const GESTURE_MOVE_TOLERANCE = 10;
	const LONG_PRESS_MS = 400;

	const isOwn = $derived(message.isOwn ?? false);
	// A queued/sending/failed bubble has no event yet — an edit or a reaction
	// would target an event id that doesn't exist and silently no-op (no chip
	// could ever land), so those actions must not appear. Confirmed rows carry
	// 'sent' (or nothing when inbound).
	const isStoredEvent = $derived(
		message.deliveryState === undefined || message.deliveryState === 'sent'
	);
	const savedReactions = $derived(sharedSavedReactions ?? []);
	const availableReactions = $derived.by(() => [...REACTIONS, ...savedReactions]);
	const shouldMountInteractionControls = $derived(
		interactionControlsActive || reactionMenuOpen || actionsMenuOpen || reactionEmojiPickerOpen
	);
	const replySwipeDirection = $derived(isOwn ? -1 : 1);
	const replySwipeProgress = $derived(Math.min(Math.abs(swipeOffset) / SWIPE_REPLY_THRESHOLD, 1));
	const replySwipeActive = $derived(Math.abs(swipeOffset) >= SWIPE_REPLY_THRESHOLD);
	const swipeTransform = $derived(swipeOffset ? `translateX(${swipeOffset}px)` : 'translateX(0px)');
	const replyIndicatorSideClass = $derived(isOwn ? 'right-full mr-2' : 'left-full ml-2');
	const isSystemMessage = $derived(Boolean(message.systemKind));
	const systemMessageIcon = $derived.by(() => {
		switch (message.systemKind) {
			case 'member-added':
				return Plus;
			case 'member-removed':
				return X;
			case 'metadata-changed':
				return Pencil;
			case 'reaction':
				return SmilePlus;
			default:
				return Info;
		}
	});
	function getDeliveryStateLabel() {
		if (message.deliveryState === 'queued') return 'Queued — will send when back online';
		if (message.deliveryState === 'sending') return 'Sending';
		if (message.deliveryState === 'sent') return 'Sent';
		if (message.deliveryState === 'error') return 'Failed';
		return '';
	}
	const bubbleClass = $derived.by(
		() =>
			`min-w-0 max-w-full overflow-hidden rounded-3xl border px-3 py-2.5 text-sm leading-6 shadow-sm transition-all sm:px-4 sm:py-3 sm:leading-7 ${
				isOwn
					? message.deliveryState === 'error'
						? 'border-destructive/40 bg-primary text-primary-foreground'
						: 'border-primary bg-primary text-primary-foreground'
					: 'border-border bg-card'
			} ${highlighted ? 'border-amber-400 bg-amber-50/70 ring-4 ring-amber-300/35 shadow-xl scale-[1.015] animate-pulse' : ''}`
	);
	const profileState = useProfile(() => message.author);
	const profile = $derived(profileState.current);
	// System-message name lookups (committer/target) — local truncating chips instead of
	// ProfileCard's inline mode: the system sentence needs text-xs prose flow and one-line
	// truncating names, while ProfileCard inline hardcodes text-sm and word-wrapping names
	// (the "long names break the row" bug). Fetch pattern mirrors ProfileCard.
	const systemCommitterProfile = useProfile(() => message.systemCommitter ?? '');
	const systemTargetProfile = useProfile(() => message.systemTarget ?? '');

	const systemCommitterName = $derived(
		profileDisplayName(systemCommitterProfile.current, message.systemCommitter)
	);
	const systemTargetName = $derived(
		profileDisplayName(systemTargetProfile.current, message.systemTarget)
	);

	$effect(() => {
		if (message.systemCommitter && !systemCommitterProfile.current)
			ensureProfileLoaded(message.systemCommitter);
		if (message.systemTarget && !systemTargetProfile.current)
			ensureProfileLoaded(message.systemTarget);
	});
	const authorNpub = $derived(nip19.npubEncode(message.author));
	const authorHref = $derived(resolve('/p/[identifier]', { identifier: authorNpub }));
	const displayName = $derived(profileDisplayName(profile, message.author) ?? authorNpub);
	const replyParts = $derived.by(() =>
		message.replyTo
			? getCachedChatMessageParts(
					message.replyTo.id,
					message.replyTo.text,
					emojiMapFromTags(message.replyTo.tags ?? [])
				)
			: []
	);

	$effect(() => {
		if (sharedSavedReactions === null) {
			sharedSavedReactions = loadCustomChatReactions();
		}
	});

	function normalizeCustomReaction(value: string) {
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

	const localPackEmoji = $derived(packEmojiByName());

	function localReactionDisplay(value: string): EmojiDisplay | undefined {
		const name = nameOfWholeShortcode(value);
		if (!name) return undefined;
		const emoji = localPackEmoji.get(name);
		return emoji ? { name: emoji.name, url: emoji.url } : undefined;
	}

	function reactionDisplay(
		emoji: string,
		views: ChatMessage['reactionEmojiViews']
	): { display: EmojiDisplay; mediaKeyBase64?: string } | undefined {
		return views?.[emoji];
	}

	function persistCustomReaction(reaction: string) {
		if (REACTIONS.includes(reaction as (typeof REACTIONS)[number])) return;
		if (savedReactions.includes(reaction)) return;
		sharedSavedReactions = [...savedReactions, reaction];
		saveCustomChatReactions(sharedSavedReactions);
	}

	function activateInteractionControls() {
		interactionControlsActive = true;
	}

	function maybeDeactivateInteractionControls() {
		if (reactionMenuOpen || actionsMenuOpen || reactionEmojiPickerOpen) return;
		interactionControlsActive = false;
	}

	// Every action lands through one of three surfaces (dropdowns auto-close on
	// select, the sheet does not) — one dismiss helper keeps them in lockstep.
	function dismissActionSurfaces() {
		actionsMenuOpen = false;
		mobileSheetOpen = false;
	}

	function openReactionEmojiPicker() {
		reactionMenuOpen = false;
		actionsMenuOpen = false;
		mobileSheetOpen = false;
		reactionEmojiPickerOpen = true;
	}

	// Tapping your own emoji removes it (WhatsApp/Signal deselect convention)
	// instead of re-sending a duplicate kind-7.
	function toggleReaction(reaction: string) {
		return message.reactions?.some((entry) => entry.emoji === reaction && entry.reactedByMe)
			? onUnreact(message, reaction)
			: onReact(message, reaction);
	}

	async function chooseReaction(reaction: string) {
		await toggleReaction(reaction);
		dismissActionSurfaces();
	}

	function handleReplyAction() {
		if (message.deleted) return;
		dismissActionSurfaces();
		onReply(message);
	}

	async function handleCustomReaction() {
		if (message.deleted) return;

		const reaction = normalizeCustomReaction(customReaction);
		if (!reaction) return;
		persistCustomReaction(reaction);
		await toggleReaction(reaction);
		customReaction = '';
		reactionMenuOpen = false;
		dismissActionSurfaces();
	}

	function startEditing() {
		if (!isOwn || message.deleted) return;
		dismissActionSurfaces();
		onEdit(message);
	}

	function editEvent() {
		if (!isOwn || message.deleted) return;
		dismissActionSurfaces();
		onEditEvent(message);
	}

	function cancelEvent() {
		if (!isOwn || message.deleted) return;
		dismissActionSurfaces();
		void onCancelEvent(message);
	}

	function handleReactionMenuOpenChange(open: boolean) {
		reactionMenuOpen = open;
		if (!open) customReaction = '';
	}

	function handleActionsMenuOpenChange(open: boolean) {
		actionsMenuOpen = open;
		if (!open) {
			reactionMenuOpen = false;
			customReaction = '';
		}
	}

	function openRich() {
		dismissActionSurfaces();
		onOpenRich(message.eventId);
	}

	async function handleCopyMessage() {
		if (message.deleted) return;
		dismissActionSurfaces();
		await copyToClipboard(message.text);
	}

	const hasDownloadableMedia = $derived(
		Boolean(message.media || (message.tags && peekMessageMedia(message.tags)))
	);

	async function handleDownloadMedia() {
		dismissActionSurfaces();
		// Optimistic (still uploading): fall back to the local preview if present.
		if (message.media) {
			if (message.media.previewUrl)
				downloadObjectUrl(message.media.previewUrl, message.media.filename);
			return;
		}
		if (!message.tags || !message.mediaKeyBase64) return;
		const resolved = await resolveMessageMedia({
			messageId: message.eventId,
			tags: message.tags,
			mediaKeyBase64: message.mediaKeyBase64
		});
		if (resolved) downloadObjectUrl(resolved.url, resolved.filename);
	}

	async function deleteMessage() {
		if (!isOwn || message.deleted) return;
		dismissActionSurfaces();
		await onDelete(message);
	}

	function handlePinAction() {
		if (message.deleted) return;
		dismissActionSurfaces();
		onPin(message);
	}

	function getReactionLabel(reaction: NonNullable<ChatMessage['reactions']>[number]) {
		if (!reaction.reactors.length) return 'Toggle reaction';
		return reaction.reactors.join('\n');
	}

	function resetGesture() {
		cancelHoldTimer();
		gestureActive = false;
		isDragging = false;
		swipeOffset = 0;
	}

	// Long-press opens the mobile action sheet (WhatsApp/Telegram convention);
	// any movement beyond the gesture tolerance cancels it so scrolling stays pure.
	function startHoldTimer() {
		cancelHoldTimer();
		isHolding = true;
		holdTimer = setTimeout(() => {
			holdTimer = null;
			isHolding = false;
			swipeOffset = 0;
			mobileSheetOpen = true;
			navigator.vibrate?.(10);
		}, LONG_PRESS_MS);
	}

	function cancelHoldTimer() {
		if (holdTimer) {
			clearTimeout(holdTimer);
			holdTimer = null;
		}
		isHolding = false;
	}

	function isCoarsePointer(event: PointerEvent) {
		return event.pointerType === 'touch' || event.pointerType === 'pen';
	}

	function handleBubblePointerDown(event: PointerEvent) {
		coarsePointerActive = event.pointerType !== 'mouse';
		if (!isCoarsePointer(event)) return;
		if (event.button !== 0) return;
		// Media controls own their gestures: Chromium delivers video-control
		// taps/drags (play/pause, scrubbing) as pointer events on the <video>,
		// and they must not start the long-press sheet or the swipe-to-reply.
		if (event.target instanceof Element && event.target.closest('video, audio')) return;

		touchStartX = event.clientX;
		touchStartY = event.clientY;
		swipeOffset = 0;
		isDragging = false;
		gestureActive = true;
		startHoldTimer();
	}

	function handleBubblePointerMove(event: PointerEvent) {
		if (!isCoarsePointer(event) || !gestureActive) return;
		const deltaX = event.clientX - touchStartX;
		const deltaY = event.clientY - touchStartY;
		const horizontalDistance = Math.abs(deltaX);
		const verticalDistance = Math.abs(deltaY);

		if (verticalDistance > horizontalDistance && verticalDistance > GESTURE_MOVE_TOLERANCE) {
			resetGesture();
			return;
		}

		if (horizontalDistance <= GESTURE_MOVE_TOLERANCE) return;

		cancelHoldTimer();

		const directedOffset = deltaX * replySwipeDirection > 0 ? deltaX : 0;
		isDragging = directedOffset !== 0;
		swipeOffset = Math.max(-SWIPE_MAX_OFFSET, Math.min(SWIPE_MAX_OFFSET, directedOffset));
	}

	function handleBubblePointerUp(event: PointerEvent) {
		if (!isCoarsePointer(event) || !gestureActive) return;

		if (!message.deleted && Math.abs(swipeOffset) >= SWIPE_REPLY_THRESHOLD) {
			onReply(message);
			resetGesture();
			return;
		}

		// Plain tap is a no-op: long-press opens the action sheet, swipe replies.
		resetGesture();
	}

	function handleBubblePointerCancel() {
		resetGesture();
	}
</script>

<div class="flex flex-col gap-2">
	{#snippet reactionChoices(touch = false)}
		<!-- One picker, two renderings: standard reactions wrap; the custom-emoji
	     button opens the shared searchable EmojiPicker sheet instead of mounting
	     every pack emoji in this menu. Desktop caps the grid and scrolls
	     vertically; the mobile sheet wraps and scrolls as a whole. -->
		<div
			class={touch
				? 'flex flex-wrap gap-1'
				: 'no-scrollbar flex max-h-[8.5rem] max-w-[15rem] flex-wrap gap-1 overflow-y-auto p-0.5'}
			role="group"
			aria-label="Quick reactions"
		>
			{#each availableReactions as reaction (reaction)}
				{#if touch}
					<button
						type="button"
						class="flex size-11 shrink-0 items-center justify-center rounded-xl text-xl transition-colors hover:bg-muted/40"
						aria-label={`React ${reaction}`}
						onclick={() => void chooseReaction(reaction)}
					>
						{#if localReactionDisplay(reaction)}
							<CustomEmoji
								display={localReactionDisplay(reaction)!}
								gateAutoLoad={false}
								sizeClass="size-5"
							/>
						{:else}
							{reaction}
						{/if}
					</button>
				{:else}
					<DropdownMenuItem
						onSelect={() => void chooseReaction(reaction)}
						class="flex size-10 shrink-0 items-center justify-center rounded-xl p-0 text-lg"
					>
						{#if localReactionDisplay(reaction)}
							<CustomEmoji
								display={localReactionDisplay(reaction)!}
								gateAutoLoad={false}
								sizeClass="size-5"
							/>
						{:else}
							{reaction}
						{/if}
					</DropdownMenuItem>
				{/if}
			{/each}
		</div>
		<div class="flex shrink-0 flex-col gap-1 border-t border-border/70 pt-1.5">
			{#if localPackEmoji.size > 0}
				{#if touch}
					<button
						type="button"
						class="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors hover:bg-muted/40"
						onclick={openReactionEmojiPicker}
					>
						<Smile class="size-4 shrink-0 text-muted-foreground" />
						<span>Custom emoji</span>
					</button>
				{:else}
					<DropdownMenuItem onSelect={openReactionEmojiPicker} class="gap-2">
						<Smile class="size-4" />
						<span>Custom emoji</span>
					</DropdownMenuItem>
				{/if}
			{/if}
			<form
				class="flex items-center gap-1"
				onsubmit={async (event) => {
					event.preventDefault();
					await handleCustomReaction();
				}}
			>
				<Input
					bind:value={customReaction}
					class="h-10 w-12 rounded-xl border border-border/70 bg-background px-2 text-center text-base"
					placeholder=""
					maxlength={40}
					aria-label="Custom reaction"
					oninput={() => {
						customReaction = normalizeCustomReaction(customReaction);
					}}
				/>
				<Button
					type="submit"
					variant="ghost"
					size="icon-sm"
					class="rounded-xl bg-background"
					aria-label="Confirm custom reaction"
				>
					<Plus class="size-4" />
				</Button>
			</form>
		</div>
	{/snippet}
	{#if showDayLabel}
		<Marker.Root variant="separator" class="px-2 py-1 text-[11px] font-medium">
			<Marker.Content class="inline-flex items-center gap-1.5">
				{formatChatDayLabel(message.createdAt)}
				{#if dayEventCount > 0}
					<span
						class="inline-flex items-center gap-0.5 text-primary/80"
						title={`${dayEventCount} ${dayEventCount === 1 ? 'event' : 'events'}`}
						aria-hidden="true"
					>
						<CalendarDays class="size-3" />
						<span class="tabular-nums">{dayEventCount}</span>
					</span>
					<span class="sr-only">
						{dayEventCount}
						{dayEventCount === 1 ? 'event' : 'events'}
					</span>
				{/if}
			</Marker.Content>
		</Marker.Root>
	{/if}

	{#if showUnreadMarker}
		<Marker.Root
			variant="separator"
			class="px-2 py-1 text-[11px] font-medium text-primary before:bg-primary/40 after:bg-primary/40"
		>
			<Marker.Content>New messages</Marker.Content>
		</Marker.Root>
	{/if}

	{#snippet systemName(name: string | undefined)}
		{#if name}
			<span
				class="inline-block max-w-[28ch] truncate align-bottom font-medium text-foreground/90"
				title={name}>{name}</span
			>
		{:else}
			<span>Someone</span>
		{/if}
	{/snippet}

	{#if isSystemMessage}
		{@const IconComponent = systemMessageIcon}
		<!-- Prose flow, not flex items: the sentence wraps between words and names
		     truncate to one line (title shows the full name on hover). -->
		<Marker.Root class="justify-center px-2 py-1 text-center text-xs" data-message-id={message.id}>
			<Marker.Icon>
				<IconComponent class="size-3.5 text-muted-foreground/60" />
			</Marker.Icon>
			<Marker.Content class="leading-5">
				{#if message.systemKind === 'member-added'}
					{@render systemName(systemCommitterName)}
					added
					{@render systemName(systemTargetName)}
					to the group
				{:else if message.systemKind === 'member-removed'}
					{@render systemName(systemCommitterName)}
					removed
					{@render systemName(systemTargetName)}
					from the group
				{:else if message.systemKind === 'metadata-changed'}
					{@render systemName(systemCommitterName)}
					changed {message.systemDetail ?? 'group settings'}
				{:else if message.systemKind === 'commit-lost'}
					{message.systemDetail ?? 'A change did not go through'}
				{:else if message.systemKind === 'reaction'}
					{@const senders = message.reactionSenders ?? []}
					{@const emojis = message.reactionEmojis ?? []}
					{#each senders.slice(0, 2) as sender, index (sender)}
						{#if index > 0}<span>, </span>{/if}
						<MarkerName pubkey={sender} />
					{/each}
					{#if senders.length > 2}+{senders.length - 2}{/if}
					reacted
					{#each emojis.slice(0, 3) as emoji (emoji)}
						{@const view = reactionDisplay(emoji, message.reactionEmojiViews)}
						{#if view}
							<CustomEmoji
								display={view.display}
								mediaKeyBase64={view.mediaKeyBase64}
								sizeClass="size-4"
							/>
						{:else}
							{emoji}
						{/if}
					{/each}
					{#if emojis.length > 3}…{/if}
					{#if (message.reactionItems?.length ?? 0) > 1}
						<button
							type="button"
							class="ml-1 inline-flex items-center rounded-sm text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring"
							onclick={() => (reactionGroupOpen = !reactionGroupOpen)}
							aria-expanded={reactionGroupOpen}
							aria-label={reactionGroupOpen ? 'Hide grouped reactions' : 'Show grouped reactions'}
						>
							{#if reactionGroupOpen}
								<ChevronUp class="size-3" />
							{:else}
								<ChevronDown class="size-3" />
							{/if}
						</button>
					{:else if message.reactionTarget}
						<button
							type="button"
							class="ml-1 inline-flex items-center rounded-sm text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring"
							onclick={() => onNavigateToMessage(message.reactionTarget!)}
							aria-label="See the reacted message"
							title="See the reacted message"
						>
							<Eye class="size-3" />
						</button>
					{/if}
				{/if}
				<span class="ml-1 align-baseline text-[10px] whitespace-nowrap text-muted-foreground/50">
					{message.timeLabel}
				</span>
			</Marker.Content>
		</Marker.Root>
		{#if reactionGroupOpen && (message.reactionItems?.length ?? 0) > 1}
			<div class="flex flex-col gap-0.5 py-0.5 pl-10">
				{#each message.reactionItems ?? [] as item (item.id)}
					{@const reactionValue = item.reactionEmojis?.[0] ?? ''}
					{@const reactionView = reactionDisplay(reactionValue, item.reactionEmojiViews)}
					<div class="flex items-center gap-1.5 text-xs text-muted-foreground">
						<MarkerName pubkey={item.reactionSenders?.[0] ?? item.author} />
						<span>
							reacted
							{#if reactionView}
								<CustomEmoji
									display={reactionView.display}
									mediaKeyBase64={reactionView.mediaKeyBase64}
									sizeClass="size-3.5"
								/>
							{:else}
								{reactionValue}
							{/if}
						</span>
						{#if item.reactionTarget}
							<button
								type="button"
								class="inline-flex items-center rounded-sm text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring"
								onclick={() => onNavigateToMessage(item.reactionTarget!)}
								aria-label="See the reacted message"
								title="See the reacted message"
							>
								<Eye class="size-3" />
							</button>
						{/if}
						<span class="text-[10px] whitespace-nowrap text-muted-foreground/50">
							{item.timeLabel}
						</span>
					</div>
				{/each}
			</div>
		{/if}
	{:else}
		<article class="flex min-w-0 items-end gap-2 sm:gap-3" class:flex-row-reverse={isOwn}>
			<!-- Own avatars are omitted: a right-aligned bubble already implies the sender. -->
			{#if !isOwn}
				<div class="flex h-8 w-8 shrink-0 items-end">
					{#if showAvatar}
						<a
							href={authorHref}
							class="rounded-full focus-visible:ring-2 focus-visible:ring-ring"
							aria-label={`Open profile for ${displayName}`}
						>
							<Avatar
								pubkey={message.author}
								picture={profile?.picture}
								size="h-8 w-8"
								alt={displayName}
							/>
						</a>
					{:else}
						<div class="h-8 w-8" aria-hidden="true"></div>
					{/if}
				</div>
			{/if}

			<div
				role="presentation"
				class={cn(
					'group flex max-w-[min(100%,48rem)] min-w-0 flex-1 items-end gap-1.5 sm:gap-2',
					// Signal-style: reserve a gutter beside the bubble so the hover action
					// bar never overlaps the bubble and never runs past the message list —
					// full bar on a comfortably wide message column, a single "…" below it.
					isOwn
						? 'hoverfine:pl-10 hoverfine:@min-[34rem]:pl-[8.5rem]'
						: 'hoverfine:pr-10 hoverfine:@min-[34rem]:pr-[8.5rem]'
				)}
				class:flex-row-reverse={isOwn}
				onpointerenter={activateInteractionControls}
				onfocusin={activateInteractionControls}
				onpointerleave={maybeDeactivateInteractionControls}
			>
				<div class="relative flex max-w-[90%] min-w-0 flex-col gap-1.5" class:items-end={isOwn}>
					{#if shouldMountInteractionControls}
						<TooltipProvider>
							<div
								data-message-actions
								class={cn(
									'pointer-events-none absolute top-2 z-20 hidden items-center gap-1 opacity-0 transition-opacity hoverfine:flex hoverfine:group-focus-within:pointer-events-auto hoverfine:group-focus-within:opacity-100 hoverfine:group-hover:pointer-events-auto hoverfine:group-hover:opacity-100',
									reactionMenuOpen || actionsMenuOpen ? 'pointer-events-auto opacity-100' : '',
									// Beside the bubble, growing toward the center of the screen
									// into the reserved gutter (see the row padding above).
									isOwn ? 'right-full mr-1.5' : 'left-full ml-1.5'
								)}
							>
								{#if !message.deleted}
									<Tooltip>
										<TooltipTrigger>
											{#snippet child({ props })}
												<Button
													{...props}
													type="button"
													variant="ghost"
													size="icon-sm"
													class="hidden rounded-lg bg-background/90 shadow-sm backdrop-blur-sm @min-[34rem]:inline-flex"
													onclick={() => onReply(message)}
													aria-label="Reply to message"
												>
													<CornerUpLeft class="size-4" />
												</Button>
											{/snippet}
										</TooltipTrigger>
										<TooltipContent side="top" sideOffset={8}>Reply</TooltipContent>
									</Tooltip>
								{/if}

								{#if !message.deleted && isStoredEvent}
									<DropdownMenuRoot
										bind:open={reactionMenuOpen}
										onOpenChange={handleReactionMenuOpenChange}
									>
										<Tooltip>
											<TooltipTrigger>
												{#snippet child({ props })}
													<DropdownMenuTrigger {...props}>
														{#snippet child({ props: triggerProps })}
															<Button
																{...triggerProps}
																type="button"
																variant="ghost"
																size="icon-sm"
																class="hidden rounded-lg bg-background/90 shadow-sm backdrop-blur-sm @min-[34rem]:inline-flex"
																aria-label="Add reaction"
																onclick={(event) => event.stopPropagation()}
															>
																<SmilePlus class="size-4" />
															</Button>
														{/snippet}
													</DropdownMenuTrigger>
												{/snippet}
											</TooltipTrigger>
											<TooltipContent side="top" sideOffset={8}>Add reaction</TooltipContent>
										</Tooltip>

										<DropdownMenuContent
											side="bottom"
											align={isOwn ? 'start' : 'end'}
											sideOffset={8}
											class="flex min-w-0 flex-col gap-1 rounded-2xl p-1"
										>
											{@render reactionChoices()}
										</DropdownMenuContent>
									</DropdownMenuRoot>
								{/if}

								<Tooltip>
									<TooltipTrigger>
										{#snippet child({ props })}
											<Button
												{...props}
												type="button"
												variant="ghost"
												size="icon-sm"
												class="hidden rounded-lg bg-background/90 shadow-sm backdrop-blur-sm @min-[34rem]:inline-flex"
												onclick={() => openRich()}
												aria-label="Message info"
											>
												<Info class="size-4" />
											</Button>
										{/snippet}
									</TooltipTrigger>
									<TooltipContent side="top" sideOffset={8}>Info</TooltipContent>
								</Tooltip>

								<DropdownMenuRoot
									bind:open={actionsMenuOpen}
									onOpenChange={handleActionsMenuOpenChange}
								>
									<Tooltip>
										<TooltipTrigger>
											{#snippet child({ props })}
												<DropdownMenuTrigger {...props}>
													{#snippet child({ props: triggerProps })}
														<Button
															{...triggerProps}
															type="button"
															variant="ghost"
															size="icon-sm"
															class="rounded-lg bg-background/90 shadow-sm backdrop-blur-sm"
															aria-label="Open message actions"
															onclick={(event) => event.stopPropagation()}
														>
															<Ellipsis class="size-4" />
														</Button>
													{/snippet}
												</DropdownMenuTrigger>
											{/snippet}
										</TooltipTrigger>
										<TooltipContent side="top" sideOffset={8}>More</TooltipContent>
									</Tooltip>

									<DropdownMenuContent
										side="bottom"
										align={isOwn ? 'start' : 'end'}
										sideOffset={8}
										class="w-64 rounded-xl sm:w-44"
									>
										<!-- The icon bar is hidden by a container query, but this menu is
										     portaled outside that container; keep its fallback items at every
										     width so a narrow message column never loses them. -->
										<div class="flex flex-col gap-1 border-b border-border/70 pb-1">
											{#if !message.deleted && isStoredEvent}
												{@render reactionChoices()}
												<DropdownMenuItem onSelect={handleReplyAction} class="mt-1 gap-2">
													<CornerUpLeft class="size-4" />
													<span>Reply</span>
												</DropdownMenuItem>
											{/if}
											<DropdownMenuItem onSelect={openRich} class="gap-2">
												<Info class="size-4" />
												<span>Message info</span>
											</DropdownMenuItem>
										</div>
										{#if !message.deleted}
											<DropdownMenuItem onSelect={handleCopyMessage} class="gap-2">
												<Copy class="size-4" />
												<span>Copy</span>
											</DropdownMenuItem>
										{/if}

										{#if hasDownloadableMedia}
											<DropdownMenuItem onSelect={handleDownloadMedia} class="gap-2">
												<Download class="size-4" />
												<span>Download</span>
											</DropdownMenuItem>
										{/if}

										{#if !message.deleted}
											<DropdownMenuItem onSelect={handlePinAction} class="gap-2">
												<Pin class="size-4" />
												<span>{message.pinned ? 'Unpin' : 'Pin'}</span>
											</DropdownMenuItem>
										{/if}

										{#if isOwn && !message.deleted && isStoredEvent && message.kind !== ChatKinds.Poll && message.kind !== ChatKinds.Call && !isCalendarEventKind(message.kind)}
											<!-- Polls are immutable once cast: an edit would swap the question
											     under standing votes. -->
											<DropdownMenuItem onSelect={startEditing} class="gap-2">
												<Pencil class="size-4" />
												<span>Edit</span>
											</DropdownMenuItem>
										{/if}

										{#if isOwn && !message.deleted && !message.calendarCancelled && isStoredEvent && isCalendarEventKind(message.kind)}
											<!-- A calendar event revises through its own composer (same `d`),
											     never as a text edit. -->
											<DropdownMenuItem onSelect={editEvent} class="gap-2">
												<Pencil class="size-4" />
												<span>Edit event</span>
											</DropdownMenuItem>
										{/if}

										{#if isOwn && !message.deleted && message.kind !== ChatKinds.Call && !(isStoredEvent && isCalendarEventKind(message.kind))}
											<DropdownMenuItem onSelect={deleteMessage} class="gap-2 text-destructive">
												<Trash2 class="size-4" />
												<span>Delete</span>
											</DropdownMenuItem>
										{:else if isOwn && !message.deleted && !message.calendarCancelled && isStoredEvent && isCalendarEventKind(message.kind)}
											<!-- Same slot as any message's Delete, but a confirmed event is
											     cancelled through its addressable `a` deletion — a single
											     revision delete would resurrect the previous revision.
											     A queued bubble keeps Delete: that is how it is discarded. -->
											<DropdownMenuItem onSelect={cancelEvent} class="gap-2 text-destructive">
												<Trash2 class="size-4" />
												<span>Cancel event</span>
											</DropdownMenuItem>
										{/if}
									</DropdownMenuContent>
								</DropdownMenuRoot>
							</div>
						</TooltipProvider>
					{/if}

					{#if showAuthor}
						<p
							class="flex max-w-[12rem] items-center gap-1 px-1 text-xs font-medium text-foreground/90 sm:max-w-[16rem]"
						>
							<span class="min-w-0 truncate">{displayName}</span>
							<PetnameMark pubkey={message.author} class="size-3" />
							<BotMark {profile} class="size-3" />
						</p>
					{/if}

					<div class="relative max-w-full min-w-0">
						<div
							role="group"
							data-message-bubble
							data-message-id={message.id}
							class={cn(
								bubbleClass,
								'relative z-10 w-full max-w-full min-w-0 touch-pan-y',
								isHolding ? 'select-none [-webkit-touch-callout:none]' : 'select-text'
							)}
							oncontextmenu={(event) => {
								if (coarsePointerActive) event.preventDefault();
							}}
							style={`transform: ${swipeTransform}; ${
								isDragging ? '' : 'transition: transform 150ms ease-out;'
							}`}
							onpointerdown={handleBubblePointerDown}
							onpointermove={handleBubblePointerMove}
							onpointerup={handleBubblePointerUp}
							onpointercancel={handleBubblePointerCancel}
							onpointerleave={handleBubblePointerCancel}
						>
							<div
								class={cn(
									'pointer-events-none absolute top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded-full border bg-background/95 text-muted-foreground shadow-sm sm:hidden',
									replyIndicatorSideClass,
									replySwipeActive ? 'border-primary text-primary' : 'border-border'
								)}
								style={`opacity: ${replySwipeProgress}; transform: translateY(-50%) scale(${0.85 + replySwipeProgress * 0.15});`}
								aria-hidden="true"
							>
								<CornerUpLeft class={cn('size-4', isOwn ? 'rotate-180' : '')} />
							</div>

							{#if message.deleted}
								<div
									class={cn(
										'rounded-2xl border border-dashed px-3 py-2 text-sm italic',
										isOwn
											? 'border-primary-foreground/25 text-primary-foreground/80'
											: 'border-border/80 text-muted-foreground'
									)}
								>
									This message was deleted
								</div>
							{:else if message.replyTo}
								<button
									type="button"
									class={cn(
										'mb-3 block max-w-full min-w-0 rounded-2xl border px-3 py-2 text-left transition-colors',
										isOwn
											? 'border-primary-foreground/20 bg-primary-foreground/12 text-primary-foreground hover:bg-primary-foreground/18'
											: 'border-border/70 bg-background/70 hover:bg-muted/80'
									)}
									onclick={() => onNavigateToMessage(message.replyTo!.id)}
								>
									<div class="flex min-w-0 flex-wrap items-center gap-1.5 text-xs font-medium">
										<span
											class={cn(isOwn ? 'text-primary-foreground/80' : 'text-muted-foreground')}
										>
											Replying to
										</span>
										<span
											class={cn(
												'inline-flex min-w-0 items-center gap-2 rounded-full border px-2 py-1',
												isOwn
													? 'border-primary-foreground/25 bg-primary text-primary-foreground'
													: 'border-border/80 bg-background text-foreground'
											)}
										>
											<ProfileCard
												pubkey={message.replyTo.author}
												mode="inline"
												showInlineAvatar={true}
												profileLink={false}
											/>
										</span>
									</div>
									{#if message.replyTo.deleted}
										<p
											class={cn(
												'line-clamp-2 max-w-full min-w-0 text-sm italic',
												isOwn ? 'text-primary-foreground/70' : 'text-muted-foreground'
											)}
										>
											This message was deleted
										</p>
									{:else}
										<p
											class={cn(
												`line-clamp-2 max-w-full min-w-0 text-sm ${MESSAGE_TEXT_WRAP_CLASS}`,
												isOwn ? 'text-primary-foreground/90' : 'text-foreground/80'
											)}
										>
											{#each replyParts as part, index (`${message.id}:reply-part:${index}`)}
												{#if part.type === 'profile'}
													<span
														class={cn(
															'inline-flex max-w-full min-w-0 rounded-full font-semibold',
															MESSAGE_PART_CONTAINER_CLASS
														)}
													>
														@<ProfileCard pubkey={part.pubkey} mode="inline" profileLink={false} />
													</span>
												{:else if part.type === 'emoji'}
													<CustomEmoji
														display={part.display}
														mediaKeyBase64={message.replyTo?.mediaKeyBase64}
														sizeClass="size-[1.1em]"
													/>
												{:else if part.type === 'link'}
													<a
														href={part.href}
														target="_blank"
														rel="external noreferrer noopener"
														onclick={(e) => {
															e.preventDefault();
															e.stopPropagation();
															void openMessageLink(part.href);
														}}
														class={cn(
															MESSAGE_LINK_WRAP_CLASS,
															isOwn
																? 'text-primary-foreground hover:text-primary-foreground/80'
																: 'text-foreground hover:text-foreground/80'
														)}
													>
														{part.text}
													</a>
												{:else}
													<span class={MESSAGE_PART_CONTAINER_CLASS}>{part.text}</span>
												{/if}
											{/each}
										</p>
									{/if}
								</button>
							{/if}

							{#if !message.deleted}
								<ChatMessageMedia {message} />
								<ChatInlineBody {message} {groupId} {onVote} {onOpenRich} />
							{/if}

							<div
								class={cn(
									'mt-1 flex items-center justify-end gap-1 text-[10px] leading-none select-none sm:text-[11px]',
									isOwn ? 'text-primary-foreground/70' : 'text-muted-foreground/80'
								)}
							>
								<p>{message.timeLabel}</p>
								{#if message.pinned}
									<span class="inline-flex items-center" aria-label="Pinned" title="Pinned">
										<Pin class="size-3" />
									</span>
								{/if}
								{#if message.edited}
									<span class="inline-flex items-center" aria-label="Edited" title="Edited">
										<Pencil class="size-3" />
									</span>
								{/if}
								{#if message.isOwn && message.deliveryState === 'sent'}
									<span
										class="inline-flex items-center"
										aria-label={getDeliveryStateLabel()}
										title={getDeliveryStateLabel()}
									>
										<Check class="size-3" />
									</span>
								{:else if message.isOwn && message.deliveryState === 'error'}
									<button
										type="button"
										class="inline-flex items-center text-destructive hover:text-destructive/80"
										aria-label={message.media ? 'Remove failed upload' : 'Retry send'}
										title={message.media
											? 'Upload failed — tap to remove'
											: 'Failed to send — click to retry'}
										onclick={() => onRetrySend(message)}
									>
										<X class="size-3" />
									</button>
								{:else if message.isOwn && message.deliveryState === 'queued'}
									<span
										class="inline-flex items-center"
										aria-label={message.deliveryDetail ?? getDeliveryStateLabel()}
										title={message.deliveryDetail ?? getDeliveryStateLabel()}
									>
										<Clock class="size-3" />
									</span>
								{:else if message.isOwn && message.deliveryState === 'sending'}
									<span aria-label={getDeliveryStateLabel()} title={getDeliveryStateLabel()}>…</span
									>
								{/if}
							</div>

							{#if message.isOwn && message.emojiBlocked && message.deliveryState === 'error'}
								<div class="mt-1 flex items-center justify-end gap-1.5">
									<button
										type="button"
										class="rounded-full border border-primary-foreground/30 px-2 py-0.5 text-[10px] font-medium text-primary-foreground/90 transition-colors hover:bg-primary-foreground/10 sm:text-[11px]"
										title={message.deliveryDetail ?? 'Send without the custom emoji'}
										onclick={() => onSendWithoutEmoji(message)}
									>
										Send without emoji
									</button>
									<button
										type="button"
										class="rounded-full px-2 py-0.5 text-[10px] font-medium text-primary-foreground/70 transition-colors hover:bg-primary-foreground/10 hover:text-primary-foreground sm:text-[11px]"
										title="Discard this message"
										onclick={() => void onDelete(message)}
									>
										Discard
									</button>
								</div>
							{/if}
						</div>
					</div>

					{#if !message.deleted && message.reactions?.length}
						<div class="flex flex-wrap gap-2 px-1 pt-0.5" class:justify-end={isOwn}>
							{#each message.reactions as reaction (`${message.id}:${reaction.emoji}`)}
								<Tooltip>
									<TooltipTrigger>
										{#snippet child({ props })}
											<button
												{...props}
												type="button"
												class={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${reaction.reactedByMe ? 'border-primary/50 bg-primary/15 text-foreground ring-1 ring-primary/30 hover:bg-primary/25' : 'border-border bg-muted/40 text-muted-foreground hover:bg-muted/70 hover:text-foreground'}`}
												aria-label={reaction.reactedByMe
													? `${reaction.emoji}: ${reaction.count} reaction${reaction.count === 1 ? '' : 's'}. You reacted — tap to remove.`
													: `${reaction.emoji}: ${reaction.count} reaction${reaction.count === 1 ? '' : 's'}. Tap to see who reacted.`}
												title={getReactionLabel(reaction)}
												onclick={() =>
													reaction.reactedByMe
														? void onUnreact(message, reaction.emoji)
														: openRich()}
												onpointerenter={activateInteractionControls}
												onfocus={activateInteractionControls}
											>
												{#if reaction.display}
													<CustomEmoji
														display={reaction.display}
														mediaKeyBase64={reaction.mediaKeyBase64}
														sizeClass="size-4"
													/>
												{:else}
													<span>{reaction.emoji}</span>
												{/if}
												<span>{reaction.count}</span>
											</button>
										{/snippet}
									</TooltipTrigger>
									<TooltipContent side="top" sideOffset={8}>
										<div class="flex flex-col gap-2">
											{#each reaction.reactors as reactor (`${message.id}:${reaction.emoji}:${reactor}`)}
												<ProfileCard
													pubkey={reactor}
													mode="inline"
													showInlineAvatar={true}
													profileLink={false}
												/>
											{/each}
										</div>
									</TooltipContent>
								</Tooltip>
							{/each}
						</div>
					{/if}
				</div>
			</div>

			{#if mobileSheetOpen}
				<!-- Mobile long-press actions as a bottom sheet: portals + fixed positioning
		     mean it can never be clipped by the scroll container or panes, and the
		     thumb-zone placement matches the rest of the mobile UI. -->
				<Sheet.Root bind:open={mobileSheetOpen}>
					<Sheet.Content side="bottom" class="pb-safe">
						<Sheet.Header>
							<Sheet.Title>Message actions</Sheet.Title>
							<Sheet.Description class="sr-only"
								>React, reply, or manage this message</Sheet.Description
							>
						</Sheet.Header>
						<div class="flex flex-col gap-3 px-4 pb-4">
							{#if !message.deleted && isStoredEvent}
								{@render reactionChoices(true)}
							{/if}
							<div class="flex flex-col gap-1">
								{#if !message.deleted}
									<button
										type="button"
										class="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors hover:bg-muted/40"
										onclick={handleReplyAction}
									>
										<CornerUpLeft class="size-4 shrink-0 text-muted-foreground" />
										<span>Reply</span>
									</button>
								{/if}
								<button
									type="button"
									class="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors hover:bg-muted/40"
									onclick={handleCopyMessage}
								>
									<Copy class="size-4 shrink-0 text-muted-foreground" />
									<span>Copy</span>
								</button>
								{#if hasDownloadableMedia}
									<button
										type="button"
										class="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors hover:bg-muted/40"
										onclick={handleDownloadMedia}
									>
										<Download class="size-4 shrink-0 text-muted-foreground" />
										<span>Download</span>
									</button>
								{/if}
								{#if !message.deleted}
									<button
										type="button"
										class="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors hover:bg-muted/40"
										onclick={handlePinAction}
									>
										<Pin class="size-4 shrink-0 text-muted-foreground" />
										<span>{message.pinned ? 'Unpin' : 'Pin'}</span>
									</button>
								{/if}
								<button
									type="button"
									class="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors hover:bg-muted/40"
									onclick={openRich}
								>
									<Info class="size-4 shrink-0 text-muted-foreground" />
									<span>Message info</span>
								</button>
								{#if isOwn && !message.deleted && isStoredEvent && message.kind !== ChatKinds.Poll && message.kind !== ChatKinds.Call && !isCalendarEventKind(message.kind)}
									<button
										type="button"
										class="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors hover:bg-muted/40"
										onclick={startEditing}
									>
										<Pencil class="size-4 shrink-0 text-muted-foreground" />
										<span>Edit</span>
									</button>
								{/if}
								{#if isOwn && !message.deleted && !message.calendarCancelled && isStoredEvent && isCalendarEventKind(message.kind)}
									<button
										type="button"
										class="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors hover:bg-muted/40"
										onclick={editEvent}
									>
										<Pencil class="size-4 shrink-0 text-muted-foreground" />
										<span>Edit event</span>
									</button>
								{/if}
								{#if isOwn && !message.deleted && message.kind !== ChatKinds.Call && !(isStoredEvent && isCalendarEventKind(message.kind))}
									<button
										type="button"
										class="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors hover:bg-muted/40"
										onclick={deleteMessage}
									>
										<Trash2 class="size-4 shrink-0 text-muted-foreground" />
										<span>Delete</span>
									</button>
								{:else if isOwn && !message.deleted && !message.calendarCancelled && isStoredEvent && isCalendarEventKind(message.kind)}
									<button
										type="button"
										class="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors hover:bg-muted/40"
										onclick={cancelEvent}
									>
										<Trash2 class="size-4 shrink-0 text-muted-foreground" />
										<span>Cancel event</span>
									</button>
								{/if}
							</div>
						</div>
					</Sheet.Content>
				</Sheet.Root>
			{/if}
			<EmojiPicker
				bind:open={reactionEmojiPickerOpen}
				onPick={(code) => void chooseReaction(code)}
			/>
		</article>
	{/if}
</div>
