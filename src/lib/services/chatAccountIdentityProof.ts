import { getEventHash, verifyEvent, type NostrEvent } from 'nostr-tools';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import {
	getOwnLeafNode,
	nodeTypes,
	type ClientState,
	type LeafNode,
	type LeafNodeExtension
} from 'ts-mls';
import {
	APP_DATA_DICTIONARY_EXTENSION_TYPE,
	decodeAppDataDictionary,
	decodeVarBytes,
	encodeAppDataDictionaryExtension,
	encodeVarBytes,
	ensureAppDataDictionaryCapability,
	type LeafNodeProofPatch
} from '$lib/services/chatMlsUtils';

const ACCOUNT_IDENTITY_PROOF_COMPONENT_ID = 0x8009;
const APP_COMPONENTS_COMPONENT_ID = 0x0001;
const ACCOUNT_PROOF_KIND = 450;
const ACCOUNT_PROOF_CONTENT = 'Authorize this MLS leaf key for my account';
const LEGACY_ACCOUNT_PROOF_D_TAG = 'marmot.account-identity-proof.v2';
const LEGACY_ACCOUNT_PROOF_CONTENT = 'Authorize this MLS leaf key for my Marmot account';
export const ACCOUNT_PROOF_BYTE_LENGTH = 104;
const MAX_CREATED_AT = 9_007_199_254_740_991n;
const HEX_64 = /^[0-9a-f]{64}$/;
const HEX_128 = /^[0-9a-f]{128}$/i;
const VERDICT_CACHE_LIMIT = 4096;
const LOCAL_CACHE_LIMIT = 50;
const localProofKey = (accountHex: string) =>
	`cordn.accountIdentityProofs.${accountHex.toLowerCase()}`;

const utf8 = new TextDecoder();
const verdictCache = new Map<string, boolean>();
const memoryProofCache = new Map<string, Map<string, string>>();
interface AccountProofTreeSummary {
	confirmed: ReadonlySet<string>;
	unconfirmed: ReadonlySet<string>;
}
let treeSummaryCache = new WeakMap<object, AccountProofTreeSummary>();

export interface AccountProofSigner {
	signEvent(template: {
		kind: number;
		created_at: number;
		tags: string[][];
		content: string;
	}): Promise<NostrEvent>;
}

export function accountProofTags(mlsSignatureKey: Uint8Array): string[][] {
	return [
		['component', '0x8009'],
		['ciphersuite', '0x0001'],
		['signature_scheme', '0x0807'],
		['mls_signature_key', bytesToHex(mlsSignatureKey)]
	];
}

export function encodeAccountProof(
	accountHex: string,
	createdAt: number,
	signature: Uint8Array
): Uint8Array {
	const normalized = accountHex.trim().toLowerCase();
	if (!HEX_64.test(normalized)) throw new Error('Invalid account pubkey');
	if (
		!Number.isSafeInteger(createdAt) ||
		BigInt(createdAt) < 1n ||
		BigInt(createdAt) > MAX_CREATED_AT
	) {
		throw new Error('created_at out of range');
	}
	if (signature.length !== 64) throw new Error('Invalid proof signature length');
	const out = new Uint8Array(ACCOUNT_PROOF_BYTE_LENGTH);
	out.set(hexToBytes(normalized), 0);
	new DataView(out.buffer).setBigUint64(32, BigInt(createdAt), false);
	out.set(signature, 40);
	return out;
}

export function decodeAccountProof(
	bytes: Uint8Array
): { accountHex: string; createdAt: number; signature: Uint8Array } | null {
	if (bytes.length !== ACCOUNT_PROOF_BYTE_LENGTH) return null;
	const createdAt = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(
		32,
		false
	);
	if (createdAt < 1n || createdAt > MAX_CREATED_AT) return null;
	return {
		accountHex: bytesToHex(bytes.slice(0, 32)),
		createdAt: Number(createdAt),
		signature: bytes.slice(40, ACCOUNT_PROOF_BYTE_LENGTH)
	};
}

function encodeComponentsList(ids: Iterable<number>): Uint8Array {
	const sorted = [...new Set(ids)].sort((a, b) => a - b);
	const bytes = new Uint8Array(sorted.length * 2);
	const view = new DataView(bytes.buffer);
	sorted.forEach((id, index) => view.setUint16(index * 2, id, false));
	return encodeVarBytes(bytes);
}

function decodeComponentsList(value: Uint8Array | undefined): number[] | null {
	if (!value) return [];
	try {
		const [payload, end] = decodeVarBytes(value, 0);
		if (end !== value.length || payload.length % 2 !== 0) return null;
		const ids: number[] = [];
		const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
		for (let offset = 0; offset < payload.length; offset += 2) {
			const id = view.getUint16(offset, false);
			if (ids.length > 0 && id <= ids[ids.length - 1]) return null;
			ids.push(id);
		}
		return ids;
	} catch {
		return null;
	}
}

/** AppDataDictionary entries holding `0x8009` and listing it in `app_components`. */
export function buildProofLeafExtensions(
	proof: Uint8Array,
	existing: readonly LeafNodeExtension[] = []
): LeafNodeExtension[] {
	if (proof.length !== ACCOUNT_PROOF_BYTE_LENGTH) throw new Error('Invalid proof length');
	const dictionaries = existing.filter(
		(extension) => extension.extensionType === APP_DATA_DICTIONARY_EXTENSION_TYPE
	);
	const decoded =
		dictionaries.length === 1 ? decodeAppDataDictionary(dictionaries[0].extensionData) : null;
	const dictionary = decoded ?? new Map<number, Uint8Array>();
	const supported = decodeComponentsList(dictionary.get(APP_COMPONENTS_COMPONENT_ID)) ?? [];
	dictionary.set(
		APP_COMPONENTS_COMPONENT_ID,
		encodeComponentsList([...supported, ACCOUNT_IDENTITY_PROOF_COMPONENT_ID])
	);
	dictionary.set(ACCOUNT_IDENTITY_PROOF_COMPONENT_ID, proof);
	return [
		...existing.filter(
			(extension) => extension.extensionType !== APP_DATA_DICTIONARY_EXTENSION_TYPE
		),
		encodeAppDataDictionaryExtension(dictionary)
	];
}

export function accountProofOfLeaf(
	leafExtensions: readonly LeafNodeExtension[]
): Uint8Array | null {
	const dictionaries = leafExtensions.filter(
		(extension) => extension.extensionType === APP_DATA_DICTIONARY_EXTENSION_TYPE
	);
	if (dictionaries.length !== 1) return null;
	return (
		decodeAppDataDictionary(dictionaries[0].extensionData)?.get(
			ACCOUNT_IDENTITY_PROOF_COMPONENT_ID
		) ?? null
	);
}

function verifyAccountProofWording(
	identityHex: string,
	mlsSignatureKey: Uint8Array,
	proof: Uint8Array,
	legacy: boolean
): boolean {
	const account = identityHex.trim().toLowerCase();
	if (!HEX_64.test(account)) return false;
	const cacheKey = `${legacy ? 'legacy:' : ''}${account}:${bytesToHex(mlsSignatureKey)}:${bytesToHex(proof)}`;
	const cached = verdictCache.get(cacheKey);
	if (cached !== undefined) return cached;

	let result = false;
	try {
		const decoded = decodeAccountProof(proof);
		if (decoded && decoded.accountHex === account) {
			const unsigned = {
				pubkey: account,
				created_at: decoded.createdAt,
				kind: ACCOUNT_PROOF_KIND,
				tags: legacy
					? [['d', LEGACY_ACCOUNT_PROOF_D_TAG], ...accountProofTags(mlsSignatureKey)]
					: accountProofTags(mlsSignatureKey),
				content: legacy ? LEGACY_ACCOUNT_PROOF_CONTENT : ACCOUNT_PROOF_CONTENT
			};
			// Fresh literal: nostr-tools memoizes verifyEvent on a symbol of the object.
			result = verifyEvent({
				...unsigned,
				id: getEventHash(unsigned),
				sig: bytesToHex(decoded.signature)
			});
		}
	} catch {
		result = false;
	}

	if (verdictCache.size >= VERDICT_CACHE_LIMIT) {
		const drop = [...verdictCache.keys()].slice(0, VERDICT_CACHE_LIMIT / 4);
		for (const key of drop) verdictCache.delete(key);
	}
	verdictCache.set(cacheKey, result);
	return result;
}

export function verifyAccountIdentityProofBytes(
	identityHex: string,
	mlsSignatureKey: Uint8Array,
	proof: Uint8Array
): boolean {
	return verifyAccountProofWording(identityHex, mlsSignatureKey, proof, false);
}

export function verifyLeafAccountIdentityProof(
	identityHex: string,
	mlsSignatureKey: Uint8Array,
	leafExtensions: readonly LeafNodeExtension[]
): boolean {
	const proof = accountProofOfLeaf(leafExtensions);
	return proof !== null && verifyAccountIdentityProofBytes(identityHex, mlsSignatureKey, proof);
}

/** Member display only: current wording or Staircase 0.1.63/0.1.64's Marmot wording. */
function isMemberLeafConfirmed(identity: string, leaf: LeafNode): boolean {
	if (verifyLeafAccountIdentityProof(identity, leaf.signaturePublicKey, leaf.extensions))
		return true;
	const proof = accountProofOfLeaf(leaf.extensions);
	return (
		proof !== null && verifyAccountProofWording(identity, leaf.signaturePublicKey, proof, true)
	);
}

function sameTags(actual: unknown, expected: string[][]): boolean {
	return (
		Array.isArray(actual) &&
		actual.length === expected.length &&
		actual.every(
			(tag, index) =>
				Array.isArray(tag) &&
				tag.length === expected[index].length &&
				tag.every((value, field) => value === expected[index][field])
		)
	);
}

export async function requestAccountIdentityProof(
	signer: AccountProofSigner,
	accountHex: string,
	mlsSignatureKey: Uint8Array,
	createdAt = Math.floor(Date.now() / 1000)
): Promise<Uint8Array> {
	const account = accountHex.trim().toLowerCase();
	if (!HEX_64.test(account)) throw new Error('Invalid account pubkey');
	const template = {
		kind: ACCOUNT_PROOF_KIND,
		created_at: createdAt,
		tags: accountProofTags(mlsSignatureKey),
		content: ACCOUNT_PROOF_CONTENT
	};
	const event = await signer.signEvent(template);
	if (
		!event ||
		typeof event.pubkey !== 'string' ||
		event.pubkey.toLowerCase() !== account ||
		event.created_at !== createdAt ||
		event.kind !== ACCOUNT_PROOF_KIND ||
		event.content !== template.content ||
		!sameTags(event.tags, template.tags) ||
		typeof event.id !== 'string' ||
		typeof event.sig !== 'string' ||
		!HEX_128.test(event.sig)
	) {
		throw new Error('The signer changed the identity proof event');
	}
	const id = getEventHash({ pubkey: account, ...template });
	if (event.id.toLowerCase() !== id) {
		throw new Error('The signer returned a different event id');
	}
	let signatureValid: boolean;
	try {
		signatureValid = verifyEvent({ pubkey: account, ...template, id, sig: event.sig });
	} catch {
		signatureValid = false;
	}
	if (!signatureValid) throw new Error('Invalid proof signature');
	return encodeAccountProof(account, createdAt, hexToBytes(event.sig.toLowerCase()));
}

function readStoredProofMap(accountHex: string): Record<string, string> {
	let fromDisk: Record<string, string> = {};
	try {
		if (typeof localStorage !== 'undefined') {
			const raw = localStorage.getItem(localProofKey(accountHex));
			if (raw) {
				const parsed = JSON.parse(raw) as unknown;
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
					fromDisk = Object.fromEntries(
						Object.entries(parsed as Record<string, unknown>).filter(
							(entry): entry is [string, string] => typeof entry[1] === 'string'
						)
					);
				}
			}
		}
	} catch {
		// Fall back to the session memory copy.
	}
	return { ...fromDisk, ...Object.fromEntries(memoryProofCache.get(accountHex) ?? []) };
}

/** Returns a cached, signature-verified proof for this leaf key, if we minted one. */
export function getCachedOwnProof(
	accountHex: string,
	mlsSignatureKey: Uint8Array
): Uint8Array | null {
	const account = accountHex.trim().toLowerCase();
	const record = readStoredProofMap(account)[bytesToHex(mlsSignatureKey)];
	if (!record || record.length !== ACCOUNT_PROOF_BYTE_LENGTH * 2) return null;
	try {
		const bytes = hexToBytes(record);
		return verifyAccountIdentityProofBytes(account, mlsSignatureKey, bytes) ? bytes : null;
	} catch {
		return null;
	}
}

export function cacheOwnProof(
	accountHex: string,
	mlsSignatureKey: Uint8Array,
	proof: Uint8Array
): void {
	const account = accountHex.trim().toLowerCase();
	const keyHex = bytesToHex(mlsSignatureKey);
	const next = readStoredProofMap(account);
	delete next[keyHex];
	next[keyHex] = bytesToHex(proof);
	const entries = Object.entries(next).slice(-LOCAL_CACHE_LIMIT);
	const trimmed = Object.fromEntries(entries);
	memoryProofCache.set(account, new Map(entries));
	try {
		if (typeof localStorage !== 'undefined') {
			localStorage.setItem(localProofKey(account), JSON.stringify(trimmed));
		}
	} catch {
		// Storage full or disabled: the memory copy still serves this session.
	}
}

export function proofLeafNodePatch(proof: Uint8Array, leaf: LeafNode): LeafNodeProofPatch {
	return {
		extensions: buildProofLeafExtensions(proof, leaf.extensions),
		capabilities: ensureAppDataDictionaryCapability(leaf.capabilities)
	};
}

/** Cached-only `leafNodePatch` for ordinary commits: never asks a signer, so a
 *  commit already going out writes our proof when its proof is at hand. */
export function cachedOwnLeafProofPatch(
	state: ClientState,
	accountHex: string
): LeafNodeProofPatch | undefined {
	const leaf = ownUnprovedLeaf(state, accountHex);
	if (!leaf) return undefined;
	const proof = getCachedOwnProof(accountHex, leaf.signaturePublicKey);
	return proof ? proofLeafNodePatch(proof, leaf) : undefined;
}

/** Our own leaf when its credential is `accountHex` and it has no valid proof yet. */
export function ownUnprovedLeaf(state: ClientState, accountHex: string): LeafNode | null {
	const account = accountHex.trim().toLowerCase();
	try {
		const leaf = getOwnLeafNode(state);
		if (!('identity' in leaf.credential)) return null;
		const identity = utf8.decode(leaf.credential.identity).trim().toLowerCase();
		if (identity !== account || !HEX_64.test(identity)) return null;
		return verifyLeafAccountIdentityProof(identity, leaf.signaturePublicKey, leaf.extensions)
			? null
			: leaf;
	} catch {
		return null;
	}
}

function summarizeAccountProofs(state: ClientState): AccountProofTreeSummary {
	const cached = treeSummaryCache.get(state.ratchetTree);
	if (cached) return cached;

	const leafOk = new Map<string, boolean>();
	for (const node of state.ratchetTree) {
		if (node?.nodeType !== nodeTypes.leaf) continue;
		const leaf = node.leaf;
		if (!leaf?.credential || !('identity' in leaf.credential)) continue;
		const identity = utf8.decode(leaf.credential.identity).trim().toLowerCase();
		if (!HEX_64.test(identity)) continue;
		const ok = isMemberLeafConfirmed(identity, leaf);
		leafOk.set(identity, leafOk.has(identity) ? Boolean(leafOk.get(identity)) && ok : ok);
	}

	const confirmed = new Set<string>();
	const unconfirmed = new Set<string>();
	for (const [identity, ok] of leafOk) {
		if (ok) confirmed.add(identity);
		else unconfirmed.add(identity);
	}
	const summary = { confirmed, unconfirmed };
	treeSummaryCache.set(state.ratchetTree, summary);
	return summary;
}

/**
 * Pubkeys whose EVERY current tree leaf carries a valid account proof (current
 * or legacy Marmot wording). Informational only — never gates membership,
 * messaging or invites.
 */
export function getConfirmedAccountPubkeys(state: ClientState): ReadonlySet<string> {
	return summarizeAccountProofs(state).confirmed;
}

/**
 * Current-tree pubkeys NOT fully proven: an account is here when at least one of
 * its current leaves lacks a valid proof (the inverse of the all-leaves confirmed
 * set, never covering former members who no longer hold a leaf). Display only.
 */
export function getUnconfirmedAccountPubkeys(state: ClientState): ReadonlySet<string> {
	return summarizeAccountProofs(state).unconfirmed;
}

/** Test-only escape hatch to keep cache tests deterministic. */
export function clearAccountIdentityProofCachesForTests(): void {
	verdictCache.clear();
	memoryProofCache.clear();
	treeSummaryCache = new WeakMap();
}
