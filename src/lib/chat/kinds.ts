/**
 * Kind catalog and categorization for chat messages.
 *
 * Single source of truth for every kind number. Import from here — never inline
 * a magic number. See `src/lib/chat/README.md` for the rendering model.
 */

/** Synthetic, non-Nostr messages derived from MLS commits (member add/remove,
 *  metadata changes). Carried in the same `kind` field as real Nostr kinds. */
export const SYSTEM_MESSAGE_KIND = -1;

/** Real Nostr/Cordn application kinds rendered in the chat. */
export const ChatKinds = {
	Text: 9,
	ThreadReply: 1111,
	Reaction: 7,
	Edit: 1010,
	Deletion: 5,
	/** Group-scoped pin/unpin of an existing message. Carries an `op` tag
	 *  (`add` | `remove`); the active pin set is derived last-write-wins. */
	Pin: 1011,
	/** NIP-53 interactive room carried as a sealed Cordn group message. */
	Call: 30312,
	/** NIP-88 poll: `content` = question, `option`/`polltype`/`endsAt` tags.
	 *  See `src/lib/chat/polls.ts`. */
	Poll: 1068,
	/** NIP-88 poll response: `response` tags select option ids of the poll in
	 *  its `e` tag. Never renders as a row — it is the poll's sparse aggregate. */
	PollResponse: 1018,
	/** NIP-52 date-based calendar event (all-day / multi-day). Addressable by
	 *  `(kind, author, d)`: a newer revision replaces the older one. See
	 *  `src/lib/chat/calendar.ts`. */
	CalendarDate: 31922,
	/** NIP-52 time-based calendar event. */
	CalendarTime: 31923,
	/** NIP-52 RSVP: the calendar event's sparse aggregate, like a poll response.
	 *  Never renders as a row. */
	CalendarRsvp: 31925
} as const;

/** Every kind this client understands: its own kinds plus the synthetic
 *  system kind. See `isShownMessage`. */
const KNOWN_KINDS = new Set<number>([SYSTEM_MESSAGE_KIND, ...Object.values(ChatKinds)]);

export function isKnownKind(kind: number): boolean {
	return KNOWN_KINDS.has(kind);
}

/** NIP-31 `alt` summary, trimmed; `undefined` when absent or blank. */
export function getAltText(tags: readonly string[][] | undefined): string | undefined {
	const alt = tags?.find((tag) => tag[0] === 'alt')?.[1]?.trim();
	return alt || undefined;
}

/** Only known kinds are shown, plus unknown kinds that carry a NIP-31 `alt`
 *  summary (rendered as that text). Anything else (another client's control
 *  traffic, e.g. Staircase's 1012-1014) is stored but silent: never a stream
 *  row, never unread, never a mention, a preview or a notification, and it
 *  never moves its group's activity time. A new kind gets a real view by
 *  joining `ChatKinds`, with a renderer in `registry.ts`. */
export function isShownMessage(message: { kind: number; tags?: readonly string[][] }): boolean {
	return KNOWN_KINDS.has(message.kind) || getAltText(message.tags) !== undefined;
}

/** Annotation kinds never render as a row — they mutate a primary message
 *  (reactions, edits, deletes) and are folded into its view model. */
const ANNOTATION_KINDS = new Set<number>([
	ChatKinds.Reaction,
	ChatKinds.Edit,
	ChatKinds.Deletion,
	ChatKinds.Pin
]);

export function isAnnotationKind(kind: number): boolean {
	return ANNOTATION_KINDS.has(kind);
}

export function isSystemKind(kind: number): boolean {
	return kind === SYSTEM_MESSAGE_KIND;
}

/** Known kinds that never render as a stream row: annotation kinds plus
 *  kind-specific sparse aggregates (poll responses, calendar RSVPs) that only
 *  feed their owning kind's renderer via a self-query. Unlike silent messages
 *  they still count as activity. */
export function isStreamHiddenKind(kind: number): boolean {
	return (
		isAnnotationKind(kind) || kind === ChatKinds.PollResponse || kind === ChatKinds.CalendarRsvp
	);
}
