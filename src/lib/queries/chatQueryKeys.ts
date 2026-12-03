import { normalizePubkeyReference } from '@cordn/core';
import { normalizePubKey } from '$lib/utils';

const allCoordinators = 'all-coordinators';

function normalizeQueryCoordinatorKey(coordinatorKey?: string): string {
	return coordinatorKey?.trim() ? normalizePubKey(coordinatorKey) : allCoordinators;
}

export const chatQueryKeys = {
	all: ['chat'] as const,
	// `hints` is part of the key so an nprofile/NIP-05 deep link (which carries
	// relay hints) dedups separately from the default metadataRelays lookup.
	profile: (pubkey: string, hints: readonly string[] = []) =>
		[...chatQueryKeys.all, 'profile', normalizePubKey(pubkey), hints] as const,
	userRelayList: (pubkey: string) =>
		[...chatQueryKeys.all, 'user-relay-list', normalizePubKey(pubkey)] as const,
	account: (stablePubkey: string) =>
		[...chatQueryKeys.all, 'account', normalizePubKey(stablePubkey)] as const,
	coordinators: (stablePubkey: string) =>
		[...chatQueryKeys.account(stablePubkey), 'coordinators'] as const,
	coordinator: (stablePubkey: string, coordinatorKey?: string) =>
		[
			...chatQueryKeys.coordinators(stablePubkey),
			normalizeQueryCoordinatorKey(coordinatorKey)
		] as const,
	availableKeyPackages: (
		stablePubkey: string,
		coordinatorKey?: string,
		search?: readonly string[],
		limit?: number
	) =>
		[
			...chatQueryKeys.coordinator(stablePubkey, coordinatorKey),
			'available-key-packages',
			...(search ? [[...search].map(normalizePubkeyReference).sort()] : []),
			...(limit === undefined ? [] : [limit])
		] as const,
	/** Explicit Brainstorm name search; cached per account so repeats do not re-ask the relay. */
	peopleSearch: (stablePubkey: string, query: string) =>
		[...chatQueryKeys.account(stablePubkey), 'people-search', query.trim().toLowerCase()] as const,
	welcomeNotifications: (stablePubkey: string, coordinatorKey?: string) =>
		[...chatQueryKeys.coordinator(stablePubkey, coordinatorKey), 'welcome-notifications'] as const,
	joinRequests: (stablePubkey: string, coordinatorKey?: string) =>
		[...chatQueryKeys.coordinator(stablePubkey, coordinatorKey), 'join-requests'] as const,
	/**
	 * NIP-05 / shortname → pubkey resolution. This is a public DNS lookup
	 * (`.well-known/nostr.json`), identical for every account, so it is
	 * deliberately NOT scoped under account(...) — unlike the private remote
	 * reads above (AGENTS.md).
	 */
	profileIdentifier: (identifier: string) =>
		[...chatQueryKeys.all, 'profile-identifier', identifier.trim().toLowerCase()] as const,
	/**
	 * GIF search (gifs.nostr.build public API). Account-independent like
	 * profileIdentifier: one shared query space, keyed by the trimmed query.
	 */
	gifSearch: (query: string) => [...chatQueryKeys.all, 'gif-search', query] as const,
	/** A public NIP-30 kind 30030 emoji set. Not account-scoped: the set is the same for everyone. */
	emojiSet: (pubkey: string, identifier: string) =>
		[...chatQueryKeys.all, 'emoji-set', normalizePubKey(pubkey), identifier] as const,
	/** A public NIP-51 kind 10030 emoji list. Account-independent, like the sets it points at. */
	emojiList: (pubkey: string) =>
		[...chatQueryKeys.all, 'emoji-list', normalizePubKey(pubkey)] as const
} as const;
