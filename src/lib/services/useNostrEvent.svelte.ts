import { eventStore } from '$lib/services/eventStore';
import { ensureNostrEventLoaded } from '$lib/services/loaders.svelte';
import type { NostrEvent } from 'nostr-tools';
import type { AddressPointer, EventPointer } from 'nostr-tools/nip19';

/**
 * Subscribe to a pasted nostr event pointer (nevent/note/naddr) as reactive
 * state, and load it from relays when missing. Same shape as `useProfile`:
 * bridges the RxJS `eventStore.event()` model to Svelte reactivity with an
 * isolated subscription; the model replays cached values synchronously so an
 * already-seen event renders without a skeleton frame. A `undefined` pointer
 * (embeds disabled) binds nothing and fetches nothing. Must be called during
 * component init; read `current` reactively.
 */
export function useNostrEvent(getPointer: () => EventPointer | AddressPointer | undefined): {
	readonly current: NostrEvent | undefined;
} {
	let event = $state<NostrEvent | undefined>(undefined);
	let boundKey = '';
	let sub: { unsubscribe(): void } | undefined;

	const pointerKey = (pointer: EventPointer | AddressPointer) =>
		'id' in pointer
			? `id:${pointer.id}`
			: `addr:${pointer.kind}:${pointer.pubkey}:${pointer.identifier}`;

	const bind = (pointer: EventPointer | AddressPointer | undefined) => {
		if (!pointer) {
			sub?.unsubscribe();
			sub = undefined;
			boundKey = '';
			event = undefined;
			return;
		}
		const key = pointerKey(pointer);
		if (key === boundKey) return;
		sub?.unsubscribe();
		sub = undefined;
		boundKey = key;
		// Reset on pointer change so a stale event never shows for the new target.
		event = undefined;
		ensureNostrEventLoaded(pointer);
		sub = eventStore.event(pointer).subscribe((next) => {
			event = next;
		});
	};

	// Synchronous cached read for the initial pointer; close it immediately so a
	// component destroyed before its effects mount leaves no subscription behind.
	const initialPointer = getPointer();
	if (initialPointer) {
		const seeded = eventStore.event(initialPointer).subscribe((next) => {
			event = next;
		});
		seeded.unsubscribe();
	}

	$effect(() => {
		bind(getPointer());
		return () => {
			sub?.unsubscribe();
			sub = undefined;
			boundKey = '';
		};
	});

	return {
		get current() {
			return event;
		}
	};
}
