<script lang="ts">
	import { onDestroy, untrack } from 'svelte';
	import { get } from 'svelte/store';
	import { createVirtualizer } from '@tanstack/svelte-virtual';
	import { Button } from '$lib/components/ui/button';
	import * as InputGroup from '$lib/components/ui/input-group';
	import { addressLoader } from '$lib/services/loaders.svelte';
	import { metadataRelays } from '$lib/services/relay-pool';
	import {
		capturePhoto,
		captureVideo,
		isNativePlatform,
		pickImagesFromGallery,
		readClipboardImageFile
	} from '$lib/services/nativeShims';
	import { formatBytes, errorMessage, formatClock } from '$lib/utils';
	import {
		createVoiceRecorder,
		isVoiceRecordingSupported,
		type RecordingResult
	} from '$lib/services/voiceRecorder.svelte';
	import { toast } from 'svelte-sonner';
	import ChevronUp from '@lucide/svelte/icons/chevron-up';
	import Pencil from '@lucide/svelte/icons/pencil';
	import Reply from '@lucide/svelte/icons/reply';
	import SendHorizontal from '@lucide/svelte/icons/send-horizontal';
	import X from '@lucide/svelte/icons/x';
	import Paperclip from '@lucide/svelte/icons/paperclip';
	import Mic from '@lucide/svelte/icons/mic';
	import Lock from '@lucide/svelte/icons/lock';
	import Trash from '@lucide/svelte/icons/trash-2';
	import ChevronLeft from '@lucide/svelte/icons/chevron-left';
	import ChatComposerActions from './ChatComposerActions.svelte';
	import CustomEmoji from './CustomEmoji.svelte';
	import GifPicker from './GifPicker.svelte';
	import EmojiPicker from './EmojiPicker.svelte';
	import PollComposerDialog from './PollComposerDialog.svelte';
	import CalendarEventComposerDialog from './CalendarEventComposerDialog.svelte';
	import type { CalendarEventDraft } from '$lib/chat/calendar';
	import type { PollDraft } from '$lib/chat/polls';
	import { Spinner } from '$lib/components/ui/spinner';
	import { isHeicMime } from '$lib/services/mediaSniff';
	import { Metadata } from 'nostr-tools/kinds';
	import { nip19 } from 'nostr-tools';
	import ProfileCard from '../ProfileCard.svelte';
	import ChatAttachmentCaptionSheet from './ChatAttachmentCaptionSheet.svelte';
	import type {
		ChatMentionCandidate,
		ChatMentionReference,
		OutgoingMediaAttachment
	} from './chat.types';
	import { enterKeySends } from '$lib/services/chatComposerSettings.svelte';
	import { getChatPetname } from '$lib/services/chatPetnames.svelte';
	import { sanitizeImageFile } from '$lib/services/imageSanitize';
	import { shortcodeQueryAt } from '$lib/chat/emoji';
	import { packEmojiByName, type EmojiPackSource } from '$lib/services/chatEmojiPacks.svelte';
	import { useProfileHints } from '$lib/services/useProfileHints.svelte';

	const COMPOSER_PREVIEW_WRAP_CLASS =
		'line-clamp-2 min-w-0 max-w-full text-sm whitespace-pre-wrap break-words [overflow-wrap:anywhere] [word-break:break-word]';
	const COMPOSER_INPUT_WRAP_CLASS =
		'field-sizing-fixed min-h-10 w-full min-w-0 max-w-full overflow-x-hidden rounded-none border-0 bg-transparent px-1.5 py-2 text-sm whitespace-pre-wrap break-words shadow-none focus-visible:ring-0 [overflow-wrap:anywhere] [word-break:break-word]';

	let {
		value = $bindable(''),
		onSubmit,
		disabled = false,
		replyTo = null,
		editTo = null,
		onCancelReply = () => {},
		onCancelEdit = () => {},
		focusKey = 0,
		mentionCandidates = [],
		selectedMentions = $bindable([]),
		onSendMedia = () => {},
		onSendVoice = () => {},
		onSendPoll = () => {},
		onSendEvent = () => {}
	}: {
		value?: string;
		onSubmit: () => void;
		disabled?: boolean;
		replyTo?: { author: string; text: string } | null;
		editTo?: { text: string } | null;
		onCancelReply?: () => void;
		onCancelEdit?: () => void;
		focusKey?: number;
		mentionCandidates?: ChatMentionCandidate[];
		selectedMentions?: ChatMentionReference[];
		/** Send staged media files, each with its own caption (the composer draft
		 *  captions the first file). */
		onSendMedia?: (files: OutgoingMediaAttachment[]) => void;
		/** Send a recorded voice note. The composer drives the recorder UX; this
		 *  fires on release, on a locked-recording send tap, or on a silence-VAD
		 *  auto-stop. */
		onSendVoice?: (result: RecordingResult) => void;
		/** Send a poll created in the poll composer dialog. */
		onSendPoll?: (draft: PollDraft) => void;
		/** Create a calendar event from the event composer dialog. */
		onSendEvent?: (input: { d: string; draft: CalendarEventDraft }) => void;
	} = $props();

	let textareaRef: HTMLTextAreaElement | null = $state(null);
	let sizerRef: HTMLTextAreaElement | null = $state(null);
	let expanded = $state(false);
	let composerOverflows = $state(false);

	// Staged media attachments: added via the `+` menu (gallery, camera capture, or documents),
	// sent on submit. Each holds a File plus a preview object URL for images; URLs are revoked
	// on remove/send so they never leak. Each staged file becomes its own message at send time
	// (one `imeta` per MLS message is the existing model) with its own caption: the first file's
	// caption is the composer draft (its chip's sheet edits the draft in place), files after it
	// own a per-chip caption edited in the same sheet.
	interface StagedAttachment {
		readonly id: string;
		readonly file: File;
		readonly previewUrl: string;
		/** Per-file caption (the first chip's caption is the draft, not this field). */
		readonly caption: string;
		/** Sanitize (EXIF strip / HEIC transcode) still running for this chip. */
		readonly processing: boolean;
	}
	let pendingAttachments = $state<StagedAttachment[]>([]);
	const attachmentsProcessing = $derived(pendingAttachments.some((entry) => entry.processing));

	// Caption sheet: one visit can step through every staged file (‹ ›), so
	// captioning a batch is not N dialogs. Opened by tapping a chip.
	let captionSheetOpen = $state(false);
	let captionSheetId: string | null = $state(null);
	const captionSheetIndex = $derived(
		pendingAttachments.findIndex((attachment) => attachment.id === captionSheetId)
	);
	const captionSheetAttachment = $derived(
		captionSheetIndex >= 0 ? pendingAttachments[captionSheetIndex] : null
	);

	// Voice-note recorder. Created once; send happens only via explicit
	// gestures/buttons (release-to-send, drag-up-to-lock, trash to cancel) — there
	// is no silence auto-stop, so `onSendVoice` is read at call time in each handler.
	const recorder = createVoiceRecorder();
	const voiceSupported = isVoiceRecordingSupported();
	const isRecording = $derived(
		recorder.state === 'recording' || recorder.state === 'locked' || recorder.state === 'requesting'
	);
	const showMic = $derived(
		!disabled && voiceSupported && !value.trim() && pendingAttachments.length === 0 && !isRecording
	);

	// Hold-to-record gesture tracking. Listeners attach to window on pointerdown
	// so the gesture survives even though the mic button is hidden while the
	// recording bar is showing. LOCK = drag up (hands-free); CANCEL = drag left.
	// `dragUpPx`/`dragLeftPx` feed the lock/cancel target highlights and the
	// record-button icon crossfade, so the user sees where each direction leads.
	let activePointerId: number | null = null;
	let gestureStartX = 0;
	let gestureStartY = 0;
	let dragLocked = false;
	let dragUpPx = $state(0);
	let dragLeftPx = $state(0);
	// Gesture thresholds scaled to the viewport so they're equally reachable on
	// phones and tablets, not fixed pixels that feel too long on small screens.
	// Computed once at init — a recording session is too short for a resize or
	// rotation mid-gesture to matter. ponytail: clamped so extreme aspect ratios
	// stay sane; revisit if a specific device feels off.
	const LOCK_PX = Math.min(120, Math.max(56, Math.round(window.innerHeight * 0.1)));
	const CANCEL_PX = Math.min(140, Math.max(48, Math.round(window.innerWidth * 0.3)));
	// Hold-to-arm delay: the mic button sits in Android's right back-gesture zone,
	// and pointerdown fires BEFORE the system steals the touch for an edge swipe —
	// so an instant start() grabs the mic (music ducks) on every back gesture, only
	// for the clip to be discarded as too short. The mic only arms once the finger
	// has been held AND essentially still horizontally for this long: system steals
	// (pointercancel) and early horizontal travel (abort in onGestureMove) both land
	// before getUserMedia ever runs. Real holds don't notice 150ms.
	const HOLD_ARM_MS = 150;
	const ARM_ABORT_MOVE_PX = 10;
	let armTimer: ReturnType<typeof setTimeout> | undefined;
	const lockProgress = $derived(Math.min(1, dragUpPx / LOCK_PX));
	const cancelProgress = $derived(Math.min(1, dragLeftPx / CANCEL_PX));

	function beginGesture(event: PointerEvent) {
		activePointerId = event.pointerId;
		gestureStartX = event.clientX;
		gestureStartY = event.clientY;
		dragLocked = false;
		dragUpPx = 0;
		dragLeftPx = 0;
		// Touch implicitly captures the pointer to the pointerdown target (the mic
		// button), which unmounts the instant recording begins — that orphaned
		// capture would swallow pointerup/pointermove and strand the recording on
		// phones. Re-capture on <body> (never unmounts) so the gesture survives the
		// DOM swap and release/drag keep working. Mouse has no implicit capture, so
		// this is a harmless no-op on desktop.
		try {
			document.body.setPointerCapture(event.pointerId);
		} catch {
			/* setPointerCapture unsupported — window listeners are the fallback */
		}
		window.addEventListener('pointermove', onGestureMove);
		window.addEventListener('pointerup', onGestureEnd);
		window.addEventListener('pointercancel', onGestureEnd);
	}

	function startVoice(event: PointerEvent) {
		if (event.pointerType === 'mouse' && event.button !== 0) return;
		if (recorder.state !== 'idle' && recorder.state !== 'error') return;
		// Always engage the hold gesture. If a native permission dialog appears
		// (first-ever use) the recorder self-detects the getUserMedia delay and
		// starts hands-free (locked) instead, where send/trash buttons are
		// reachable — the system dialog would otherwise orphan the pointer gesture.
		beginGesture(event);
		// Defensive: never stack a pending arm timer on a leaked one (re-entrant
		// pointerdown without a prior pointerup, seen on some touch panels).
		if (armTimer) clearTimeout(armTimer);
		armTimer = setTimeout(() => {
			// Null the id as it fires so the pre-arm abort guard in onGestureMove
			// only covers the pre-arm window — a stale truthy id kept it armed for
			// the whole gesture, and natural finger drift (>10px horizontal) then
			// tore down the listeners mid-hold: release stopped working and the
			// recording ran hands-free ("locked" without swiping up).
			armTimer = undefined;
			void recorder.start();
		}, HOLD_ARM_MS);
	}

	function onGestureMove(event: PointerEvent) {
		if (event.pointerId !== activePointerId) return;
		// Pre-arm: horizontal travel means a swipe (back gesture), not a hold —
		// abort before the mic ever activates. Vertical travel is allowed through:
		// drag-up is the lock gesture and only matters once recording starts.
		if (armTimer && Math.abs(event.clientX - gestureStartX) > ARM_ABORT_MOVE_PX) {
			endGesture();
			return;
		}
		if (recorder.state !== 'recording') return;
		dragUpPx = Math.max(0, gestureStartY - event.clientY);
		dragLeftPx = Math.max(0, gestureStartX - event.clientX);
		if (dragUpPx > LOCK_PX && !dragLocked) {
			dragLocked = true;
			recorder.lock();
		} else if (dragLeftPx > CANCEL_PX) {
			endGesture();
			void recorder.cancel();
		}
	}

	async function onGestureEnd(event: PointerEvent) {
		if (event.pointerId !== activePointerId) return;
		endGesture();
		const s = recorder.state;
		if (s === 'recording') {
			const result = await recorder.stop();
			if (result) onSendVoice(result);
		} else if (s === 'requesting') {
			// Released while still acquiring (granted-permission slow path) — abort.
			void recorder.cancel();
		}
	}

	function endGesture() {
		if (armTimer) {
			clearTimeout(armTimer);
			armTimer = undefined;
		}
		if (activePointerId !== null) {
			try {
				document.body.releasePointerCapture(activePointerId);
			} catch {
				/* nothing captured / already released */
			}
		}
		activePointerId = null;
		dragUpPx = 0;
		dragLeftPx = 0;
		window.removeEventListener('pointermove', onGestureMove);
		window.removeEventListener('pointerup', onGestureEnd);
		window.removeEventListener('pointercancel', onGestureEnd);
	}

	async function finishLockedRecording() {
		const result = await recorder.stop();
		if (result) onSendVoice(result);
	}

	function cancelRecording() {
		void recorder.cancel();
	}

	$effect(() => {
		const s = recorder.state;
		if (s === 'error') {
			toast.error('Voice recording failed', { description: recorder.error ?? undefined });
		}
		// Release any held pointer capture + gesture listeners once recording
		// settles — covers the locked-cancel and permission-denied paths where no
		// pointerup ever fires (and the dialog-orphaned first-use case).
		if (s === 'error' || s === 'idle') endGesture();
	});

	// Debounce the "Waiting for microphone…" placeholder: a granted mic resolves
	// getUserMedia in a few frames, so surfacing `requesting` immediately flashes
	// it on every record. Only show it if the request genuinely lingers (a slow
	// grant or a native permission dialog) — keeps tap-to-record feeling snappy.
	let requestingVisible = $state(false);
	let requestingTimer: ReturnType<typeof setTimeout> | undefined;
	$effect(() => {
		if (recorder.state === 'requesting') {
			requestingTimer = setTimeout(() => (requestingVisible = true), 200);
		} else {
			if (requestingTimer) clearTimeout(requestingTimer);
			requestingVisible = false;
		}
	});

	onDestroy(() => {
		if (requestingTimer) clearTimeout(requestingTimer);
		endGesture();
		recorder.destroy();
	});

	let documentInputRef: HTMLInputElement | null = $state(null);
	let mentionQuery = $state('');
	let mentionStart = $state(-1);
	let highlightedMentionIndex = $state(0);
	let emojiStart = $state(-1);
	let emojiQuery = $state('');
	let highlightedEmojiIndex = $state(0);
	const profileHints = useProfileHints(() =>
		mentionCandidates.map((candidate) => candidate.pubkey)
	);

	const activeMention = $derived(mentionStart >= 0);
	const allPackEmoji = $derived([...packEmojiByName().values()]);
	const activeEmoji = $derived(emojiStart >= 0);
	let emojiStrip = $state<HTMLDivElement | null>(null);
	const emojiVirtualizer = createVirtualizer<HTMLDivElement, HTMLDivElement>({
		count: 0,
		getScrollElement: () => emojiStrip,
		horizontal: true,
		estimateSize: () => 104,
		overscan: 6
	});
	const emojiVirtualItems = $derived($emojiVirtualizer.getVirtualItems());
	const emojiStripWidth = $derived($emojiVirtualizer.getTotalSize());

	$effect(() => {
		void emojiStrip;
		// `$store.method()` would subscribe this effect to the store it writes
		// (setOptions/scrollToIndex notify subscribers), looping forever.
		get(emojiVirtualizer).setOptions({
			count: emojiMatches.length,
			getItemKey: (index) => {
				const emoji = emojiMatches[index];
				return emoji ? `${emoji.coordinate}:${emoji.name}` : index;
			}
		});
	});

	$effect(() => {
		void emojiQuery;
		if (activeEmoji && emojiMatches.length > 0) {
			get(emojiVirtualizer).scrollToIndex(highlightedEmojiIndex, { align: 'auto' });
		}
	});

	function emojiTier(name: string, query: string): number {
		const value = name.toLowerCase();
		return value === query ? 0 : value.startsWith(query) ? 1 : 2;
	}

	const emojiMatches = $derived.by(() => {
		if (!activeEmoji) return [];
		const query = emojiQuery.toLowerCase();
		return allPackEmoji
			.filter((emoji) => emoji.name.toLowerCase().includes(query))
			.sort(
				(a, b) =>
					emojiTier(a.name, query) - emojiTier(b.name, query) ||
					a.name.length - b.name.length ||
					a.name.localeCompare(b.name)
			);
	});

	const mentionMatches = $derived.by(() => {
		if (!activeMention) return [];
		const query = mentionQuery.toLowerCase();
		if (!query) return mentionCandidates.slice(0, 6);
		return mentionCandidates
			.map((candidate) => {
				const profile = profileHints[candidate.pubkey];
				const npub = nip19.npubEncode(candidate.pubkey);
				const values = [
					getChatPetname(candidate.pubkey),
					candidate.name || profile?.name,
					candidate.displayName || profile?.displayName,
					candidate.nip05 || profile?.nip05,
					candidate.pubkey,
					npub
				].filter((value): value is string => Boolean(value));
				const exactPrefix = values.some((value) => value.toLowerCase().startsWith(query));
				const includes = values.some((value) => value.toLowerCase().includes(query));
				return { candidate, score: exactPrefix ? 0 : includes ? 1 : 2 };
			})
			.filter((entry) => entry.score < 2)
			.sort((a, b) => a.score - b.score)
			.slice(0, 6)
			.map((entry) => entry.candidate);
	});

	function getMentionLabel(candidate: ChatMentionCandidate) {
		const profile = profileHints[candidate.pubkey];
		const npub = nip19.npubEncode(candidate.pubkey);
		return (
			getChatPetname(candidate.pubkey) ||
			candidate.name ||
			profile?.name ||
			candidate.displayName ||
			profile?.displayName ||
			candidate.nip05 ||
			profile?.nip05 ||
			`${npub.slice(0, 12)}…`
		);
	}

	function getMentionHint(candidate: ChatMentionCandidate) {
		const profile = profileHints[candidate.pubkey];
		return candidate.nip05 || profile?.nip05 || nip19.npubEncode(candidate.pubkey);
	}

	const enterSends = $derived(enterKeySends());
	const enterHint = $derived(
		enterSends
			? 'Press Enter to send. Shift+Enter inserts a new line.'
			: 'Enter inserts a new line. Send with the send button, or Ctrl or Command plus Enter.'
	);

	function handleSubmit(event: Event) {
		event.preventDefault();
		if (disabled) return;
		dispatchSubmit();
	}

	// Shared by the form submit (button) and the Enter-key shortcut so a pending
	// attachment is honored by BOTH paths — otherwise Enter with text + an image
	// would silently send only the text.
	function dispatchSubmit() {
		closeMentionDialog();
		closeEmojiDialog();
		if (attachmentsProcessing) return;
		if (pendingAttachments.length > 0) {
			// First file: the draft (as today). Later files: their own captions.
			const files = pendingAttachments.map((attachment, index) => ({
				file: attachment.file,
				caption: index === 0 ? value : attachment.caption
			}));
			clearAttachments();
			captionSheetOpen = false;
			onSendMedia(files);
			return;
		}
		onSubmit();
	}

	function handleKeyDown(event: KeyboardEvent) {
		if (disabled) return;
		if (activeMention && mentionMatches.length > 0) {
			if (event.key === 'ArrowDown') {
				event.preventDefault();
				highlightedMentionIndex = (highlightedMentionIndex + 1) % mentionMatches.length;
				return;
			}
			if (event.key === 'ArrowUp') {
				event.preventDefault();
				highlightedMentionIndex =
					(highlightedMentionIndex - 1 + mentionMatches.length) % mentionMatches.length;
				return;
			}
			if (event.key === 'Enter' || event.key === 'Tab') {
				event.preventDefault();
				selectMention(mentionMatches[highlightedMentionIndex]);
				return;
			}
			if (event.key === 'Escape') {
				event.preventDefault();
				closeMentionDialog();
				return;
			}
		}
		if (activeEmoji) {
			if (event.key === 'Escape') {
				event.preventDefault();
				closeEmojiDialog();
				return;
			}
			if (emojiMatches.length > 0) {
				if (event.key === 'ArrowDown') {
					event.preventDefault();
					highlightedEmojiIndex = (highlightedEmojiIndex + 1) % emojiMatches.length;
					return;
				}
				if (event.key === 'ArrowUp') {
					event.preventDefault();
					highlightedEmojiIndex =
						(highlightedEmojiIndex - 1 + emojiMatches.length) % emojiMatches.length;
					return;
				}
				if (event.key === 'Enter' || event.key === 'Tab') {
					event.preventDefault();
					selectEmoji(emojiMatches[highlightedEmojiIndex]);
					return;
				}
			}
		}
		// Enter-key behavior resolves per keypress from the user preference +
		// pointer type ('auto' sends on keyboard devices, inserts a newline on
		// touch — WhatsApp/iMessage convention). `isComposing` guards IME (CJK)
		// input: that Enter confirms the composition, it must not send. When
		// Enter doesn't send, the event falls through so the textarea inserts a
		// newline; Ctrl/⌘+Enter still submits in newline mode.
		if (event.key === 'Enter' && !event.isComposing) {
			if (enterKeySends() ? !event.shiftKey : event.metaKey || event.ctrlKey) {
				event.preventDefault();
				dispatchSubmit();
			}
		}
	}

	function handleInput(event: Event) {
		const target = event.currentTarget as HTMLTextAreaElement;
		updateMentionState(target);
		if (mentionStart >= 0) closeEmojiDialog();
		else updateEmojiState(target);
		requestAnimationFrame(() => resizeTextarea());
	}

	// Paste-to-attach. Desktop delivers screenshots / copied images through the paste event's
	// clipboardData.files. The Android WebView fires the same event for image-only clips but
	// delivers an EMPTY payload (web-facing file paste is gated behind Chromium's kClipboardFiles;
	// see dotnet/maui#31005), so on native an empty paste is rescued by reading the clipboard
	// through the platform. The no-text guard keeps ordinary text pastes off the native read —
	// every read would trigger Android 12+'s "app pasted from your clipboard" toast for a
	// result we'd throw away.
	function handlePaste(event: ClipboardEvent) {
		if (disabled) return;
		const data = event.clipboardData;
		const files = data?.files;
		if (files && files.length > 0) {
			// Files staged, text half of a mixed clip dropped — mirrors drag-and-drop.
			event.preventDefault();
			void stageFiles(Array.from(files));
			return;
		}
		if (isNativePlatform() && !data?.getData('text/plain')) {
			void readClipboardImageFile().then((file) => {
				if (file) void stageFiles([file]);
			});
		}
	}

	function updateMentionState(target: HTMLTextAreaElement) {
		const caret = target.selectionStart;
		const beforeCaret = value.slice(0, caret);
		const match = /(^|\s)@([^\s@]*)$/.exec(beforeCaret);
		if (!match) {
			closeMentionDialog();
			return;
		}
		mentionStart = beforeCaret.length - match[2].length - 1;
		mentionQuery = match[2];
		highlightedMentionIndex = 0;
	}

	function closeMentionDialog() {
		mentionStart = -1;
		mentionQuery = '';
		highlightedMentionIndex = 0;
	}

	function updateEmojiState(target: HTMLTextAreaElement) {
		const query = shortcodeQueryAt(value, target.selectionStart ?? value.length);
		if (!query) {
			closeEmojiDialog();
			return;
		}
		emojiStart = query.start;
		emojiQuery = query.query;
		highlightedEmojiIndex = 0;
	}

	function closeEmojiDialog() {
		emojiStart = -1;
		emojiQuery = '';
		highlightedEmojiIndex = 0;
	}

	function selectEmoji(candidate: EmojiPackSource) {
		if (emojiStart < 0) return;
		// Splice at the end of the tracked token, not the caret: the Android
		// keyboard can reset the caret while the suggestion strip is open.
		const queryEnd = emojiStart + 1 + emojiQuery.length;
		const before = value.slice(0, emojiStart);
		const after = value.slice(queryEnd).replace(/^\s*/, '');
		const inserted = `:${candidate.name}: `;
		value = `${before}${inserted}${after}`;
		closeEmojiDialog();
		queueMicrotask(() => {
			if (!textareaRef) return;
			const nextCaret = before.length + inserted.length;
			textareaRef.focus();
			textareaRef.setSelectionRange(nextCaret, nextCaret);
			resizeTextarea();
		});
	}

	function selectMention(candidate: ChatMentionCandidate) {
		if (mentionStart < 0) return;
		const label = getMentionLabel(candidate).replace(/\s+/g, '');
		// Splice at the end of the tracked @query instead of the caret: the caret
		// goes stale when the Android keyboard collapses (it can reset to 0 and
		// duplicate or truncate the draft).
		const queryEnd = mentionStart + 1 + mentionQuery.length;
		const beforeMention = value.slice(0, mentionStart);
		const afterMention = value.slice(queryEnd).replace(/^\s*/, '');
		const nextValue = `${beforeMention}@${label} ${afterMention}`;
		value = nextValue;
		selectedMentions = [
			...selectedMentions.filter((mention) => mention.pubkey !== candidate.pubkey),
			{ pubkey: candidate.pubkey, label }
		];
		closeMentionDialog();
		queueMicrotask(() => {
			if (!textareaRef) return;
			const nextCaret = beforeMention.length + label.length + 2;
			textareaRef.focus();
			textareaRef.setSelectionRange(nextCaret, nextCaret);
			resizeTextarea();
		});
	}

	// Chips appear INSTANTLY with the original bytes; sanitize (metadata strip /
	// HEIC transcode) runs per-file in the background and swaps the staged File in
	// place — the wait is visible on the chip (spinner) instead of silently
	// delaying its appearance. HEIC on native gets no preview until the transcode
	// lands: the WebView can't render HEIC, so an object URL would show a broken
	// image, not a preview. Send waits for all chips (spec binds mime/filename to
	// the exact plaintext — unsanitized bytes must never leave).
	async function stageFiles(files: File[]) {
		for (const original of files) {
			const id = crypto.randomUUID();
			pendingAttachments = [
				...pendingAttachments,
				{
					id,
					file: original,
					previewUrl:
						original.type.startsWith('image/') && !(isHeicMime(original.type) && isNativePlatform())
							? URL.createObjectURL(original)
							: '',
					caption: '',
					processing: true
				}
			];
			void sanitizeImageFile(original).then((sanitized) => {
				pendingAttachments = pendingAttachments.map((entry) => {
					if (entry.id !== id) return entry;
					// Keep the existing preview when it already shows the same pixels
					// (EXIF strip / re-encode changes bytes, not the image): swapping the
					// object URL would re-decode and can flicker. Only the HEIC upgrade
					// (no preview yet, sanitized is renderable) mints a fresh URL.
					const previewUrl = entry.previewUrl
						? entry.previewUrl
						: sanitized.type.startsWith('image/')
							? URL.createObjectURL(sanitized)
							: '';
					return { ...entry, file: sanitized, previewUrl, processing: false };
				});
			});
		}
	}

	/** Programmatic intake for drag-and-drop onto the chat surface (mirrors the
	 *  `+` menu's file input). Dropped files are staged for review, not sent. */
	export function addFiles(files: File[]) {
		if (disabled || files.length === 0) return;
		void stageFiles(files);
	}

	// Photo and video capture share one path — both @capacitor/camera methods yield a single File the
	// composer stages identically — so a tiny helper removes the duplicated try/stage/toast body.
	async function captureAndStage(capture: () => Promise<File | null>) {
		try {
			const file = await capture();
			if (file) await stageFiles([file]);
		} catch (err) {
			toast.error('Could not open camera', {
				description: errorMessage(err)
			});
		}
	}

	function takePhoto() {
		void captureAndStage(capturePhoto);
	}

	function takeVideo() {
		void captureAndStage(captureVideo);
	}

	async function pickImage() {
		try {
			const files = await pickImagesFromGallery();
			if (files.length > 0) await stageFiles(files);
		} catch (err) {
			toast.error('Could not open gallery', {
				description: errorMessage(err)
			});
		}
	}

	function pickDocument() {
		documentInputRef?.click();
	}

	let gifPickerOpen = $state(false);
	let emojiPickerOpen = $state(false);
	let pollDialogOpen = $state(false);
	let eventDialogOpen = $state(false);

	/** Insert picked text at the caret, with a separating space when needed. */
	function insertAtCaret(text: string) {
		const textarea = textareaRef;
		if (!textarea) {
			value = value.trim() ? `${value.trimEnd()} ${text}` : text;
			return;
		}
		const start = textarea.selectionStart ?? value.length;
		const end = textarea.selectionEnd ?? start;
		const before = value.slice(0, start);
		const inserted = `${before.length > 0 && !/\s$/.test(before) ? ' ' : ''}${text}`;
		value = `${before}${inserted}${value.slice(end)}`;
		const nextCaret = start + inserted.length;
		queueMicrotask(() => {
			textareaRef?.focus();
			textareaRef?.setSelectionRange(nextCaret, nextCaret);
			resizeTextarea();
		});
	}

	function insertGifUrl(url: string) {
		closeEmojiDialog();
		insertAtCaret(url);
	}

	function insertEmojiShortcode(code: string) {
		closeEmojiDialog();
		insertAtCaret(`${code} `);
	}

	function handleFileSelected(event: Event) {
		const input = event.currentTarget as HTMLInputElement;
		// Snapshot the File objects BEFORE clearing the input: `input.files` is a
		// LIVE FileList, so `input.value = ''` empties it. `File` objects themselves
		// survive the reset, hence `Array.from` first (mirrors the old
		// `input.files?.[0]` read-then-clear order).
		const files = input.files ? Array.from(input.files) : [];
		input.value = '';
		if (files.length === 0) return;
		void stageFiles(files);
	}

	function removeAttachment(id: string) {
		const attachment = pendingAttachments.find((entry) => entry.id === id);
		if (attachment?.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
		pendingAttachments = pendingAttachments.filter((entry) => entry.id !== id);
	}

	function clearAttachments() {
		for (const attachment of pendingAttachments) {
			if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
		}
		pendingAttachments = [];
	}

	// The chip's caption preview: files after the first own theirs; the first
	// chip's caption IS the composer draft, shown live as it is typed.
	function chipCaption(attachment: StagedAttachment, index: number): string {
		return index === 0 ? value : attachment.caption;
	}

	function handleSheetCaptionChange(text: string) {
		if (captionSheetIndex === 0) {
			// Editing the draft from the sheet: the mention picker tracks the
			// composer's caret, which did not move — drop any open picker state.
			closeMentionDialog();
			value = text;
			return;
		}
		pendingAttachments = pendingAttachments.map((entry) =>
			entry.id === captionSheetId ? { ...entry, caption: text } : entry
		);
	}

	// Removing from the sheet keeps it open on the surviving neighbor (clamped)
	// when files remain, so a batch can be pruned in one visit.
	function handleSheetRemove() {
		if (captionSheetIndex < 0) return;
		const remaining = pendingAttachments.length - 1;
		const nextId =
			remaining > 0 ? pendingAttachments[Math.min(captionSheetIndex + 1, remaining - 1)].id : null;
		removeAttachment(pendingAttachments[captionSheetIndex].id);
		captionSheetId = nextId;
		if (!nextId) captionSheetOpen = false;
	}

	// Measuring by momentarily collapsing the real textarea to height:auto grows
	// the message list for one layout pass and lets the browser clamp its
	// scrollTop to the shorter composer — deleting a character then jumps the
	// chat even when the line count did not change. Mirror the draft in an
	// off-screen, identically styled textarea instead: its scrollHeight is the
	// true content height and never touches the chat layout.
	function resizeTextarea() {
		if (!textareaRef) return;
		const cap = expanded ? 320 : 128;
		const minHeight = expanded ? 144 : 40;
		const sizer = sizerRef;
		let contentHeight = textareaRef.scrollHeight;
		if (sizer) {
			sizer.style.width = `${textareaRef.clientWidth}px`;
			sizer.value = textareaRef.value;
			contentHeight = sizer.scrollHeight;
		}
		const targetHeight = Math.min(Math.max(contentHeight, minHeight), cap);
		textareaRef.style.height = `${targetHeight}px`;
		textareaRef.style.overflowY = contentHeight > cap ? 'auto' : 'hidden';
		// The expand control only helps once the collapsed box is scrolling.
		composerOverflows = contentHeight > 128;
	}

	// Track the last-seen focusKey so the effect skips its initial mount run. On mobile, focusing
	// the textarea the moment a chat opens pops the soft keyboard unbidden — only focus on an
	// explicit reply/edit, which bumps focusKey from its initial value.
	let lastFocusKey = untrack(() => focusKey);
	$effect(() => {
		void focusKey;
		if (!textareaRef || disabled) return;
		if (focusKey === lastFocusKey) return;
		lastFocusKey = focusKey;
		textareaRef.focus();
		const length = textareaRef.value.length;
		textareaRef.setSelectionRange(length, length);
		resizeTextarea();
	});

	$effect(() => {
		void value;
		if (!textareaRef) return;
		requestAnimationFrame(() => resizeTextarea());
	});

	$effect(() => {
		if (!replyTo) return;
		const sub = addressLoader({
			kind: Metadata,
			pubkey: replyTo.author,
			relays: metadataRelays
		}).subscribe();

		return () => sub.unsubscribe();
	});

	$effect(() => {
		void expanded;
		resizeTextarea();
	});
</script>

<div class="border-t border-border bg-background">
	<form class="mx-auto max-w-5xl px-3 pt-3 pb-safe-3 sm:px-4 md:px-6" onsubmit={handleSubmit}>
		{#if editTo}
			<div
				class="mb-3 flex items-start justify-between gap-3 rounded-xl border border-border bg-card px-3 py-2"
			>
				<div class="min-w-0">
					<div class="mb-1 flex items-center gap-2 text-xs font-medium text-muted-foreground">
						<Pencil class="size-3.5" />
						<span>Editing message</span>
					</div>
					<p class={`${COMPOSER_PREVIEW_WRAP_CLASS} text-foreground/80`}>
						{editTo.text}
					</p>
				</div>
				<Button
					type="button"
					variant="ghost"
					size="icon"
					class="h-8 w-8 shrink-0 rounded-lg"
					onclick={onCancelEdit}
					aria-label="Cancel edit"
				>
					<X class="size-4" />
				</Button>
			</div>
		{/if}

		{#if replyTo}
			<div
				class="mb-3 flex items-start justify-between gap-3 rounded-xl border border-border bg-card px-3 py-2"
			>
				<div class="min-w-0">
					<div class="mb-1 flex items-center gap-2 text-xs font-medium text-muted-foreground">
						<Reply class="size-3.5" />
						<span>Replying to</span>
						<ProfileCard
							pubkey={replyTo.author}
							mode="inline"
							showInlineAvatar={true}
							profileLink={false}
						/>
					</div>
					<p class={`${COMPOSER_PREVIEW_WRAP_CLASS} text-foreground/80`}>
						{replyTo.text}
					</p>
				</div>
				<Button
					type="button"
					variant="ghost"
					size="icon"
					class="h-8 w-8 shrink-0 rounded-lg"
					onclick={onCancelReply}
					aria-label="Cancel reply"
				>
					<X class="size-4" />
				</Button>
			</div>
		{/if}

		<input
			bind:this={documentInputRef}
			type="file"
			multiple
			class="hidden"
			onchange={handleFileSelected}
		/>

		{#if pendingAttachments.length > 0}
			<div class="mb-3 flex flex-wrap gap-2">
				{#each pendingAttachments as attachment, index (attachment.id)}
					<div
						class="flex max-w-[16rem] items-center gap-2 rounded-xl border border-border bg-card py-1.5 pr-1 pl-1.5"
					>
						<!-- Tapping the chip opens its caption sheet; the ✕ stays outside the
						     tap target so remove never needs a careful aim. -->
						<button
							type="button"
							class="flex min-w-0 flex-1 items-center gap-2 rounded-lg p-0.5 text-left transition-colors hover:bg-accent/40"
							onclick={() => {
								captionSheetId = attachment.id;
								captionSheetOpen = true;
							}}
							aria-label={`Caption ${attachment.file.name}`}
							title="Caption"
						>
							<div class="relative shrink-0">
								{#if attachment.previewUrl}
									<img
										src={attachment.previewUrl}
										alt={attachment.file.name}
										class="size-10 shrink-0 rounded-lg object-cover"
									/>
								{:else}
									<div
										class="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted"
									>
										<Paperclip class="size-4 text-muted-foreground" />
									</div>
								{/if}
								{#if attachment.processing}
									<div
										class="absolute inset-0 flex items-center justify-center rounded-lg bg-background/70"
									>
										<Spinner class="size-4" aria-label="Preparing attachment" />
									</div>
								{/if}
							</div>
							<div class="min-w-0 flex-1">
								<p class="truncate text-xs font-medium">{attachment.file.name}</p>
								{#if chipCaption(attachment, index)}
									<p class="truncate text-[11px] text-muted-foreground italic">
										{chipCaption(attachment, index)}
									</p>
								{:else}
									<p class="text-[11px] text-muted-foreground">
										{formatBytes(attachment.file.size)}
									</p>
								{/if}
							</div>
						</button>
						<Button
							type="button"
							variant="ghost"
							size="icon"
							class="h-7 w-7 shrink-0 rounded-lg"
							onclick={() => removeAttachment(attachment.id)}
							aria-label="Remove attachment"
						>
							<X class="size-4" />
						</Button>
					</div>
				{/each}
			</div>
		{/if}

		<div class="flex min-w-0 items-end gap-3">
			{#if isRecording}
				{#if recorder.state === 'requesting' && requestingVisible}
					<div
						class="flex h-12 min-w-0 flex-1 items-center gap-3 rounded-3xl border border-border bg-card px-3"
					>
						<span class="min-w-0 flex-1 animate-pulse truncate text-xs text-muted-foreground"
							>Waiting for microphone…</span
						>
						<button
							type="button"
							class="flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-destructive"
							onclick={cancelRecording}
							aria-label="Cancel"
							title="Cancel"
						>
							<X class="size-4" />
						</button>
					</div>
				{:else if recorder.state === 'locked'}
					<div
						class="flex h-12 min-w-0 flex-1 items-center gap-3 rounded-3xl border border-border bg-card px-3"
					>
						<button
							type="button"
							class="flex size-9 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-destructive"
							onclick={cancelRecording}
							aria-label="Discard voice note"
							title="Discard"
						>
							<Trash class="size-4" />
						</button>
						<div class="flex h-6 min-w-0 flex-1 items-center gap-[2px]">
							{#each recorder.livePeaks as peak, i (i)}
								<div
									class="min-w-[2px] flex-1 rounded-full bg-foreground/50"
									style={`height: ${Math.max(10, Math.round(peak * 100))}%`}
								></div>
							{/each}
						</div>
						<span class="shrink-0 text-xs text-muted-foreground tabular-nums">
							{formatClock(recorder.elapsedMs / 1000)}
						</span>
						<button
							type="button"
							class="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground transition-transform active:scale-95"
							onclick={finishLockedRecording}
							aria-label="Send voice note"
							title="Send"
						>
							<SendHorizontal class="size-4" />
						</button>
					</div>
				{:else}
					<!-- Active hold: drag up to lock, left to cancel. The lock target floats
					     above the record button, the cancel target sits at the left. Both
					     brighten + grow as the finger approaches; the record-button icon
					     crossfades mic → lock / mic → trash to reinforce the direction. -->
					<div class="relative flex w-full items-center gap-2">
						<div
							class="pointer-events-none absolute right-0 bottom-full z-20 mb-2 flex flex-col items-center gap-0.5 transition-all duration-150"
							style={`opacity: ${0.3 + 0.7 * lockProgress}; transform: scale(${0.8 + 0.2 * lockProgress})`}
						>
							<div
								class="flex size-10 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-md"
							>
								<Lock class="size-5" />
							</div>
							<ChevronUp class="size-3 text-muted-foreground" />
						</div>
						<div
							class="pointer-events-none flex shrink-0 items-center gap-0.5 transition-all duration-150"
							style={`opacity: ${0.3 + 0.7 * cancelProgress}; transform: scale(${0.8 + 0.2 * cancelProgress})`}
						>
							<ChevronLeft class="size-3 text-muted-foreground" />
							<div
								class="flex size-10 items-center justify-center rounded-full bg-destructive/15 text-destructive"
							>
								<Trash class="size-5" />
							</div>
						</div>
						<div class="flex h-7 min-w-0 flex-1 items-center gap-[2px] px-1">
							{#each recorder.livePeaks as peak, i (i)}
								<div
									class="min-w-[2px] flex-1 rounded-full bg-foreground/50"
									style={`height: ${Math.max(10, Math.round(peak * 100))}%`}
								></div>
							{/each}
						</div>
						<span class="shrink-0 text-xs text-muted-foreground tabular-nums">
							{formatClock(recorder.elapsedMs / 1000)}
						</span>
						<div
							class="text-destructive-foreground relative flex size-12 shrink-0 items-center justify-center rounded-full bg-destructive shadow-md"
						>
							<Mic
								class="absolute size-5 transition-opacity duration-100"
								style={`opacity: ${Math.max(0, 1 - lockProgress - cancelProgress)}`}
							/>
							<Lock
								class="absolute size-5 transition-opacity duration-100"
								style={`opacity: ${lockProgress}`}
							/>
							<Trash
								class="absolute size-5 transition-opacity duration-100"
								style={`opacity: ${cancelProgress}`}
							/>
						</div>
					</div>
				{/if}
			{:else}
				<GifPicker bind:open={gifPickerOpen} onPick={insertGifUrl} />
				<EmojiPicker bind:open={emojiPickerOpen} onPick={insertEmojiShortcode} />
				<PollComposerDialog bind:open={pollDialogOpen} onCreate={onSendPoll} />
				<CalendarEventComposerDialog bind:open={eventDialogOpen} onSave={onSendEvent} />
				<ChatAttachmentCaptionSheet
					bind:open={captionSheetOpen}
					attachment={captionSheetAttachment}
					caption={captionSheetIndex === 0 ? value : (captionSheetAttachment?.caption ?? '')}
					index={Math.max(captionSheetIndex, 0)}
					total={pendingAttachments.length}
					onCaptionChange={handleSheetCaptionChange}
					onPrev={() =>
						(captionSheetId = pendingAttachments[captionSheetIndex - 1]?.id ?? captionSheetId)}
					onNext={() =>
						(captionSheetId = pendingAttachments[captionSheetIndex + 1]?.id ?? captionSheetId)}
					onRemove={handleSheetRemove}
				/>
				<div class="flex min-w-0 flex-1 flex-col gap-2">
					{#if activeMention && mentionMatches.length > 0}
						<div class="rounded-xl border border-border bg-popover p-1 shadow-lg">
							{#each mentionMatches as candidate, index (candidate.pubkey)}
								<button
									type="button"
									class={`flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm ${index === highlightedMentionIndex ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/60'}`}
									onclick={() => selectMention(candidate)}
								>
									<div class="min-w-0 flex-1">
										<ProfileCard pubkey={candidate.pubkey} mode="compact" profileLink={false} />
										<p class="mt-1 truncate text-xs text-muted-foreground">
											{getMentionHint(candidate)}
										</p>
									</div>
								</button>
							{/each}
						</div>
					{/if}
					{#if activeEmoji && emojiMatches.length > 0}
						<div class="rounded-xl border border-border bg-popover p-1 shadow-lg">
							<div
								bind:this={emojiStrip}
								class="no-scrollbar h-12 overflow-x-auto overscroll-x-contain"
								role="listbox"
								aria-label="Custom emoji suggestions"
							>
								<div class="relative h-full" style={`width: ${emojiStripWidth}px`}>
									{#each emojiVirtualItems as item (item.key)}
										{@const emoji = emojiMatches[item.index]}
										{#if emoji}
											<div
												class="absolute top-0 left-0 flex h-full items-center"
												style={`width: ${item.size}px; transform: translateX(${item.start}px)`}
											>
												<button
													type="button"
													role="option"
													aria-selected={item.index === highlightedEmojiIndex}
													class={`flex h-9 max-w-full items-center gap-2 rounded-lg px-2 text-left text-xs ${item.index === highlightedEmojiIndex ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/60'}`}
													title={`:${emoji.name}:`}
													onmouseenter={() => (highlightedEmojiIndex = item.index)}
													onclick={() => selectEmoji(emoji)}
												>
													<CustomEmoji
														display={{ name: emoji.name, url: emoji.url }}
														gateAutoLoad={false}
														sizeClass="size-6"
													/>
													<span class="max-w-[5.25rem] truncate">:{emoji.name}:</span>
												</button>
											</div>
										{/if}
									{/each}
								</div>
							</div>
						</div>
					{/if}
					{#if expanded || composerOverflows}
						<div class="flex justify-center">
							<Button
								type="button"
								variant="ghost"
								size="icon"
								class="h-8 w-8 rounded-lg"
								onclick={() => (expanded = !expanded)}
								aria-label={expanded ? 'Collapse composer' : 'Expand composer'}
							>
								<ChevronUp class={`size-4 transition-transform ${!expanded ? '' : 'rotate-180'}`} />
							</Button>
						</div>
					{/if}
					<p id="composer-enter-hint" class="sr-only">{enterHint}</p>
					<InputGroup.Root
						class="h-auto min-h-12 items-end gap-1 rounded-3xl border border-border/70 bg-card p-1 shadow-xs has-[textarea]:rounded-3xl"
						onclick={(event) => {
							if (event.target === event.currentTarget) textareaRef?.focus();
						}}
					>
						<InputGroup.Addon align="inline-start" class="h-auto p-0 has-[>button]:ml-0">
							<ChatComposerActions
								onTakePhoto={takePhoto}
								onTakeVideo={takeVideo}
								onPickImage={pickImage}
								onPickDocument={pickDocument}
								onPickGif={() => (gifPickerOpen = true)}
								onPickEmoji={() => (emojiPickerOpen = true)}
								onCreatePoll={() => (pollDialogOpen = true)}
								onCreateEvent={() => (eventDialogOpen = true)}
							/>
						</InputGroup.Addon>
						<InputGroup.Textarea
							bind:ref={textareaRef}
							bind:value
							placeholder="Message"
							aria-label="Message"
							rows={expanded ? 6 : 1}
							wrap="soft"
							enterkeyhint={enterSends ? 'send' : 'enter'}
							aria-describedby="composer-enter-hint"
							{disabled}
							onkeydown={handleKeyDown}
							oninput={handleInput}
							onpaste={handlePaste}
							class={COMPOSER_INPUT_WRAP_CLASS}
							style={`max-height: ${expanded ? 320 : 128}px; min-height: ${expanded ? 144 : 40}px;`}
						/>
					</InputGroup.Root>
				</div>
				{#if showMic}
					<button
						type="button"
						class="flex size-12 shrink-0 touch-none items-center justify-center rounded-full bg-primary text-primary-foreground shadow-sm transition-transform active:scale-95"
						onpointerdown={startVoice}
						aria-label="Hold to record voice note"
						title="Hold to record voice note"
					>
						<Mic class="size-5" />
					</button>
				{:else}
					<Button
						type="submit"
						class="size-12 shrink-0 rounded-full p-0"
						aria-label="Send message"
						title="Send message"
						disabled={disabled ||
							attachmentsProcessing ||
							(!value.trim() && pendingAttachments.length === 0)}
					>
						<SendHorizontal class="size-5" />
					</Button>
				{/if}
			{/if}
		</div>
		<!-- Off-screen sizing mirror for the composer textarea (see resizeTextarea). -->
		<textarea
			bind:this={sizerRef}
			rows="1"
			wrap="soft"
			tabindex="-1"
			aria-hidden="true"
			class={COMPOSER_INPUT_WRAP_CLASS}
			style="position: fixed; top: 0; left: -9999px; width: 0; height: auto; min-height: 0; overflow: hidden; visibility: hidden; pointer-events: none;"
		></textarea>
	</form>
</div>
