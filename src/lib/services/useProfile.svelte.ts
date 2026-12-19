import { eventStore } from '$lib/services/eventStore';
import { ProfileModel } from 'applesauce-core/models';
import type { ProfileContent } from 'applesauce-core/helpers';

/**
 * Subscribe to a single pubkey's profile into reactive state.
 *
 * Bridges the RxJS observable returned by `eventStore.model()` to Svelte
 * reactivity with an isolated per-call subscription. This avoids the
 * cross-instance leak of the `$profile` auto-subscription on an observable held
 * in a `$derived` (one resolved name would bleed into every other card).
 * Companion to `useProfileHints`, which does the same for a list of pubkeys.
 *
 * Does not fetch — pair with `ensureProfileLoaded` when a metadata fetch is
 * needed. Must be called during component init (it registers an `$effect`);
 * read `current` reactively in templates/deriveds.
 */
export function useProfile(getPubkey: () => string): {
	readonly current: ProfileContent | undefined;
} {
	let profile = $state<ProfileContent | undefined>(undefined);
	let boundPubkey = '';
	let sub: { unsubscribe(): void } | undefined;

	const bind = (pubkey: string) => {
		if (pubkey === boundPubkey) return;
		sub?.unsubscribe();
		sub = undefined;
		boundPubkey = pubkey;
		// Reset on pubkey change so a stale profile never shows for the new key.
		profile = undefined;
		// Empty key means "no subject" (e.g., a chat row's unset system committer/
		// target): skip the store subscription entirely — message lists mount one
		// of these per row, so the no-op case must not allocate an RxJS subject.
		if (!pubkey) return;
		sub = eventStore.model(ProfileModel, pubkey).subscribe((p) => {
			profile = p;
		});
	};

	// Synchronous cached read for the initial pubkey so a profile seen before
	// resolves before the first paint. This subscription is closed immediately:
	// a component destroyed before its effects mount (virtualized rows) never
	// gets an onDestroy/effect cleanup, so a long-lived seed subscription would
	// leak the component's closure chain.
	const seed = (pubkey: string) => {
		if (!pubkey) return;
		const seeded = eventStore.model(ProfileModel, pubkey).subscribe((p) => {
			profile = p;
		});
		seeded.unsubscribe();
	};
	seed(getPubkey());

	// Live binding + cleanup live inside the effect, which only runs after mount
	// and whose teardown Svelte always runs when the component is destroyed.
	$effect(() => {
		bind(getPubkey());
		return () => {
			sub?.unsubscribe();
			sub = undefined;
			boundPubkey = '';
		};
	});

	return {
		get current() {
			return profile;
		}
	};
}
