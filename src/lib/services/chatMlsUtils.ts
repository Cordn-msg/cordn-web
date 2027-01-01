import { bytesToHex } from 'applesauce-core/helpers';
import { normalizePubKey } from '$lib/utils';
import { listGroupMembers } from '$lib/services/chatAdminPolicy';
import {
	encode,
	base64ToBytes,
	bytesToBase64,
	createCommit,
	defaultProposalTypes,
	defaultCapabilities,
	defaultCredentialTypes,
	getCiphersuiteImpl,
	joinGroup,
	joinGroupWithExtensions,
	keyPackageDecoder,
	makeCustomExtension,
	mlsMessageEncoder,
	mlsMessageDecoder,
	nobleCryptoProvider,
	protocolVersions,
	unsafeTestingAuthenticationService,
	wireformats,
	isDefaultCredential,
	type ClientState,
	type Signature,
	type CustomExtension,
	type GroupContextExtension,
	type KeyPackage,
	type PrivateKeyPackage,
	type Welcome,
	type NodeLeaf,
	type CredentialBasic,
	type Capabilities,
	type LeafNodeExtension
} from 'ts-mls';
import { verifyEvent, type NostrEvent } from 'nostr-tools';
import { ed25519 } from '@noble/curves/ed25519.js';

const CORDN_GROUP_METADATA_EXTENSION_TYPE = 0xc04d;
export const APP_DATA_DICTIONARY_EXTENSION_TYPE = 0x0006;
const LAST_RESORT_KEY_PACKAGE_COMPONENT_ID = 0x0004;
export const CLI_CIPHERSUITE = 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519';

type Decoder<T> = (bytes: Uint8Array, offset: number) => [T, number] | undefined;

export interface CordnGroupMetadata {
	name: string;
	description?: string;
	icon?: string;
	imageUrl?: string;
	adminPubkeys?: string[];
}

export interface CordnGroupMetadataPreview {
	/**
	 * The group the Welcome opens into. Carried so a Welcome can be matched to the
	 * group it belongs to without joining (a pending join request accepts the one
	 * that answers it; see chatUiActions.autoAcceptJoinRequestWelcomesAction).
	 */
	gid: string;
	name: string;
	description?: string;
	icon?: string;
	imageUrl?: string;
	memberPubkeys?: string[];
	adminPubkeys?: string[];
}

function decodeExact<T>(bytes: Uint8Array, decoder: Decoder<T>, label: string): T {
	const decoded = decoder(bytes, 0);
	if (!decoded || decoded[1] !== bytes.length) {
		throw new Error(`Invalid ${label}`);
	}
	return decoded[0];
}

function hexToBytes(hex: string): Uint8Array {
	const normalized = hex.trim().toLowerCase();
	if (normalized.length % 2 !== 0 || !/^[0-9a-f]*$/.test(normalized)) {
		throw new Error('Invalid hex value');
	}

	const bytes = new Uint8Array(normalized.length / 2);
	for (let index = 0; index < normalized.length; index += 2) {
		bytes[index / 2] = Number.parseInt(normalized.slice(index, index + 2), 16);
	}
	return bytes;
}

function encodeUint16(value: number): Uint8Array {
	return Uint8Array.from([(value >> 8) & 0xff, value & 0xff]);
}

export function encodeVarBytes(bytes: Uint8Array): Uint8Array {
	if (bytes.length < 64) {
		return Uint8Array.from([bytes.length, ...bytes]);
	}

	if (bytes.length < 16_384) {
		return Uint8Array.from([0x40 | ((bytes.length >> 8) & 0x3f), bytes.length & 0xff, ...bytes]);
	}

	if (bytes.length < 1_073_741_824) {
		return Uint8Array.from([
			0x80 | ((bytes.length >> 24) & 0x3f),
			(bytes.length >> 16) & 0xff,
			(bytes.length >> 8) & 0xff,
			bytes.length & 0xff,
			...bytes
		]);
	}

	throw new Error('App data dictionary entry is too large');
}

function decodeUint16(bytes: Uint8Array, offset: number): number {
	if (offset + 2 > bytes.length) {
		throw new Error('Invalid Cordn metadata: unexpected end of data');
	}
	return (bytes[offset] << 8) | bytes[offset + 1];
}

export function decodeVarBytes(bytes: Uint8Array, offset: number): [Uint8Array, number] {
	if (offset >= bytes.length) {
		throw new Error('Unexpected end of app data dictionary');
	}

	const firstByte = bytes[offset];
	const lengthFieldSize = 1 << ((firstByte & 0xc0) >> 6);
	if (offset + lengthFieldSize > bytes.length) {
		throw new Error('Unexpected end of app data dictionary length');
	}

	let length = firstByte & 0x3f;
	for (let index = 1; index < lengthFieldSize; index += 1) {
		length = (length << 8) | bytes[offset + index];
	}

	const start = offset + lengthFieldSize;
	const end = start + length;
	if (end > bytes.length) {
		throw new Error('Unexpected end of app data dictionary component data');
	}

	return [bytes.slice(start, end), end];
}

function encodeField(bytes: Uint8Array): Uint8Array {
	return new Uint8Array([...encodeUint16(bytes.length), ...bytes]);
}

function decodeField(bytes: Uint8Array, offset: number): [Uint8Array, number] {
	const length = decodeUint16(bytes, offset);
	const start = offset + 2;
	const end = start + length;
	if (end > bytes.length) {
		throw new Error('Invalid Cordn metadata: field exceeds payload length');
	}
	return [bytes.slice(start, end), end];
}

function normalizeAdminPubkeys(adminPubkeys?: string[]): string[] {
	if (!adminPubkeys?.length) return [];
	const normalized = adminPubkeys.map((value) => normalizePubKey(value)).filter(Boolean);
	if (new Set(normalized).size !== normalized.length) {
		throw new Error('Group metadata admin pubkeys must not contain duplicates');
	}
	return normalized;
}

function encodeAdminPubkeys(adminPubkeys: string[]): Uint8Array {
	const chunks = adminPubkeys.map((value) => hexToBytes(value));
	const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
	const bytes = new Uint8Array(totalLength);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.length;
	}
	return bytes;
}

function decodeAdminPubkeys(bytes: Uint8Array): string[] {
	if (bytes.length === 0) return [];
	if (bytes.length % 32 !== 0) {
		throw new Error('Invalid Cordn metadata: admin pubkeys payload must be 32-byte chunks');
	}

	const adminPubkeys: string[] = [];
	for (let index = 0; index < bytes.length; index += 32) {
		adminPubkeys.push(bytesToHex(bytes.slice(index, index + 32)));
	}
	// Decode boundary (peer Commits): the hex output is always well-formed, but a
	// hostile payload may repeat entries. normalizeAdminPubkeys' duplicate
	// rejection is encode-path validation of local input — a throw here aborts
	// ingestion for every reader of the Commit, so dedupe instead.
	return [...new Set(adminPubkeys)];
}

export function createCordnMetadataCapabilities() {
	const capabilities = defaultCapabilities();
	if (!capabilities.extensions.includes(CORDN_GROUP_METADATA_EXTENSION_TYPE)) {
		capabilities.extensions = [...capabilities.extensions, CORDN_GROUP_METADATA_EXTENSION_TYPE];
	}
	if (!capabilities.extensions.includes(APP_DATA_DICTIONARY_EXTENSION_TYPE)) {
		capabilities.extensions = [...capabilities.extensions, APP_DATA_DICTIONARY_EXTENSION_TYPE];
	}
	return capabilities;
}

/** Decode a leaf `0x0006` dictionary strictly (sorted, unique, no trailing bytes). */
export function decodeAppDataDictionary(extensionData: Uint8Array): Map<number, Uint8Array> | null {
	try {
		const [dictionaryData, dictionaryEnd] = decodeVarBytes(extensionData, 0);
		if (dictionaryEnd !== extensionData.length) return null;
		const entries = new Map<number, Uint8Array>();
		let offset = 0;
		let previousId = -1;
		while (offset < dictionaryData.length) {
			const componentId = decodeUint16(dictionaryData, offset);
			if (componentId <= previousId) return null;
			const [componentData, nextOffset] = decodeVarBytes(dictionaryData, offset + 2);
			entries.set(componentId, componentData);
			previousId = componentId;
			offset = nextOffset;
		}
		return entries;
	} catch {
		return null;
	}
}

export function encodeAppDataDictionaryExtension(
	entries: Map<number, Uint8Array>
): LeafNodeExtension {
	const sortedIds = [...entries.keys()].sort((a, b) => a - b);
	const parts: Uint8Array[] = [];
	for (const id of sortedIds) {
		const value = entries.get(id)!;
		parts.push(encodeUint16(id), encodeVarBytes(value));
	}
	const size = parts.reduce((total, part) => total + part.length, 0);
	const body = new Uint8Array(size);
	let offset = 0;
	for (const part of parts) {
		body.set(part, offset);
		offset += part.length;
	}
	return makeCustomExtension({
		extensionType: APP_DATA_DICTIONARY_EXTENSION_TYPE,
		extensionData: encodeVarBytes(body)
	}) as LeafNodeExtension;
}

export function ensureAppDataDictionaryCapability(capabilities: Capabilities): Capabilities {
	if (capabilities.extensions.includes(APP_DATA_DICTIONARY_EXTENSION_TYPE)) return capabilities;
	return {
		...capabilities,
		extensions: [...capabilities.extensions, APP_DATA_DICTIONARY_EXTENSION_TYPE]
	};
}

export function ensureLastResortKeyPackageExtension(extensions: CustomExtension[] = []) {
	if (extensions.some(isLastResortKeyPackageExtension)) {
		return extensions;
	}

	return [
		...extensions,
		makeCustomExtension({
			extensionType: APP_DATA_DICTIONARY_EXTENSION_TYPE,
			extensionData: encodeVarBytes(
				new Uint8Array([
					...encodeUint16(LAST_RESORT_KEY_PACKAGE_COMPONENT_ID),
					...encodeVarBytes(new Uint8Array())
				])
			)
		}) as CustomExtension
	];
}

function isLastResortKeyPackageExtension(extension: CustomExtension): boolean {
	if (extension.extensionType !== APP_DATA_DICTIONARY_EXTENSION_TYPE) {
		return false;
	}

	const [dictionaryData, dictionaryEnd] = decodeVarBytes(extension.extensionData, 0);
	if (dictionaryEnd !== extension.extensionData.length) {
		throw new Error('Invalid app data dictionary trailing data');
	}

	let offset = 0;
	while (offset < dictionaryData.length) {
		const componentId = decodeUint16(dictionaryData, offset);
		const [componentData, nextOffset] = decodeVarBytes(dictionaryData, offset + 2);
		if (componentId === LAST_RESORT_KEY_PACKAGE_COMPONENT_ID && componentData.length === 0) {
			return true;
		}
		offset = nextOffset;
	}

	return false;
}

export function isLastResortKeyPackage(keyPackage: KeyPackage): boolean {
	return keyPackage.extensions.some((extension) =>
		isLastResortKeyPackageExtension(extension as CustomExtension)
	);
}

export function createCredential(stablePubkey: string) {
	return {
		credentialType: defaultCredentialTypes.basic,
		identity: new TextEncoder().encode(stablePubkey)
	};
}

function encodeCordnGroupMetadata(metadata: CordnGroupMetadata): Uint8Array {
	const encoder = new TextEncoder();
	const adminPubkeys = normalizeAdminPubkeys(metadata.adminPubkeys);
	return new Uint8Array([
		...encodeUint16(1),
		...encodeField(encoder.encode(metadata.name.trim())),
		...encodeField(encoder.encode(metadata.description?.trim() ?? '')),
		...encodeField(encodeAdminPubkeys(adminPubkeys)),
		...encodeField(encoder.encode(metadata.icon?.trim() ?? '')),
		...encodeField(encoder.encode(metadata.imageUrl?.trim() ?? ''))
	]);
}

function decodeCordnGroupMetadata(bytes: Uint8Array): CordnGroupMetadata {
	const version = decodeUint16(bytes, 0);
	if (version !== 1) {
		throw new Error(`Unsupported Cordn metadata version: ${version}`);
	}

	const decoder = new TextDecoder();
	let offset = 2;
	const [nameBytes, afterName] = decodeField(bytes, offset);
	offset = afterName;
	const [descriptionBytes, afterDescription] = decodeField(bytes, offset);
	offset = afterDescription;
	const [adminPubkeysBytes, afterAdminPubkeys] = decodeField(bytes, offset);
	offset = afterAdminPubkeys;
	const [iconBytes, afterIcon] = decodeField(bytes, offset);
	offset = afterIcon;
	const [imageUrlBytes] = decodeField(bytes, offset);

	const name = decoder.decode(nameBytes).trim();
	const description = decoder.decode(descriptionBytes).trim();
	const icon = decoder.decode(iconBytes).trim();
	const imageUrl = decoder.decode(imageUrlBytes).trim();
	const adminPubkeys = decodeAdminPubkeys(adminPubkeysBytes);

	return {
		name,
		description: description || undefined,
		icon: icon || undefined,
		imageUrl: imageUrl || undefined,
		adminPubkeys: adminPubkeys.length ? adminPubkeys : undefined
	};
}

function extractGroupMetadataTail(bytes: Uint8Array | undefined): Uint8Array | undefined {
	if (!bytes || bytes.length <= 2) return undefined;
	try {
		decodeUint16(bytes, 0);
		let offset = 2;
		for (let index = 0; index < 5; index += 1) {
			offset = decodeField(bytes, offset)[1];
		}
		if (offset >= bytes.length) return undefined;
		// Spec/01 allows unknown trailing fields; only round-trip a tail that starts
		// with a complete uint16-length-prefixed field (e.g. empty routing slot or
		// coordinator_routing), matching Staircase's trailingFields rule.
		const firstFieldLength = decodeUint16(bytes, offset);
		if (offset + 2 + firstFieldLength > bytes.length) return undefined;
		return bytes.slice(offset);
	} catch {
		return undefined;
	}
}

export function makeCordnGroupMetadataExtension(
	metadata: CordnGroupMetadata,
	trailing?: Uint8Array
): GroupContextExtension {
	const encoded = encodeCordnGroupMetadata(metadata);
	const extensionData =
		trailing && trailing.length > 0
			? (() => {
					const combined = new Uint8Array(encoded.length + trailing.length);
					combined.set(encoded, 0);
					combined.set(trailing, encoded.length);
					return combined;
				})()
			: encoded;
	return makeCustomExtension({
		extensionType: CORDN_GROUP_METADATA_EXTENSION_TYPE,
		extensionData
	});
}

function cordnMetadataExtensionList(
	state: ClientState,
	metadata: CordnGroupMetadata
): GroupContextExtension[] {
	const existing = state.groupContext.extensions.find(
		(extension) => extension.extensionType === CORDN_GROUP_METADATA_EXTENSION_TYPE
	) as CustomExtension | undefined;
	return [
		...state.groupContext.extensions.filter(
			(extension) => extension.extensionType !== CORDN_GROUP_METADATA_EXTENSION_TYPE
		),
		makeCordnGroupMetadataExtension(metadata, extractGroupMetadataTail(existing?.extensionData))
	];
}

export function getCordnGroupMetadataFromExtensions(
	extensions: GroupContextExtension[]
): CordnGroupMetadata | undefined {
	const extension = extensions.find(
		(entry) => entry.extensionType === CORDN_GROUP_METADATA_EXTENSION_TYPE
	);
	if (!extension) {
		return undefined;
	}
	return decodeCordnGroupMetadata((extension as CustomExtension).extensionData);
}

export function getCordnGroupMetadataExtension(state: ClientState): CordnGroupMetadata | undefined {
	return getCordnGroupMetadataFromExtensions(state.groupContext.extensions);
}

let cordnCipherSuitePromise: Promise<Awaited<ReturnType<typeof getCiphersuiteImpl>>> | undefined;

// ponytail: ts-mls's Ed25519 impl uses crypto.subtle whenever it exists, even on engines whose
// subtle lacks Ed25519 (WebCrypto Ed25519 shipped in Chrome/WebView 137; emulator images freeze at
// 133 → "Algorithm: Unrecognized name"). Detect once and swap in @noble/curves. Drop when ts-mls
// feature-detects itself.
async function subtleEd25519Available(): Promise<boolean> {
	try {
		await crypto.subtle.importKey(
			'raw',
			crypto.getRandomValues(new Uint8Array(32)),
			{ name: 'Ed25519' },
			true,
			['verify']
		);
		return true;
	} catch {
		return false;
	}
}

export function makeNobleEd25519Signature(): Signature {
	// SubtleCrypto-generated sign keys are PKCS8 (48B); the seed is the trailing 32 bytes.
	const toSeed = (signKey: Uint8Array): Uint8Array =>
		signKey.length === 48 ? signKey.slice(-32) : signKey;
	return {
		async sign(signKey, message) {
			return ed25519.sign(message, toSeed(signKey));
		},
		async verify(publicKey, message, signature) {
			return ed25519.verify(signature, message, publicKey);
		},
		async keygen() {
			const signKey = ed25519.utils.randomSecretKey();
			return { signKey, publicKey: ed25519.getPublicKey(signKey) };
		}
	};
}

export function getCordnCipherSuite() {
	// Memoized: a pure function of constants, but called per MLS op — twice per
	// message in the ingest loop — so rebuilds are pure waste (~0.02ms each).
	// A rejected build (never expected for fixed constants) un-caches to retry.
	cordnCipherSuitePromise ??= (async () => {
		const impl = await getCiphersuiteImpl(CLI_CIPHERSUITE, nobleCryptoProvider);
		return (await subtleEd25519Available())
			? impl
			: { ...impl, signature: makeNobleEd25519Signature() };
	})().catch((error) => {
		cordnCipherSuitePromise = undefined;
		throw error;
	});
	return cordnCipherSuitePromise;
}

function decodeWelcomeBase64(welcomeBase64: string): Welcome {
	const message = decodeExact(base64ToBytes(welcomeBase64), mlsMessageDecoder, 'welcome');
	if (message.wireformat !== wireformats.mls_welcome) {
		throw new Error('Unable to decode welcome message');
	}
	return message.welcome;
}

export function encodeWelcomeBase64(welcome: Welcome): string {
	return bytesToBase64(
		encode(mlsMessageEncoder, {
			version: protocolVersions.mls10,
			wireformat: wireformats.mls_welcome,
			welcome
		})
	);
}

export async function joinGroupFromWelcome(params: {
	welcomeBase64: string;
	keyPackage: KeyPackage;
	privateKeyPackage: PrivateKeyPackage;
}): Promise<ClientState> {
	const cipherSuite = await getCordnCipherSuite();
	return joinGroup({
		context: { cipherSuite, authService: unsafeTestingAuthenticationService },
		welcome: decodeWelcomeBase64(params.welcomeBase64),
		keyPackage: params.keyPackage,
		privateKeys: params.privateKeyPackage
	});
}

export async function previewGroupMetadataFromWelcome(params: {
	welcomeBase64: string;
	keyPackage: KeyPackage;
	privateKeyPackage: PrivateKeyPackage;
}): Promise<CordnGroupMetadataPreview | undefined> {
	const cipherSuite = await getCordnCipherSuite();
	const result = await joinGroupWithExtensions({
		context: { cipherSuite, authService: unsafeTestingAuthenticationService },
		welcome: decodeWelcomeBase64(params.welcomeBase64),
		keyPackage: params.keyPackage,
		privateKeys: params.privateKeyPackage
	});

	// Not a guard on metadata: a Welcome without the Cordn extension still names
	// its group, and its gid is what decides whether it answers a join request.
	const metadata = getCordnGroupMetadataExtension(result.state);
	const memberPubkeys = listGroupMembers(result.state).map((m) => m.stablePubkey);

	return {
		gid: new TextDecoder().decode(result.state.groupContext.groupId),
		name: metadata?.name ?? '',
		description: metadata?.description,
		icon: metadata?.icon,
		imageUrl: metadata?.imageUrl,
		memberPubkeys,
		adminPubkeys: metadata?.adminPubkeys
	};
}

export async function addMembersToGroup(params: {
	state: ClientState;
	memberKeyPackages: KeyPackage[];
	leafNodePatch?: LeafNodeProofPatch;
}): Promise<{
	newState: ClientState;
	welcome: Welcome;
	commitMessageBase64: string;
	welcomeBase64: string;
}> {
	const cipherSuite = await getCordnCipherSuite();
	// RFC 9420 §12.4: one Commit may carry multiple Add proposals; §12.3 fixes
	// leaf assignment to proposal order. ts-mls emits a single Welcome whose
	// secrets vector covers every added leaf (§12.4.1).
	const result = await createCommit({
		context: { cipherSuite, authService: unsafeTestingAuthenticationService },
		state: params.state,
		ratchetTreeExtension: true,
		extraProposals: params.memberKeyPackages.map((keyPackage) => ({
			proposalType: defaultProposalTypes.add,
			add: {
				keyPackage
			}
		})),
		leafNodePatch: params.leafNodePatch
	});

	if (!result.welcome) {
		throw new Error('Commit did not produce a welcome message');
	}

	return {
		newState: result.newState,
		welcome: result.welcome.welcome,
		commitMessageBase64: bytesToBase64(encode(mlsMessageEncoder, result.commit)),
		welcomeBase64: encodeWelcomeBase64(result.welcome.welcome)
	};
}

/**
 * Replace existing members' leaves in one Commit ([RFC 9420 §12.4] Remove +
 * Add proposals): the account is never left without them between two commits,
 * and a repair requester whose local copy is broken gets a fresh Welcome
 * without being churned by a separate removal. Mirrors Staircase
 * `commitReplaceMembers`.
 */
export async function replaceMembersInGroup(params: {
	state: ClientState;
	removedLeafIndices: number[];
	memberKeyPackages: KeyPackage[];
	leafNodePatch?: LeafNodeProofPatch;
}): Promise<{
	newState: ClientState;
	welcome: Welcome;
	commitMessageBase64: string;
	welcomeBase64: string;
}> {
	const cipherSuite = await getCordnCipherSuite();
	const result = await createCommit({
		context: { cipherSuite, authService: unsafeTestingAuthenticationService },
		state: params.state,
		ratchetTreeExtension: true,
		extraProposals: [
			...params.removedLeafIndices.map((removed) => ({
				proposalType: defaultProposalTypes.remove,
				remove: { removed }
			})),
			...params.memberKeyPackages.map((keyPackage) => ({
				proposalType: defaultProposalTypes.add,
				add: { keyPackage }
			}))
		],
		leafNodePatch: params.leafNodePatch
	});

	if (!result.welcome) {
		throw new Error('Commit did not produce a welcome message');
	}

	return {
		newState: result.newState,
		welcome: result.welcome.welcome,
		commitMessageBase64: bytesToBase64(encode(mlsMessageEncoder, result.commit)),
		welcomeBase64: encodeWelcomeBase64(result.welcome.welcome)
	};
}

export function findMemberLeafIndexByStablePubkey(
	state: ClientState,
	stablePubkey: string
): number {
	const target = new TextEncoder().encode(stablePubkey);
	const leaves = state.ratchetTree;

	if (!leaves) return -1;

	for (let index = 0; index < leaves.length; index += 1) {
		if (leaves[index]?.nodeType !== 1) continue;
		const identity = ((leaves[index] as NodeLeaf)?.leaf?.credential as CredentialBasic)?.identity;
		if (!identity || identity.length !== target.length) continue;

		let matches = true;
		for (let cursor = 0; cursor < identity.length; cursor += 1) {
			if (identity[cursor] !== target[cursor]) {
				matches = false;
				break;
			}
		}

		if (matches) {
			return index / 2;
		}
	}

	return -1;
}

export class SelfRemovalNotSupportedError extends Error {
	constructor(groupId: string) {
		super(`Removing the active member is not supported in group: ${groupId}`);
		this.name = 'SelfRemovalNotSupportedError';
	}
}

export async function removeMemberFromGroup(params: {
	state: ClientState;
	removedLeafIndex: number;
	/** Updated Cordn metadata committed atomically in the same Commit (e.g. dropping a removed admin). */
	nextMetadata?: CordnGroupMetadata;
	leafNodePatch?: LeafNodeProofPatch;
}): Promise<{
	newState: ClientState;
	commitMessageBase64: string;
}> {
	const cipherSuite = await getCordnCipherSuite();
	const extraProposals = [
		...(params.nextMetadata
			? [
					{
						proposalType: defaultProposalTypes.group_context_extensions,
						groupContextExtensions: {
							extensions: cordnMetadataExtensionList(params.state, params.nextMetadata)
						}
					}
				]
			: []),
		{
			proposalType: defaultProposalTypes.remove,
			remove: {
				removed: params.removedLeafIndex
			}
		}
	];
	const result = await createCommit({
		context: { cipherSuite, authService: unsafeTestingAuthenticationService },
		state: params.state,
		ratchetTreeExtension: true,
		extraProposals,
		leafNodePatch: params.leafNodePatch
	});

	return {
		newState: result.newState,
		commitMessageBase64: bytesToBase64(encode(mlsMessageEncoder, result.commit))
	};
}

/**
 * Self-update Commit (RFC 9420 §12.4: a Commit with no proposals carries a
 * mandatory UpdatePath). Refreshes the sender's leaf keys and advances the
 * epoch without membership or metadata changes. In the shared-leaf
 * multi-device model this is the ratchet-divergence repair (spec
 * multi-device §10): the epoch bump lets a ratchet-stale sibling
 * fast-forward from the republished group document, which a same-epoch
 * document cannot offer (§8 forward-only).
 */
export type LeafNodeProofPatch = {
	extensions: LeafNodeExtension[];
	capabilities: Capabilities;
};

export async function createSelfUpdateCommit(params: {
	state: ClientState;
	leafNodePatch?: LeafNodeProofPatch;
}): Promise<{
	newState: ClientState;
	commitMessageBase64: string;
}> {
	const cipherSuite = await getCordnCipherSuite();
	const result = await createCommit({
		context: { cipherSuite, authService: unsafeTestingAuthenticationService },
		state: params.state,
		ratchetTreeExtension: true,
		leafNodePatch: params.leafNodePatch
	});

	return {
		newState: result.newState,
		commitMessageBase64: bytesToBase64(encode(mlsMessageEncoder, result.commit))
	};
}

export async function updateGroupMetadataExtension(params: {
	state: ClientState;
	metadata: CordnGroupMetadata;
	leafNodePatch?: LeafNodeProofPatch;
}): Promise<{
	newState: ClientState;
	commitMessageBase64: string;
}> {
	const cipherSuite = await getCordnCipherSuite();
	const extensions = cordnMetadataExtensionList(params.state, params.metadata);
	const result = await createCommit({
		context: { cipherSuite, authService: unsafeTestingAuthenticationService },
		state: params.state,
		ratchetTreeExtension: true,
		extraProposals: [
			{
				proposalType: defaultProposalTypes.group_context_extensions,
				groupContextExtensions: {
					extensions
				}
			}
		],
		leafNodePatch: params.leafNodePatch
	});

	return {
		newState: result.newState,
		commitMessageBase64: bytesToBase64(encode(mlsMessageEncoder, result.commit))
	};
}

export function decodeKeyPackageIdentity(keyPackage: KeyPackage): string {
	const credential = keyPackage.leafNode.credential;
	if (
		!isDefaultCredential(credential) ||
		credential.credentialType !== 1 ||
		!('identity' in credential)
	) {
		throw new Error('Only BasicCredential key packages are supported');
	}

	return new TextDecoder().decode(credential.identity);
}

function readKeyPackageBase64FromPublicationEvent(publicationEvent: NostrEvent): Uint8Array {
	const parsed = JSON.parse(publicationEvent.content) as {
		params?: { arguments?: { kp_64?: string; keyPackageBase64?: string } };
	};
	const keyPackageBase64 =
		parsed.params?.arguments?.kp_64 ?? parsed.params?.arguments?.keyPackageBase64;
	if (typeof keyPackageBase64 !== 'string' || !keyPackageBase64) {
		throw new Error('Missing kp_64 in publication event');
	}

	return base64ToBytes(keyPackageBase64);
}

export async function parseConsumedPublishedKeyPackage(keyPackage: {
	stablePubkey: string;
	publicationEvent: NostrEvent;
}): Promise<KeyPackage> {
	if (!verifyEvent(keyPackage.publicationEvent)) {
		throw new Error('Invalid publication event signature');
	}

	const decoded = decodeExact(
		readKeyPackageBase64FromPublicationEvent(keyPackage.publicationEvent),
		keyPackageDecoder,
		'key package'
	);
	const stablePubkey = decodeKeyPackageIdentity(decoded);
	if (stablePubkey !== keyPackage.publicationEvent.pubkey) {
		throw new Error('Key package credential identity does not match publication event signer');
	}
	if (stablePubkey !== keyPackage.stablePubkey) {
		throw new Error('Consumed key package stable pubkey does not match publication event');
	}

	return decoded;
}
