import { browser } from '$app/environment';

import {
	MAX_EMOJI_PACKS,
	emojiByName,
	isEmojiUrl,
	isValidEmojiName,
	parseEmojiSetAddress,
	type EmojiPack,
	type EmojiPackAddress
} from '$lib/chat/emoji';
import { manager } from '$lib/services/accountManager.svelte';
import { listEmojiCollection } from '$lib/services/chatEmojiCollection.svelte';
import { parseChatProfileMentions } from '$lib/services/chatMentions';
import { safeNormalizePubKey } from '$lib/utils';
import { notifyEmojiPacksChanged } from '$lib/services/chatEmojiSyncEvents';
import { syncDeviceTag, type Lww } from '$lib/services/syncDocLww';
import {
	addedPackEntries,
	decodeEmojiPackDoc,
	encodeEmojiPackDoc,
	encodeEmojiRows,
	emptyPackDoc,
	mergeEmojiPackDocs,
	packEntryToPack,
	pruneEmojiPackDoc,
	putEmojiPack,
	removeEmojiPackFromDoc,
	type PackDoc
} from '$lib/services/emojiPackDoc';

const STORAGE_KEY = 'cordn-chat-emoji-packs';
const DOC_STORAGE_KEY = 'cordn-chat-emoji-pack-doc';

export interface EmojiPackSource {
	name: string;
	url: string;
	coordinate: string;
	/** A collected picture's own bytes: sending one never calls its old host. */
	bytes?: Uint8Array;
	mime?: string;
}

export type EmojiPackError = 'address' | 'exists' | 'full' | 'missing' | 'signed-out';

export type AddEmojiPackResult = { pack: EmojiPack } | { error: EmojiPackError };

export type FetchEmojiPackResult = { pack: EmojiPack } | { error: 'address' | 'missing' };

/** The copy shown when a pack cannot be added. */
export const EMOJI_PACK_ERRORS: Record<EmojiPackError, string> = {
	address: 'Paste an naddr or a 30030: coordinate.',
	exists: 'That pack is already added.',
	full: 'You have reached the pack limit. Remove one first.',
	missing: 'The pack could not be found on the relays.',
	'signed-out': 'Log in to add emoji packs.'
};

const store = $state<{
	owner: string;
	packs: EmojiPack[];
	doc: PackDoc;
	relayHints: Record<string, string[]>;
}>({ owner: '', packs: [], doc: emptyPackDoc(), relayHints: {} });
let docPersisted = false;

function storageKey(ownerPubkey: string): string {
	return `${STORAGE_KEY}:${ownerPubkey}`;
}

function docStorageKey(ownerPubkey: string): string {
	return `${DOC_STORAGE_KEY}:${ownerPubkey}`;
}

function activeOwner(): string {
	const pubkey = manager.getActive()?.pubkey;
	return pubkey ? safeNormalizePubKey(pubkey) : '';
}

function isStoredPack(value: unknown): value is EmojiPack {
	if (!value || typeof value !== 'object') return false;
	const pack = value as Partial<EmojiPack>;
	return (
		typeof pack.coordinate === 'string' &&
		/^30030:[0-9a-f]{64}:/.test(pack.coordinate) &&
		typeof pack.title === 'string' &&
		Array.isArray(pack.emoji) &&
		pack.emoji.every(
			(emoji) =>
				emoji &&
				typeof emoji === 'object' &&
				typeof emoji.name === 'string' &&
				isValidEmojiName(emoji.name) &&
				typeof emoji.url === 'string' &&
				isEmojiUrl(emoji.url)
		) &&
		(pack.relays === undefined ||
			(Array.isArray(pack.relays) && pack.relays.every((relay) => typeof relay === 'string')))
	);
}

function readLegacyPacks(ownerPubkey: string): EmojiPack[] {
	if (!browser || !ownerPubkey) return [];
	try {
		const raw = localStorage.getItem(storageKey(ownerPubkey));
		const parsed: unknown = raw ? JSON.parse(raw) : [];
		return Array.isArray(parsed) ? parsed.filter(isStoredPack) : [];
	} catch {
		return [];
	}
}

function hintsFromPacks(packs: EmojiPack[]): Record<string, string[]> {
	const hints: Record<string, string[]> = {};
	for (const pack of packs) {
		if (pack.relays?.length) hints[pack.coordinate] = [...pack.relays];
	}
	return hints;
}

function docFromLegacyPacks(packs: EmojiPack[], nowSeconds: number, by: string): PackDoc {
	const stamp = { at: nowSeconds, by };
	const seen = new Set<string>();
	const entries = [];
	for (const pack of packs) {
		if (seen.has(pack.coordinate)) continue;
		seen.add(pack.coordinate);
		const title: Lww<string> = { value: pack.title, stamp };
		entries.push({
			coordinate: pack.coordinate,
			title,
			emoji: { value: encodeEmojiRows(pack.emoji), stamp },
			removed: { value: false, stamp }
		});
	}
	return { packs: entries };
}

function projectPacks(doc: PackDoc, hints: Record<string, string[]>): EmojiPack[] {
	return addedPackEntries(doc).map((entry) => {
		const pack = packEntryToPack(entry);
		const relays = hints[entry.coordinate];
		return relays?.length ? { ...pack, relays: [...relays] } : pack;
	});
}

function readPackStateForOwner(ownerPubkey: string): {
	doc: PackDoc;
	hints: Record<string, string[]>;
} {
	if (!browser || !ownerPubkey) return { doc: emptyPackDoc(), hints: {} };
	const legacy = readLegacyPacks(ownerPubkey);
	const hints = hintsFromPacks(legacy);
	let docRaw: string | null;
	try {
		docRaw = localStorage.getItem(docStorageKey(ownerPubkey));
	} catch {
		docRaw = null;
	}
	if (docRaw !== null) {
		return { doc: decodeEmojiPackDoc(docRaw), hints };
	}
	return {
		doc: docFromLegacyPacks(legacy, Math.floor(Date.now() / 1000), syncDeviceTag()),
		hints
	};
}

function readEmojiPacksForOwner(ownerPubkey: string): EmojiPack[] {
	if (!browser || !ownerPubkey) return [];
	const { doc, hints } = readPackStateForOwner(ownerPubkey);
	return projectPacks(doc, hints);
}

/** Load the active account's packs. Must run outside a derived/template read. */
export function loadEmojiPacksForOwner(ownerPubkey?: string): void {
	store.owner = ownerPubkey ? safeNormalizePubKey(ownerPubkey) : '';
	if (!store.owner) {
		docPersisted = false;
		store.doc = emptyPackDoc();
		store.relayHints = {};
		store.packs = [];
		return;
	}
	let hadDoc: boolean;
	try {
		hadDoc = localStorage.getItem(docStorageKey(store.owner)) !== null;
	} catch {
		hadDoc = false;
	}
	const { doc, hints } = readPackStateForOwner(store.owner);
	docPersisted = hadDoc;
	store.doc = doc;
	store.relayHints = hints;
	store.packs = projectPacks(doc, hints);
}

function ensureEmojiPacksForActiveAccount(): void {
	const owner = activeOwner();
	if (store.owner !== owner) loadEmojiPacksForOwner(owner);
}

/** The active account's packs. Pure: account changes load through the watch. */
export function listEmojiPacks(): EmojiPack[] {
	const owner = activeOwner();
	return owner === store.owner ? store.packs : readEmojiPacksForOwner(owner);
}

function saveDoc(doc: PackDoc): void {
	store.doc = doc;
	store.packs = projectPacks(doc, store.relayHints).sort(
		(a, b) =>
			a.title.toLowerCase().localeCompare(b.title.toLowerCase()) ||
			a.coordinate.localeCompare(b.coordinate)
	);
	if (browser && store.owner) {
		try {
			localStorage.setItem(docStorageKey(store.owner), encodeEmojiPackDoc(doc));
			docPersisted = true;
			// Keep the legacy per-owner array in step for compatibility/rollback.
			localStorage.setItem(storageKey(store.owner), JSON.stringify(store.packs));
		} catch {
			// Storage full/blocked: the list still works for this session.
		}
	}
}

/** Current LWW document for sync (loads the active owner if needed). */
export function getEmojiPackDocForSync(): PackDoc {
	ensureEmojiPacksForActiveAccount();
	return store.doc;
}

/**
 * Merge a document another device published into the local copy, prune stale
 * tombstones, and persist only when something changed. Returns true when local
 * changed. Mirrors Staircase's EmojiPackService.mergeIn.
 */
export function mergeEmojiPackDocFromRemote(theirs: PackDoc, nowSeconds: number): boolean {
	const owner = activeOwner();
	if (!owner) return false;
	ensureEmojiPacksForActiveAccount();
	if (store.owner !== owner) return false;
	const merged = pruneEmojiPackDoc(mergeEmojiPackDocs(theirs, store.doc), nowSeconds);
	const changed = encodeEmojiPackDoc(merged) !== encodeEmojiPackDoc(store.doc);
	if (!changed) {
		if (!docPersisted) saveDoc(merged);
		return false;
	}
	const liveCoordinates = new Set(merged.packs.map((entry) => entry.coordinate));
	const hints: Record<string, string[]> = {};
	for (const [coordinate, relays] of Object.entries(store.relayHints)) {
		if (liveCoordinates.has(coordinate)) hints[coordinate] = relays;
	}
	store.relayHints = hints;
	saveDoc(merged);
	return true;
}

/** The emoji of every active pack plus the collected ones, by shortcode. A
 *  collected emoji WINS a name collision: it is the one saved on purpose, and
 *  it is the only one that can be sent without its original host. */
export function packEmojiByName(): Map<string, EmojiPackSource> {
	const out = new Map<string, EmojiPackSource>();
	for (const item of listEmojiCollection()) {
		out.set(item.name, {
			name: item.name,
			url: item.url,
			coordinate: 'collection',
			bytes: item.bytes,
			mime: item.mime
		});
	}
	for (const [name, emoji] of emojiByName(listEmojiPacks())) {
		if (!out.has(name)) out.set(name, emoji);
	}
	return out;
}

/** Plain `emoji` tags for a local preview of `content` (before emoji-media exists). */
export function emojiDisplayTags(content: string): string[][] {
	return emojiSourcesForContent(content).map((emoji) => [
		'emoji',
		emoji.name,
		emoji.url,
		emoji.coordinate
	]);
}

/**
 * The pack emoji a message's content actually names, each once, in text order.
 * Shared with rendering so a shortcode inside a URL stays a URL and is not
 * fetched or encrypted for nothing.
 */
export function emojiSourcesForContent(content: string): EmojiPackSource[] {
	const byName = packEmojiByName();
	if (byName.size === 0) return [];
	const displays = new Map<string, { name: string; url: string }>();
	for (const emoji of byName.values()) {
		displays.set(emoji.name, { name: emoji.name, url: emoji.url });
	}
	const out: EmojiPackSource[] = [];
	const seen = new Set<string>();
	for (const part of parseChatProfileMentions(content, displays)) {
		if (part.type !== 'emoji' || seen.has(part.name)) continue;
		const emoji = byName.get(part.name);
		if (!emoji) continue;
		seen.add(part.name);
		out.push({ ...emoji });
	}
	return out;
}

/** Fetch a pack without saving it, so settings can preview before importing. */
export async function fetchEmojiPack(input: string): Promise<FetchEmojiPackResult> {
	const address = parseEmojiSetAddress(input);
	if (!address) return { error: 'address' };

	let pack: EmojiPack | null = null;
	try {
		const [{ queryClient }, { emojiSetQueryOptions }] = await Promise.all([
			import('$lib/query-client'),
			import('$lib/queries/chatEmojiQueries')
		]);
		pack = await queryClient.fetchQuery({ ...emojiSetQueryOptions(address), staleTime: 0 });
	} catch {
		// A relay timeout and a removed set are the same thing to the person adding it.
	}
	if (!pack) return { error: 'missing' };
	return { pack: { ...pack, ...(address.relays.length ? { relays: address.relays } : {}) } };
}

/** Save a pack that is already in hand (preview, or a chat card's event). */
export function addEmojiPackSnapshot(pack: EmojiPack): AddEmojiPackResult {
	const owner = activeOwner();
	if (!owner) return { error: 'signed-out' };
	ensureEmojiPacksForActiveAccount();
	const added = addedPackEntries(store.doc);
	if (added.some((entry) => entry.coordinate === pack.coordinate)) {
		return { error: 'exists' };
	}
	if (added.length >= MAX_EMOJI_PACKS) return { error: 'full' };
	const next = putEmojiPack(
		store.doc,
		{ coordinate: pack.coordinate, title: pack.title, emoji: pack.emoji },
		Math.floor(Date.now() / 1000),
		syncDeviceTag()
	);
	if (!next) return { error: 'full' };
	if (pack.relays?.length)
		store.relayHints = { ...store.relayHints, [pack.coordinate]: [...pack.relays] };
	saveDoc(next);
	notifyEmojiPacksChanged();
	return { pack };
}

export interface EmojiListPacks {
	packs: EmojiPack[];
	/** Pointers whose set could not be read from any relay. */
	missing: number;
}

export interface EmojiListImport extends EmojiListPacks {
	/** Resolved packs left unwritten: the pack limit, or another account became active. */
	blocked: number;
}

/**
 * Resolve a published list's pointers through the same per-set query the
 * settings preview uses, so a pack already in hand costs no request. Pointers
 * past the pack limit are left alone: the list could never be imported whole.
 * `refresh` re-asks for sets already cached as missing (the retry affordance).
 */
export async function fetchEmojiPacksFromList(
	addresses: EmojiPackAddress[],
	{ refresh = false }: { refresh?: boolean } = {}
): Promise<EmojiListPacks> {
	const requested = addresses.slice(0, MAX_EMOJI_PACKS);
	const [{ queryClient }, { emojiSetQueryOptions }] = await Promise.all([
		import('$lib/query-client'),
		import('$lib/queries/chatEmojiQueries')
	]);
	const results = await Promise.allSettled(
		requested.map(async (address) => {
			const options = emojiSetQueryOptions(address);
			const pack = await queryClient.fetchQuery(refresh ? { ...options, staleTime: 0 } : options);
			return pack
				? { ...pack, ...(address.relays.length ? { relays: address.relays } : {}) }
				: null;
		})
	);
	const packs: EmojiPack[] = [];
	let missing = 0;
	for (const result of results) {
		if (result.status === 'fulfilled' && result.value) packs.push(result.value);
		else missing += 1;
	}
	return { packs, missing };
}

/**
 * Resolve a published list and write it into the active account's packs, so
 * its shortcodes work right away. A list belongs to the account it was read
 * for: if that account changed while the relays answered, nothing is written.
 */
export async function importEmojiPacksFromList(
	addresses: EmojiPackAddress[],
	ownerPubkey: string,
	{ refresh = false }: { refresh?: boolean } = {}
): Promise<EmojiListImport> {
	const result = await fetchEmojiPacksFromList(addresses, { refresh });
	if (activeOwner() !== safeNormalizePubKey(ownerPubkey)) {
		return { ...result, blocked: result.packs.length };
	}
	let blocked = 0;
	for (const pack of result.packs) {
		const imported = addEmojiPackSnapshot(pack);
		if ('error' in imported && imported.error !== 'exists') blocked += 1;
	}
	return { ...result, blocked };
}

export async function addEmojiPack(input: string): Promise<AddEmojiPackResult> {
	const owner = activeOwner();
	if (!owner) return { error: 'signed-out' };
	const fetched = await fetchEmojiPack(input);
	if ('error' in fetched) return fetched;
	if (activeOwner() !== owner) return { error: 'signed-out' };
	return addEmojiPackSnapshot(fetched.pack);
}

export function removeEmojiPack(coordinate: string): void {
	ensureEmojiPacksForActiveAccount();
	const next = removeEmojiPackFromDoc(
		store.doc,
		coordinate,
		Math.floor(Date.now() / 1000),
		syncDeviceTag()
	);
	if (next === store.doc) return;
	const hints = { ...store.relayHints };
	delete hints[coordinate];
	store.relayHints = hints;
	saveDoc(next);
	notifyEmojiPacksChanged();
}

export function deleteEmojiPacksForOwner(ownerPubkey: string): void {
	if (!browser) return;
	const owner = safeNormalizePubKey(ownerPubkey);
	localStorage.removeItem(storageKey(owner));
	localStorage.removeItem(docStorageKey(owner));
	if (store.owner === owner) {
		store.owner = '';
		store.packs = [];
		store.doc = emptyPackDoc();
		store.relayHints = {};
		docPersisted = false;
	}
}
