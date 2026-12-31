import {
	base64ToBytes,
	bytesToBase64,
	encode,
	generateKeyPackageWithKey,
	keyPackageEncoder,
	keyPackageDecoder,
	makeKeyPackageRef,
	privateKeyPackageDecoder,
	privateKeyPackageEncoder,
	type KeyPackage,
	type PrivateKeyPackage
} from 'ts-mls';
import {
	CLI_CIPHERSUITE,
	createCordnMetadataCapabilities,
	createCredential,
	ensureLastResortKeyPackageExtension,
	isLastResortKeyPackage,
	getCordnCipherSuite
} from '$lib/services/chatMlsUtils';
import {
	getCoordinatorLabel,
	isAutoCoverageRetired,
	listKnownCoordinatorKeys,
	markCoordinatorUsed,
	retireAutoCoverage
} from '$lib/services/chatCoordinators.svelte';
import {
	requireActiveAccount,
	withCoordinatorClient,
	withCoordinatorClientRetry
} from '$lib/services/chatRuntime';
import {
	getCoordinatorHealthTone,
	isCoordinatorReadBackoffError
} from '$lib/services/coordinatorHealth.svelte';
import {
	getChatStorage,
	type StoredChatKeyPackageRecord as StoredBinaryChatKeyPackageRecord
} from '$lib/storage/chatStorage';
import { errorMessage, normalizePubKey } from '$lib/utils';
import {
	buildProofLeafExtensions,
	cacheOwnProof,
	getCachedOwnProof,
	requestAccountIdentityProof,
	verifyLeafAccountIdentityProof
} from '$lib/services/chatAccountIdentityProof';
import { bytesToHex } from 'applesauce-core/helpers';
import { queryClient } from '$lib/query-client';
import { chatQueryKeys } from '$lib/queries/chatQueryKeys';
import { fetchCoordinatorAvailableKeyPackages } from '$lib/queries/chatKeyPackageQueries';
import {
	metaViewHash,
	planLastResortRepair,
	type LastResortKeyPackageEntry
} from '$lib/services/multiDevice';
import {
	hasUnpublishedLastResortChange,
	isMultiDeviceActive,
	onMetaStateChange
} from '$lib/services/multiDevice.svelte';
import { manager } from '$lib/services/accountManager.svelte';
import { persistedChatBool } from '$lib/services/chatComposerSettings.svelte';
import { browser } from '$app/environment';

export interface StoredKeyPackageRecord {
	id: string;
	ownerPubkey: string;
	label: string;
	isLastResort: boolean;
	keyPackageRef: string;
	keyPackageBase64: string;
	privateKeyPackageBase64: string;
	cipherSuite: string;
	createdAt: number;
	publishedCoordinatorKeys: string[];
}

export const chatKeyPackagesStore = $state<{ keyPackages: StoredKeyPackageRecord[] }>({
	keyPackages: []
});

let storageReady: Promise<void> | null = null;
let persistKeyPackagesPromise: Promise<void> = Promise.resolve();

/** Authenticated mint ordering shared by local and replicated last-resorts.
 *  Generation sets `notBefore = mint - 24h`; add the slack back. */
const KEY_PACKAGE_NOT_BEFORE_SLACK_SECONDS = 86_400n;

function keyPackageMintedAt(keyPackage: KeyPackage, fallback: number): number {
	const notBefore = keyPackage.leafNode.lifetime?.notBefore;
	return notBefore && notBefore > 0n
		? Number(notBefore + KEY_PACKAGE_NOT_BEFORE_SLACK_SECONDS) * 1000
		: fallback;
}

function fromStoredRecord(record: StoredBinaryChatKeyPackageRecord): StoredKeyPackageRecord {
	let createdAt = record.createdAt;
	if (record.isLastResort) {
		try {
			const decoded = keyPackageDecoder(record.keyPackageBytes, 0);
			if (decoded) createdAt = keyPackageMintedAt(decoded[0], createdAt);
		} catch {
			// Keep the stored fallback for a corrupt record; later decode errors still surface.
		}
	}
	return {
		id: record.id,
		ownerPubkey: record.ownerPubkey,
		label: record.label,
		isLastResort: record.isLastResort,
		keyPackageRef: record.keyPackageRef,
		keyPackageBase64: bytesToBase64(record.keyPackageBytes),
		privateKeyPackageBase64: bytesToBase64(record.privateKeyPackageBytes),
		cipherSuite: record.cipherSuite,
		createdAt,
		publishedCoordinatorKeys: [...record.publishedCoordinatorKeys]
	};
}

function toStoredRecord(record: StoredKeyPackageRecord): StoredBinaryChatKeyPackageRecord {
	return {
		id: record.id,
		ownerPubkey: record.ownerPubkey,
		label: record.label,
		isLastResort: record.isLastResort,
		keyPackageRef: record.keyPackageRef,
		keyPackageBytes: base64ToBytes(record.keyPackageBase64),
		privateKeyPackageBytes: base64ToBytes(record.privateKeyPackageBase64),
		cipherSuite: record.cipherSuite,
		createdAt: record.createdAt,
		publishedCoordinatorKeys: [...record.publishedCoordinatorKeys]
	};
}

async function loadKeyPackages() {
	const storage = await getChatStorage();
	const records = await storage.listKeyPackages();
	chatKeyPackagesStore.keyPackages = records.map(fromStoredRecord);
}

async function ensureKeyPackagesLoaded() {
	storageReady ??= loadKeyPackages();
	await storageReady;
}

function persistKeyPackages(keyPackages: StoredKeyPackageRecord[]) {
	persistKeyPackagesPromise = persistKeyPackagesPromise
		.then(async () => {
			const storage = await getChatStorage();
			await storage.replaceKeyPackages(keyPackages.map(toStoredRecord));
		})
		.catch(() => undefined);
	return persistKeyPackagesPromise;
}

function getActivePubkey(): string {
	return requireActiveAccount('You must be logged in to create a key package').pubkey;
}

async function getCipherSuite() {
	return getCordnCipherSuite();
}

void ensureKeyPackagesLoaded();

export function listChatKeyPackages(ownerPubkey?: string): StoredKeyPackageRecord[] {
	const filtered = ownerPubkey
		? chatKeyPackagesStore.keyPackages.filter((entry) => entry.ownerPubkey === ownerPubkey)
		: chatKeyPackagesStore.keyPackages;
	return [...filtered].sort((a, b) => b.createdAt - a.createdAt);
}

export async function purgeCoordinatorKeyPackages(
	coordinatorKey: string,
	deleteRefs: string[] = []
): Promise<void> {
	const normalizedCoordinator = normalizePubKey(coordinatorKey);
	const publishedEntries = chatKeyPackagesStore.keyPackages.filter((entry) =>
		entry.publishedCoordinatorKeys.includes(normalizedCoordinator)
	);

	if (publishedEntries.length === 0) {
		// Fall through to the deleteRefs sweep + reconcile below.
	} else if (getCoordinatorHealthTone(normalizedCoordinator) !== 'healthy') {
		// Coordinator not connected — the remote RemoveKeyPackages RPC would hang
		// until the SDK timeout, stalling the whole delete. Prune
		// publishedCoordinatorKeys locally instead; records with no remaining use
		// are dropped by the deleteRefs sweep below.
		await setKeyPackages(
			chatKeyPackagesStore.keyPackages.map((entry) =>
				entry.publishedCoordinatorKeys.includes(normalizedCoordinator)
					? {
							...entry,
							publishedCoordinatorKeys: entry.publishedCoordinatorKeys.filter(
								(key) => key !== normalizedCoordinator
							)
						}
					: entry
			)
		);
	} else {
		for (const entry of publishedEntries) {
			try {
				await removeChatKeyPackage(entry.keyPackageRef, {
					coordinatorKey: normalizedCoordinator
				});
			} catch (error) {
				console.warn(
					`Failed to remove key package ${entry.keyPackageRef} from coordinator ${normalizedCoordinator}:`,
					error instanceof Error ? error.message : error
				);
			}
		}
	}
	// Drop only the consumed records the caller resolved for THIS coordinator.
	// Never nuke records attributable to another coordinator's groups — the old
	// global "publishedCoordinatorKeys.length === 0" sweep did exactly that.
	if (deleteRefs.length > 0) {
		// Last-resort records are exempt: they are the account's replicated
		// material and the meta document must keep carrying them (with this
		// coordinator pruned from `coordinators`, above) — dropping the record
		// would publish an absent entry, which no peer can read as a retraction
		// (spec §4.2: absent ≠ empty).
		await setKeyPackages(
			chatKeyPackagesStore.keyPackages.filter(
				(entry) => entry.isLastResort || !deleteRefs.includes(entry.keyPackageRef)
			)
		);
	}
	// ponytail: no reconcile here. It fetches ListAvailableKeyPackages from every
	// known coordinator serially and hangs on offline ones until the SDK timeout,
	// blocking the whole purge (and the dialog spinner). Local state is already
	// correct via the prune + deleteRefs sweep above; drift-repair for *other*
	// coordinators runs in the chat layout on account startup
	// (shouldReconcilePublishedKeyPackages).
}

export async function deleteChatKeyPackagesForOwner(ownerPubkey: string): Promise<void> {
	const normalizedOwner = normalizePubKey(ownerPubkey);
	chatKeyPackagesStore.keyPackages = chatKeyPackagesStore.keyPackages.filter(
		(entry) => normalizePubKey(entry.ownerPubkey) !== normalizedOwner
	);
	setLastResortClaimBaseline(undefined, normalizedOwner);
	const seen = loadForeignSeen();
	if (seen[normalizedOwner]) {
		delete seen[normalizedOwner];
		saveForeignSeen();
	}
	const adopted = loadForeignAdopted();
	if (adopted[normalizedOwner]) {
		delete adopted[normalizedOwner];
		if (browser) {
			try {
				localStorage.setItem(FOREIGN_ADOPTED_KEY, JSON.stringify(adopted));
			} catch {
				/* storage blocked */
			}
		}
	}
	const storage = await getChatStorage();
	await storage.deleteKeyPackagesByOwner(normalizedOwner);
}

export function getChatKeyPackage(keyPackageRef: string): StoredKeyPackageRecord | undefined {
	return chatKeyPackagesStore.keyPackages.find((entry) => entry.keyPackageRef === keyPackageRef);
}

/**
 * Refs of local key packages that are provably dead. A dead KP is one whose
 * private bytes are cryptographically spent (consumed to join an existing
 * group, i.e. some `joinedWithKeyPackageRef`) AND which no coordinator can
 * ever deliver a new welcome against:
 *  - unpublished (`publishedCoordinatorKeys` empty), or
 *  - marked published but every claimed coordinator was queried and no longer
 *    lists the ref (`options.remoteAbsentRefs`) — consumed or evicted since.
 * Last-resort KPs are exempt from the remote-absent branch: they can back
 * multiple pending welcomes and are replicated via the meta document.
 * Single source of truth for both the prune and the config-page zombie count.
 */
export function listZombieKeyPackageRefs(
	consumedRefs: string[],
	options: { remoteAbsentRefs?: ReadonlySet<string> } = {}
): string[] {
	if (consumedRefs.length === 0) return [];
	const { remoteAbsentRefs } = options;
	return chatKeyPackagesStore.keyPackages
		.filter((entry) => {
			if (entry.publishedCoordinatorKeys.length === 0) {
				return consumedRefs.includes(entry.keyPackageRef);
			}
			return (
				!entry.isLastResort &&
				remoteAbsentRefs !== undefined &&
				consumedRefs.includes(entry.keyPackageRef) &&
				remoteAbsentRefs.has(entry.keyPackageRef)
			);
		})
		.map((entry) => entry.keyPackageRef);
}

/** Drop the zombie key packages identified by {@link listZombieKeyPackageRefs}. */
export async function pruneZombieKeyPackages(
	consumedRefs: string[],
	options: { remoteAbsentRefs?: ReadonlySet<string> } = {}
): Promise<void> {
	const refs = listZombieKeyPackageRefs(consumedRefs, options);
	if (refs.length === 0) return;
	await setKeyPackages(
		chatKeyPackagesStore.keyPackages.filter((entry) => !refs.includes(entry.keyPackageRef))
	);
}

async function setKeyPackages(keyPackages: StoredKeyPackageRecord[]) {
	chatKeyPackagesStore.keyPackages = keyPackages;
	await persistKeyPackages(keyPackages);
}

function dedupeStrings(values: string[]): string[] {
	return values.filter((value, index) => values.indexOf(value) === index);
}

function buildKeyPackageLabel(input: {
	label?: string;
	ownerPubkey: string;
	isLastResort?: boolean;
}) {
	const trimmed = input.label?.trim();
	if (trimmed) return trimmed;
	const suffix = input.isLastResort ? 'Last resort' : 'Key package';
	return `${suffix} ${input.ownerPubkey.slice(0, 8)}`;
}

export class KeyPackageProofDeclinedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'KeyPackageProofDeclinedError';
	}
}

let proofBackoffOwnerPubkey = '';
let autoMintProofDeclined = false;

/** Test-only: clear session proof backoff, cached package facts, and lifetime choices. */
export function resetKeyPackageProofBackoffForTests(): void {
	proofBackoffOwnerPubkey = '';
	autoMintProofDeclined = false;
	keyPackageLifetimeChoices = {};
	keyPackageFactsCache.clear();
}

export async function createChatKeyPackage(): Promise<{
	record: StoredKeyPackageRecord;
	keyPackage: KeyPackage;
	privateKeyPackage: PrivateKeyPackage;
}>;
export async function createChatKeyPackage(input: {
	label?: string;
	isLastResort?: boolean;
	publishCoordinatorKey?: string;
	/** Explicit user-initiated mint: retries the signer even after a decline. */
	asked?: boolean;
}): Promise<{
	record: StoredKeyPackageRecord;
	keyPackage: KeyPackage;
	privateKeyPackage: PrivateKeyPackage;
}>;
export async function createChatKeyPackage(input?: {
	label?: string;
	isLastResort?: boolean;
	publishCoordinatorKey?: string;
	asked?: boolean;
}): Promise<{
	record: StoredKeyPackageRecord;
	keyPackage: KeyPackage;
	privateKeyPackage: PrivateKeyPackage;
}> {
	const account = requireActiveAccount('You must be logged in to create a key package');
	const ownerPubkey = normalizePubKey(account.pubkey);
	const asked = input?.asked ?? false;
	if (proofBackoffOwnerPubkey !== ownerPubkey) {
		proofBackoffOwnerPubkey = ownerPubkey;
		autoMintProofDeclined = false;
	}
	if (!asked && autoMintProofDeclined) {
		throw new KeyPackageProofDeclinedError(
			'Account key proof signing was declined; automatic key package minting is paused for this session'
		);
	}
	const cipherSuite = await getCipherSuite();
	const nowSeconds = Math.floor(Date.now() / 1000);
	const lifetimeDays = input?.isLastResort ? getKeyPackageLifetimeDays(ownerPubkey) : undefined;
	const lifetime = {
		notBefore: BigInt(nowSeconds) - KEY_PACKAGE_NOT_BEFORE_SLACK_SECONDS,
		// Last-resorts live for the chosen lifetime (60d default) and rotate at
		// half-life; non-last-resort packages keep the long local lifetime.
		notAfter: BigInt(nowSeconds + (lifetimeDays !== undefined ? lifetimeDays * 86_400 : 3153600000))
	};
	const outerExtensions = input?.isLastResort ? ensureLastResortKeyPackageExtension([]) : undefined;
	const capabilities = createCordnMetadataCapabilities();

	// Mandatory own proof (spec PR #26 §6.1): mint ONLY with a valid kind-450
	// proof. A decline or failure never falls back to an unproved package and
	// pauses automatic mint prompts for the session (explicit asks still retry).
	const signatureKeyPair = await cipherSuite.signature.keygen();
	let proof: Uint8Array;
	try {
		const cached = getCachedOwnProof(ownerPubkey, signatureKeyPair.publicKey);
		proof =
			cached ??
			(await requestAccountIdentityProof(account.signer, ownerPubkey, signatureKeyPair.publicKey));
		if (!cached) cacheOwnProof(ownerPubkey, signatureKeyPair.publicKey, proof);
	} catch (error) {
		autoMintProofDeclined = true;
		console.warn('Account identity proof failed; key package not minted:', errorMessage(error));
		throw new KeyPackageProofDeclinedError(
			`Account key proof was not confirmed; no key package was minted (${errorMessage(error)})`
		);
	}
	autoMintProofDeclined = false;
	const leafNodeExtensions = buildProofLeafExtensions(proof, []);

	const generated = await generateKeyPackageWithKey({
		credential: createCredential(ownerPubkey),
		cipherSuite,
		capabilities,
		lifetime,
		extensions: outerExtensions,
		leafNodeExtensions,
		signatureKeyPair
	});
	const isLastResort = isLastResortKeyPackage(generated.publicPackage);

	const keyPackageRef = bytesToHex(
		await makeKeyPackageRef(generated.publicPackage, cipherSuite.hash)
	);
	const timestamp = Date.now();
	const record: StoredKeyPackageRecord = {
		id: `${ownerPubkey.slice(0, 8)}-${timestamp}`,
		ownerPubkey,
		label: buildKeyPackageLabel({
			label: input?.label,
			ownerPubkey,
			isLastResort
		}),
		isLastResort,
		keyPackageRef,
		keyPackageBase64: bytesToBase64(encode(keyPackageEncoder, generated.publicPackage)),
		privateKeyPackageBase64: bytesToBase64(
			encode(privateKeyPackageEncoder, generated.privatePackage)
		),
		cipherSuite: CLI_CIPHERSUITE,
		// Last-resort ordering must match the replicated copy of these same bytes.
		createdAt: isLastResort ? keyPackageMintedAt(generated.publicPackage, timestamp) : timestamp,
		publishedCoordinatorKeys: []
	};

	await setKeyPackages([record, ...chatKeyPackagesStore.keyPackages]);

	if (input?.publishCoordinatorKey?.trim()) {
		await publishChatKeyPackage(record.keyPackageRef, input.publishCoordinatorKey);
	}

	if (isLastResort) {
		// spec §10.5: a new/rotated last-resort key package triggers a meta
		// republish so the meta document carries it for cross-device Welcome
		// coverage (spec §11.5).
		onMetaStateChange();
	}

	return {
		record,
		keyPackage: generated.publicPackage,
		privateKeyPackage: generated.privatePackage
	};
}

export type EnsureLastResortResult =
	| { kind: 'ready'; keyPackageRef: string }
	| { kind: 'foreign'; keyPackageRef: string; coordinatorKey: string };

let lastResortMintInFlight: Promise<StoredKeyPackageRecord> | null = null;

/**
 * The account's canonical last-resort key package (the §11.5 pick), minting
 * one if the device holds none. Single-flight: the auto-maintain fan-out and a
 * manual click can race, and a second mint would evict the first from every
 * coordinator (quota = 1) — stranding pending invites that cited it.
 */
function mintFreshLastResort(asked: boolean): Promise<StoredKeyPackageRecord> {
	lastResortMintInFlight ??= createChatKeyPackage({ isLastResort: true, asked })
		.then((created) => created.record)
		.finally(() => {
			lastResortMintInFlight = null;
		});
	return lastResortMintInFlight;
}

function getOrMintLastResort(ownerPubkey: string, asked = false): Promise<StoredKeyPackageRecord> {
	const existing = pickLastResortRecord(ownerPubkey);
	if (existing) return Promise.resolve(existing);
	return mintFreshLastResort(asked);
}

/**
 * Read-only probe for the new-device migration banner: does `coordinatorKey` hold ANY available key
 * package for the active identity that THIS device does not hold? That is the "you've used Cordn
 * on another device" heuristic. Broader than ensureLastResortPublished's 'foreign' (which is
 * last-resort-only, since only last-resorts conflict by eviction): the banner is a friendly nudge,
 * not a conflict check, so any available key package you don't hold counts. Compares by kp_ref
 * against every locally held package — a publish marker that has not caught up with a publish in
 * flight must not make our own package look foreign. Never publishes.
 */
export async function detectForeignKeyPackage(coordinatorKey: string): Promise<boolean> {
	const ownerPubkey = normalizePubKey(getActivePubkey());
	const normalizedCoordinator = normalizePubKey(coordinatorKey);
	await ensureKeyPackagesLoaded();
	const available = await queryClient.fetchQuery({
		queryKey: chatQueryKeys.availableKeyPackages(ownerPubkey, normalizedCoordinator, [ownerPubkey]),
		queryFn: () =>
			fetchCoordinatorAvailableKeyPackages(normalizedCoordinator, { search: [ownerPubkey] }),
		staleTime: 30 * 1000
	});
	// Read after the query: an auto-publish may finish while it is in flight, and
	// the coordinator can serve the package before its local marker is written.
	const heldRefs = new Set(
		chatKeyPackagesStore.keyPackages
			.filter((entry) => normalizePubKey(entry.ownerPubkey) === ownerPubkey)
			.map((entry) => entry.keyPackageRef)
	);
	return available.some(
		(entry) => normalizePubKey(entry.pk) === ownerPubkey && !heldRefs.has(entry.kp_ref)
	);
}

/**
 * Ensure the active account has a last-resort key package published to
 * `coordinatorKey`, reusing existing material instead of minting a new one.
 *
 * The coordinator keeps ONE last-resort per identity (quota eviction, see
 * references/cordn enforceKeyPackageQuota). Publishing a second last-resort
 * silently removes the first, stranding pending join requests / invites that
 * referenced it — so this MUST NOT publish over a FOREIGN last-resort (one we
 * do not hold). Publishing our own canonical fit package over another package
 * of ours we hold is safe and used to align or replace unfit ones.
 *
 * Resolution order:
 *  1. fit canonical last-resort already marked published here -> reuse.
 *  2. coordinator query (ListAvailableKeyPackages, my identity's last-resort):
 *     - present and held locally -> publish fit canonical if different, else
 *       re-mark the local claim on drift.
 *     - present but NOT held locally -> 'foreign' (another device published it;
 *       caller must prompt link/take-over; never auto-publish).
 *     - absent -> publish a held local last-resort, or mint one if we have none.
 *
 * Meta-doc inheritance (spec 11.5) flows through step 1: a linked device that
 * has pulled the canonical last-resort via loadLastResortKeyPackage holds it
 * locally, so it is reused instead of minted. Linking itself is the caller's
 * job (multi-device flow), not done inline here.
 *
 * `options.asked`: explicit user actions set it so a prior proof-prompt decline
 * does not block this mint; automatic passes omit it and back off for the session.
 */
export async function ensureLastResortPublished(
	coordinatorKey: string,
	options: { force?: boolean; asked?: boolean } = {}
): Promise<EnsureLastResortResult> {
	const ownerPubkey = normalizePubKey(getActivePubkey());
	const normalizedCoordinator = normalizePubKey(coordinatorKey);

	const canonical = pickLastResortRecord(ownerPubkey);
	// 1. Already published to this coordinator and held locally.
	const localAlreadyPublished = chatKeyPackagesStore.keyPackages.find(
		(entry) =>
			entry.isLastResort &&
			normalizePubKey(entry.ownerPubkey) === ownerPubkey &&
			entry.publishedCoordinatorKeys.includes(normalizedCoordinator)
	);
	if (
		localAlreadyPublished &&
		(isLastResortFitToServe(localAlreadyPublished) ||
			!canonical ||
			canonical.keyPackageRef === localAlreadyPublished.keyPackageRef)
	) {
		return { kind: 'ready', keyPackageRef: localAlreadyPublished.keyPackageRef };
	}

	// 2. Ask the coordinator what is actually published for this identity.
	const available = await queryClient.fetchQuery({
		queryKey: chatQueryKeys.availableKeyPackages(ownerPubkey, normalizedCoordinator, [ownerPubkey]),
		queryFn: () =>
			fetchCoordinatorAvailableKeyPackages(normalizedCoordinator, {
				search: [ownerPubkey],
				force: options.force
			}),
		staleTime: 30 * 1000
	});
	const coordinatorLastResort = available
		.filter((entry) => normalizePubKey(entry.pk) === ownerPubkey && entry.last_resort)
		.sort((a, b) => b.at - a.at)[0];
	if (coordinatorLastResort) {
		const heldLocally = chatKeyPackagesStore.keyPackages.some(
			(entry) => entry.keyPackageRef === coordinatorLastResort.kp_ref
		);
		if (heldLocally) {
			if (
				canonical &&
				canonical.keyPackageRef !== coordinatorLastResort.kp_ref &&
				isLastResortFitToServe(canonical)
			) {
				await publishChatKeyPackage(canonical.keyPackageRef, normalizedCoordinator);
				return { kind: 'ready', keyPackageRef: canonical.keyPackageRef };
			}
			// Reconcile drift: published remotely but our local record lost the
			// coordinator marker. Re-mark it rather than re-publish, and establish
			// the coordinator relationship so the list stays consistent with the kp
			// marker (publishChatKeyPackage does both; this drift path must too).
			markCoordinatorUsed(normalizedCoordinator);
			await markKeyPackagePublished(coordinatorLastResort.kp_ref, normalizedCoordinator, true);
			return { kind: 'ready', keyPackageRef: coordinatorLastResort.kp_ref };
		}
		// Foreign: another device published it. Publishing our own would evict
		// it: future Welcomes would cite ours instead, while a Welcome already
		// stored against the foreign entry stays processable only by devices
		// holding its private key (Welcome processing is local — eviction strands
		// future citations, not stored ones). Caller must prompt link/take-over;
		// the meta-doc repair path (§11.5, repairLastResortAlignment) resolves
		// this case automatically for linked devices.
		return {
			kind: 'foreign',
			keyPackageRef: coordinatorLastResort.kp_ref,
			coordinatorKey: normalizedCoordinator
		};
	}

	// 3. Coordinator has no last-resort for us -> safe to publish ours, minting
	// one first if the device holds none (single-flight, see getOrMintLastResort).
	const lastResort = await getOrMintLastResort(ownerPubkey, options.asked ?? false);
	await publishChatKeyPackage(lastResort.keyPackageRef, normalizedCoordinator);
	return { kind: 'ready', keyPackageRef: lastResort.keyPackageRef };
}

/**
 * Last-resort take-over: publish this device's last-resort to `coordinatorKey`,
 * evicting whatever foreign last-resort is there. User-facing conflict prompts
 * pass `{ asked: true }` so they still prompt after an earlier proof decline;
 * automatic callers omit it. Returns the published ref.
 */
export async function takeOverLastResort(
	coordinatorKey: string,
	options: { asked?: boolean } = {}
): Promise<string> {
	const ownerPubkey = normalizePubKey(getActivePubkey());
	const normalizedCoordinator = normalizePubKey(coordinatorKey);
	const lastResort = await getOrMintLastResort(ownerPubkey, options.asked ?? false);
	await publishChatKeyPackage(lastResort.keyPackageRef, normalizedCoordinator);
	return lastResort.keyPackageRef;
}

/**
 * Explicit user rotation of the last-resort: always mints a fresh proved
 * package with the chosen lifetime and publishes it on `coordinatorKey`.
 * Distinct from takeOverLastResort, which reuses held canonical material.
 */
export async function rotateLastResort(coordinatorKey: string): Promise<string> {
	const created = await createChatKeyPackage({
		isLastResort: true,
		label: 'Last resort',
		asked: true
	});
	await publishChatKeyPackage(created.record.keyPackageRef, coordinatorKey);
	return created.record.keyPackageRef;
}

export function decodeStoredKeyPackage(record: StoredKeyPackageRecord): {
	keyPackage: KeyPackage;
	privateKeyPackage: PrivateKeyPackage;
} {
	const keyPackageDecoded = keyPackageDecoder(base64ToBytes(record.keyPackageBase64), 0);
	const privateKeyPackageDecoded = privateKeyPackageDecoder(
		base64ToBytes(record.privateKeyPackageBase64),
		0
	);
	if (!keyPackageDecoded || !privateKeyPackageDecoded) {
		throw new Error(`Unable to decode key package ${record.keyPackageRef}`);
	}
	return {
		keyPackage: keyPackageDecoded[0],
		privateKeyPackage: privateKeyPackageDecoded[0]
	};
}

export async function publishChatKeyPackage(keyPackageRef: string, coordinatorKey: string) {
	const record = getChatKeyPackage(keyPackageRef);
	if (!record) {
		throw new Error('Key package not found');
	}
	const normalizedCoordinator = normalizePubKey(coordinatorKey);
	const account = requireActiveAccount('You must be logged in to manage key packages');
	const result = await withCoordinatorClientRetry(account, normalizedCoordinator, (client) =>
		client.PublishKeyPackage({
			kp_ref: record.keyPackageRef,
			kp_64: record.keyPackageBase64
		})
	);
	markCoordinatorUsed(normalizedCoordinator);
	await markKeyPackagePublished(record.keyPackageRef, normalizedCoordinator, result.last_resort);
	void queryClient.invalidateQueries({
		queryKey: chatQueryKeys.coordinators(account.pubkey)
	});
}

export async function removeChatKeyPackage(
	keyPackageRef: string,
	input: { coordinatorKey?: string; localOnly?: boolean } = {}
) {
	const record = getChatKeyPackage(keyPackageRef);
	const normalizedCoordinator = input.coordinatorKey?.trim()
		? normalizePubKey(input.coordinatorKey)
		: undefined;
	const shouldRemoveRemotely = !input.localOnly;

	if (!record && !normalizedCoordinator) {
		throw new Error('Key package not found');
	}

	if (shouldRemoveRemotely) {
		const account = requireActiveAccount('You must be logged in to manage key packages');
		const coordinatorKeys = normalizedCoordinator
			? [normalizedCoordinator]
			: dedupeStrings(record?.publishedCoordinatorKeys ?? []);

		for (const coordinatorKey of coordinatorKeys) {
			// Never skip on a cached listing: its scope can differ from the view
			// that asked for removal, and a stale miss would leave a live package
			// behind while local state forgets it.
			try {
				await withCoordinatorClient(account, coordinatorKey, (client) =>
					client.RemoveKeyPackages({ kp_refs: [keyPackageRef] })
				);
			} catch (error) {
				// Idempotent removal: a KP that no longer exists remotely must not
				// block local cleanup, later coordinators, or invalidation. Treat any
				// failure as already-removed; a copy that somehow survives shows up as
				// an orphaned remote entry on the config page, where it can be removed
				// again.
				console.warn(
					`Key package ${keyPackageRef} already absent (or coordinator unreachable) on ${coordinatorKey}:`,
					error instanceof Error ? error.message : error
				);
			}
		}

		// Mirror publishChatKeyPackage: cascade-invalidate so the shared
		// available-key-packages query (directory, dialog, coordinator page) refreshes.
		void queryClient.invalidateQueries({
			queryKey: chatQueryKeys.coordinators(account.pubkey)
		});
	}

	if (record) {
		if (normalizedCoordinator && shouldRemoveRemotely) {
			await setKeyPackages(
				chatKeyPackagesStore.keyPackages.map((entry) =>
					entry.keyPackageRef !== keyPackageRef
						? entry
						: {
								...entry,
								publishedCoordinatorKeys: entry.publishedCoordinatorKeys.filter(
									(entryCoordinatorKey) => entryCoordinatorKey !== normalizedCoordinator
								)
							}
				)
			);
			if (record.isLastResort) {
				// spec §10.5/§11.5: a retracted publish claim must leave the meta
				// document too — replace-on-adopt (§4.2) makes the current
				// `coordinators` set authoritative, so a claim left in the doc is
				// restored on every adoption (and the coordinator with it).
				onMetaStateChange();
			}
			return;
		}

		await setKeyPackages(
			chatKeyPackagesStore.keyPackages.filter((entry) => entry.keyPackageRef !== keyPackageRef)
		);
		// No meta trigger on a full record drop: an absent lastResort entry is
		// indistinguishable from a legacy document (spec §4.2), so pushing it
		// retracts nothing — peers converge by observation instead (the §11.5
		// resolution prunes claims once the coordinator no longer serves the ref).
	}
}

/**
 * Retract the account's last-resort claim from one coordinator only ("Stop
 * publishing here"): keep the coordinator and its chats, drop the claim from
 * the local record, retire automatic coverage there, refresh the meta document
 * so linked devices converge, and ask the coordinator to remove the package.
 * Returns whether the coordinator confirmed removing what it still serves.
 *
 * Matches Staircase: a live group on the coordinator only allows this on a
 * single-device account; with linked devices the page hides it because a
 * sibling with a chat there would publish again.
 */
export async function retractLastResortFromCoordinator(coordinatorKey: string): Promise<boolean> {
	const ownerPubkey = normalizePubKey(getActivePubkey());
	const normalizedCoordinator = normalizePubKey(coordinatorKey);
	const linked = isMultiDeviceActive(ownerPubkey);
	if (linked) {
		const groups = await (await getChatStorage()).listGroups(ownerPubkey);
		if (groups.some((group) => normalizePubKey(group.coordinatorKey) === normalizedCoordinator)) {
			throw new Error(
				'Stop publishing on this coordinator is not available while it has chats and multi-device is on.'
			);
		}
	}
	const localLastResortRefs = new Set(
		chatKeyPackagesStore.keyPackages
			.filter((entry) => normalizePubKey(entry.ownerPubkey) === ownerPubkey && entry.isLastResort)
			.map((entry) => entry.keyPackageRef)
	);
	const markedRefs = chatKeyPackagesStore.keyPackages
		.filter(
			(entry) =>
				normalizePubKey(entry.ownerPubkey) === ownerPubkey &&
				entry.isLastResort &&
				entry.publishedCoordinatorKeys.includes(normalizedCoordinator)
		)
		.map((entry) => entry.keyPackageRef);
	retireAutoCoverage(ownerPubkey, [normalizedCoordinator], { force: !linked });
	if (markedRefs.length > 0) {
		await setKeyPackages(
			chatKeyPackagesStore.keyPackages.map((entry) =>
				normalizePubKey(entry.ownerPubkey) === ownerPubkey &&
				entry.isLastResort &&
				entry.publishedCoordinatorKeys.includes(normalizedCoordinator)
					? {
							...entry,
							publishedCoordinatorKeys: entry.publishedCoordinatorKeys.filter(
								(key) => key !== normalizedCoordinator
							)
						}
					: entry
			)
		);
		onMetaStateChange();
	}
	const account = requireActiveAccount('You must be logged in to manage key packages');
	let confirmed = true;
	try {
		// Ask what the coordinator actually serves, then remove only packages of
		// ours this device holds — naming a stale ref makes kp_remove refuse the lot.
		const available = await fetchCoordinatorAvailableKeyPackages(normalizedCoordinator, {
			force: true,
			search: [ownerPubkey]
		});
		const served = available
			.filter(
				(entry) =>
					normalizePubKey(entry.pk) === ownerPubkey &&
					entry.last_resort &&
					localLastResortRefs.has(entry.kp_ref)
			)
			.map((entry) => entry.kp_ref);
		if (served.length > 0) {
			await withCoordinatorClient(account, normalizedCoordinator, (client) =>
				client.RemoveKeyPackages({ kp_refs: served })
			);
		}
	} catch (error) {
		confirmed = false;
		console.warn(
			`[key-packages] stop publishing on ${getCoordinatorLabel(normalizedCoordinator)}: removal not confirmed`,
			error instanceof Error ? error.message : error
		);
	}
	void queryClient.invalidateQueries({
		queryKey: chatQueryKeys.coordinators(account.pubkey)
	});
	return confirmed;
}

/**
 * Remove an orphaned (or stale older) remote last-resort and put our held
 * canonical package in its place, or let ensure mint one when we hold none.
 * Matches Staircase's KeyPackageSweep: deletion of a stray last-resort must not
 * leave the account unreachable, and publishing the held canonical directly
 * avoids trusting a stale local publish marker.
 */
export async function removeOrphanedLastResortPackage(
	keyPackageRef: string,
	coordinatorKey: string
): Promise<EnsureLastResortResult | undefined> {
	const ownerPubkey = normalizePubKey(getActivePubkey());
	const normalizedCoordinator = normalizePubKey(coordinatorKey);
	await removeChatKeyPackage(keyPackageRef, { coordinatorKey: normalizedCoordinator });
	const canonical = pickLastResortRecord(ownerPubkey);
	if (canonical) {
		await publishChatKeyPackage(canonical.keyPackageRef, normalizedCoordinator);
		return undefined;
	}
	return ensureLastResortPublished(normalizedCoordinator, { asked: true });
}

let lastReconciledOwnerPubkey = '';

export async function reconcilePublishedKeyPackagesForActiveAccount() {
	const account = requireActiveAccount('You must be logged in to manage key packages');
	const ownerPubkey = normalizePubKey(account.pubkey);
	const localKeyPackages = listChatKeyPackages(ownerPubkey);
	if (localKeyPackages.length === 0) {
		lastReconciledOwnerPubkey = ownerPubkey;
		return;
	}

	const coordinatorKeys = dedupeStrings(listKnownCoordinatorKeys().map(normalizePubKey));
	for (const keyPackage of localKeyPackages) {
		for (const coordinatorKey of keyPackage.publishedCoordinatorKeys) {
			const normalizedCoordinatorKey = normalizePubKey(coordinatorKey);
			if (!coordinatorKeys.includes(normalizedCoordinatorKey)) {
				coordinatorKeys.push(normalizedCoordinatorKey);
			}
		}
	}

	const availableRefsByCoordinator: Record<string, string[]> = {};
	// Parallel: one offline coordinator must not stall drift-repair for the
	// rest (previously serial, and a failure aborted the whole reconcile).
	const outcomes = await Promise.all(
		coordinatorKeys.map(async (coordinatorKey) => {
			try {
				const result = await queryClient.fetchQuery({
					queryKey: chatQueryKeys.availableKeyPackages(ownerPubkey, coordinatorKey, [ownerPubkey]),
					queryFn: () =>
						fetchCoordinatorAvailableKeyPackages(coordinatorKey, { search: [ownerPubkey] }),
					staleTime: 30 * 1000
				});
				return { coordinatorKey, result, error: undefined as unknown };
			} catch (error) {
				return { coordinatorKey, result: undefined, error };
			}
		})
	);
	for (const { coordinatorKey, result, error } of outcomes) {
		if (error !== undefined) {
			// Unverifiable (offline/unreachable): keep that coordinator's markers —
			// absent from a response is not the same as unpublished. The breaker
			// fast-failing is expected while the coordinator is down — debug only.
			const log = isCoordinatorReadBackoffError(error) ? console.debug : console.warn;
			log(
				`[key-packages] reconcile: ${getCoordinatorLabel(coordinatorKey)} unreachable, keeping local publish markers`,
				error instanceof Error ? error.message : error
			);
			continue;
		}
		availableRefsByCoordinator[coordinatorKey] = result!
			.filter((entry) => normalizePubKey(entry.pk) === ownerPubkey)
			.map((entry) => entry.kp_ref);
	}

	await setKeyPackages(
		chatKeyPackagesStore.keyPackages.map((entry) => {
			if (normalizePubKey(entry.ownerPubkey) !== ownerPubkey) return entry;
			const publishedCoordinatorKeys = entry.publishedCoordinatorKeys.filter((coordinatorKey) => {
				const refs = availableRefsByCoordinator[normalizePubKey(coordinatorKey)];
				// undefined = never verified in this pass (failed leg): marker stays.
				return refs === undefined || refs.includes(entry.keyPackageRef);
			});
			return publishedCoordinatorKeys.length === entry.publishedCoordinatorKeys.length
				? entry
				: { ...entry, publishedCoordinatorKeys };
		})
	);
	lastReconciledOwnerPubkey = ownerPubkey;
}

export function shouldReconcilePublishedKeyPackages(ownerPubkey?: string) {
	if (!ownerPubkey) return false;
	return normalizePubKey(ownerPubkey) !== lastReconciledOwnerPubkey;
}

async function markKeyPackagePublished(
	keyPackageRef: string,
	coordinatorKey: string,
	isLastResort?: boolean
) {
	const normalizedCoordinator = normalizePubKey(coordinatorKey);
	const owner = chatKeyPackagesStore.keyPackages.find(
		(entry) => entry.keyPackageRef === keyPackageRef
	)?.ownerPubkey;
	await setKeyPackages(
		chatKeyPackagesStore.keyPackages.map((entry) => {
			if (entry.keyPackageRef === keyPackageRef) {
				const publishedCoordinatorKeys = entry.publishedCoordinatorKeys.includes(
					normalizedCoordinator
				)
					? entry.publishedCoordinatorKeys
					: [...entry.publishedCoordinatorKeys, normalizedCoordinator];
				return {
					...entry,
					isLastResort: isLastResort ?? entry.isLastResort,
					publishedCoordinatorKeys
				};
			}
			// Coordinator keeps exactly one last-resort per identity (quota = 1):
			// publishing this one as last-resort evicts any other last-resort of
			// the same owner on that coordinator, so drop the stale local claim
			// now instead of waiting for reconcile.
			if (
				isLastResort &&
				owner !== undefined &&
				entry.ownerPubkey === owner &&
				entry.isLastResort &&
				entry.publishedCoordinatorKeys.includes(normalizedCoordinator)
			) {
				return {
					...entry,
					publishedCoordinatorKeys: entry.publishedCoordinatorKeys.filter(
						(key) => key !== normalizedCoordinator
					)
				};
			}
			return entry;
		})
	);
	if (isLastResort) {
		// spec §10.5/§11.5: an existing key package promoted to last-resort on
		// publish must reach the meta document for cross-device Welcome coverage.
		onMetaStateChange();
	}
}

/**
 * The account's currently-published last-resort key package, for the meta
 * document (spec §4.2/§11.5). Returns undefined when the device holds none.
 * Both fields are the base64 the record already stores.
 */
/**
 * The canonical last-resort record (§11.5): prefer one carrying at least one
 * publish claim — it is the invite surface coordinators serve — with newest
 * mint as tie-break; an unpublished local mint is the fallback, never the
 * winner over a published one. Explicit sort: do not rely on store order.
 *
 * Sticky identity: the package the tip currently carries (the claim baseline)
 * keeps the slot while a retraction of it is pending — a full unpublish must
 * re-publish the SAME entry with `coordinators: []` (the only readable
 * retraction), never rotate to another local record, which would strand the
 * retraction: peers would adopt a rotation and never see the empty set. The
 * sticky record only beats OLDER claim-bearers (pre-rotation leftovers): a
 * NEWER claim-bearing record is an explicit rotation (the config page mints
 * then publishes) and must displace the tip identity, or the rotation never
 * replicates — peers' repair would publish the stale sticky package right
 * back over it.
 */
interface KeyPackageFacts {
	proven: boolean;
	notBefore?: number;
	notAfter?: number;
	/** Unix seconds (`notBefore` plus the 24h clock-skew backdate). */
	mintedAt?: number;
	lifetimeDays?: number;
}

const KEY_PACKAGE_LIFETIME_SKEW_SECONDS = Number(KEY_PACKAGE_NOT_BEFORE_SLACK_SECONDS);
const KEY_PACKAGE_LIFETIME_DAY_TOLERANCE_SECONDS = 3_600;
const keyPackageFactsCache = new Map<string, KeyPackageFacts>();

function keyPackageFactsOf(record: StoredKeyPackageRecord): KeyPackageFacts {
	const cached = keyPackageFactsCache.get(record.keyPackageRef);
	if (cached) return cached;
	let facts: KeyPackageFacts = { proven: false };
	try {
		const decoded = keyPackageDecoder(base64ToBytes(record.keyPackageBase64), 0);
		const leaf = decoded?.[0]?.leafNode;
		if (leaf) {
			const identity =
				leaf.credential && 'identity' in leaf.credential
					? new TextDecoder().decode(leaf.credential.identity)
					: '';
			const notBefore = leaf.lifetime ? Number(leaf.lifetime.notBefore) : undefined;
			const notAfter = leaf.lifetime ? Number(leaf.lifetime.notAfter) : undefined;
			const mintedAt =
				notBefore !== undefined ? notBefore + KEY_PACKAGE_LIFETIME_SKEW_SECONDS : undefined;
			const span =
				notAfter !== undefined && mintedAt !== undefined ? notAfter - mintedAt : undefined;
			const lifetimeDays =
				span !== undefined
					? KEY_PACKAGE_LIFETIME_DAY_CHOICES.find(
							(days) => Math.abs(span - days * 86_400) <= KEY_PACKAGE_LIFETIME_DAY_TOLERANCE_SECONDS
						)
					: undefined;
			facts = {
				proven: Boolean(
					identity &&
					verifyLeafAccountIdentityProof(identity, leaf.signaturePublicKey, leaf.extensions)
				),
				notBefore,
				notAfter,
				mintedAt,
				lifetimeDays
			};
		}
	} catch {
		facts = { proven: false };
	}
	if (keyPackageFactsCache.size >= 512) {
		const first = keyPackageFactsCache.keys().next().value;
		if (first !== undefined) keyPackageFactsCache.delete(first);
	}
	keyPackageFactsCache.set(record.keyPackageRef, facts);
	return facts;
}

interface LastResortLifetimeChoice {
	days: number;
	/** Unix seconds; set when a choice was made locally or followed from a shared package. */
	chosenAt?: number;
}

const LAST_RESORT_LIFETIME_KEY = 'cordn.keyPackageLifetime';
export const KEY_PACKAGE_LIFETIME_DAY_CHOICES = [30, 60, 90] as const;
const DEFAULT_KEY_PACKAGE_LIFETIME_DAYS = 60;
let keyPackageLifetimeChoices: Record<string, LastResortLifetimeChoice> | null = null;

function loadKeyPackageLifetimeChoices(): Record<string, LastResortLifetimeChoice> {
	if (!keyPackageLifetimeChoices) {
		keyPackageLifetimeChoices = {};
		if (browser) {
			try {
				keyPackageLifetimeChoices = JSON.parse(
					localStorage.getItem(LAST_RESORT_LIFETIME_KEY) ?? '{}'
				) as Record<string, LastResortLifetimeChoice>;
			} catch {
				/* corrupted -> start empty */
			}
		}
	}
	return keyPackageLifetimeChoices;
}

function saveKeyPackageLifetimeChoice(owner: string, choice: LastResortLifetimeChoice): void {
	const choices = loadKeyPackageLifetimeChoices();
	choices[owner] = choice;
	if (browser) localStorage.setItem(LAST_RESORT_LIFETIME_KEY, JSON.stringify(choices));
}

function isLifetimeChoiceDays(value: number): boolean {
	return (KEY_PACKAGE_LIFETIME_DAY_CHOICES as readonly number[]).includes(value);
}

export function getKeyPackageLifetimeDays(ownerPubkey?: string): number {
	const rawOwner = ownerPubkey ?? manager.getActive()?.pubkey;
	const stored = rawOwner
		? loadKeyPackageLifetimeChoices()[normalizePubKey(rawOwner)]?.days
		: undefined;
	return stored !== undefined && isLifetimeChoiceDays(stored)
		? stored
		: DEFAULT_KEY_PACKAGE_LIFETIME_DAYS;
}

/**
 * Choose how long new last-resort key packages live (30/60/90 days). `chosenAt`
 * moves past every held package's mint time so the next reconcile mints a new
 * package for the choice instead of reusing an older one.
 */
export function setKeyPackageLifetimeDays(days: number, ownerPubkey?: string): void {
	if (!isLifetimeChoiceDays(days))
		throw new Error('Key package lifetime must be 30, 60 or 90 days');
	const owner = normalizePubKey(ownerPubkey ?? getActivePubkey());
	if (days === getKeyPackageLifetimeDays(owner)) return;
	const newestHeldMinted = chatKeyPackagesStore.keyPackages.reduce((max, kp) => {
		if (!kp.isLastResort || normalizePubKey(kp.ownerPubkey) !== owner) return max;
		return Math.max(max, keyPackageFactsOf(kp).mintedAt ?? 0);
	}, 0);
	const chosenAt = Math.max(Math.floor(Date.now() / 1000), newestHeldMinted + 1);
	saveKeyPackageLifetimeChoice(owner, { days, chosenAt });
	void maintainReachability({ publish: getAutoPublishKeyPackages() }).catch(() => undefined);
}

/**
 * Staircase's fitToServe: a shared last-resort is fit to serve while it carries
 * a current-wording proof for its account and has more than half of the chosen
 * lifetime left (and was not minted longer than the chosen setting). Packages
 * with no lifetime field keep serving once proven, matching Staircase.
 */
export function isLastResortFitToServe(
	record: StoredKeyPackageRecord,
	nowSeconds = Math.floor(Date.now() / 1000)
): boolean {
	const facts = keyPackageFactsOf(record);
	if (!facts.proven) return false;
	if (facts.notAfter === undefined) return true;
	const days = getKeyPackageLifetimeDays(record.ownerPubkey);
	const chosen = loadKeyPackageLifetimeChoices()[normalizePubKey(record.ownerPubkey)]?.chosenAt;
	if (chosen !== undefined && (facts.mintedAt ?? 0) < chosen) return false;
	if (facts.lifetimeDays !== undefined && facts.lifetimeDays !== days) return false;
	const left = facts.notAfter - nowSeconds;
	return left > (days * 86_400) / 2 && left <= (days + 1) * 86_400;
}

/** The lifetime choice travels inside a replicated package's mint span (newest proven mint wins). */
function followLastResortLifetime(record: StoredKeyPackageRecord, owner: string): void {
	const facts = keyPackageFactsOf(record);
	if (!facts.proven || facts.lifetimeDays === undefined || facts.mintedAt === undefined) return;
	const current = loadKeyPackageLifetimeChoices()[owner];
	if ((current?.chosenAt ?? 0) > facts.mintedAt) return;
	const mintedAt = facts.mintedAt;
	const newerHeld = chatKeyPackagesStore.keyPackages.some((other) => {
		if (
			!other.isLastResort ||
			normalizePubKey(other.ownerPubkey) !== owner ||
			other.keyPackageRef === record.keyPackageRef
		)
			return false;
		const f = keyPackageFactsOf(other);
		return (
			f.proven &&
			f.mintedAt !== undefined &&
			(f.mintedAt > mintedAt ||
				(f.mintedAt === mintedAt && other.keyPackageRef > record.keyPackageRef))
		);
	});
	if (newerHeld) return;
	saveKeyPackageLifetimeChoice(owner, { days: facts.lifetimeDays, chosenAt: mintedAt });
}

function pickLastResortRecord(ownerPubkey: string): StoredKeyPackageRecord | undefined {
	const held = chatKeyPackagesStore.keyPackages.filter(
		(kp) => kp.isLastResort && normalizePubKey(kp.ownerPubkey) === ownerPubkey
	);
	// Staircase's canonicalLastResort: fit packages outrank proven-only ones,
	// which outrank any held package, so linked devices converge on a proven one.
	let pool = held.filter((kp) => isLastResortFitToServe(kp));
	if (pool.length === 0) pool = held.filter((kp) => keyPackageFactsOf(kp).proven);
	if (pool.length === 0) pool = held;
	const candidates = pool.sort((a, b) => b.createdAt - a.createdAt);
	const baseline = getLastResortClaimBaseline(ownerPubkey);
	const stickyIdx = baseline
		? candidates.findIndex((kp) => kp.keyPackageRef === baseline.keyPackageRef)
		: -1;
	const publishedIdx = candidates.findIndex((kp) => kp.publishedCoordinatorKeys.length > 0);
	if (stickyIdx !== -1 && (publishedIdx === -1 || stickyIdx < publishedIdx)) {
		return candidates[stickyIdx]!;
	}
	return candidates[publishedIdx] ?? candidates[0];
}

export function getLastResortKeyPackageEntry(
	ownerPubkey?: string
): LastResortKeyPackageEntry | undefined {
	const record = pickLastResortRecord(normalizePubKey(ownerPubkey ?? getActivePubkey()));
	if (!record) return undefined;
	return {
		keyPackage: record.keyPackageBase64,
		privateKeyPackage: record.privateKeyPackageBase64,
		// Carry the per-coordinator publish state so linked devices restore the
		// coordinator list + the kp's coordinator markers (spec §11.5 extension).
		coordinators: record.publishedCoordinatorKeys
	};
}

/** Ref of the canonical last-resort pick — the §11.5 identity the tip carries.
 *  Used by the multi-device publish path to record the claim baseline for the
 *  entry it just sealed. */
export function getLastResortKeyPackageRef(): string | undefined {
	return pickLastResortRecord(normalizePubKey(getActivePubkey()))?.keyPackageRef;
}

// --- Tip claim baseline (device-local, per owner) ------------------------------
//
// The last ADOPTED or SEALED last-resort entry: which package the tip carries
// and its explicit claim set. Two readers:
//  - the sticky pick above (a full unpublish keeps the identity); and
//  - the tip-vs-tip retraction diff in loadLastResortKeyPackage — adoption must
//    not infer a retraction from mutable local markers, because the startup
//    observation reconcile can prune those before adoption runs, erasing the
//    retirement signal and letting the reachability pass resurrect the purge.
// Memory-first so non-browser callers behave; persisted per owner.

interface LastResortClaimBaseline {
	keyPackageRef: string;
	coordinators: string[];
}

const LAST_RESORT_BASELINE_KEY = 'cordn.lastResortClaimBaseline';
let claimBaselines: Record<string, LastResortClaimBaseline> | null = null;

function loadClaimBaselines(): Record<string, LastResortClaimBaseline> {
	if (!claimBaselines) {
		claimBaselines = {};
		if (browser) {
			try {
				claimBaselines = JSON.parse(
					localStorage.getItem(LAST_RESORT_BASELINE_KEY) ?? '{}'
				) as Record<string, LastResortClaimBaseline>;
			} catch {
				/* corrupted → start empty */
			}
		}
	}
	return claimBaselines;
}

export function getLastResortClaimBaseline(
	ownerPubkey?: string
): LastResortClaimBaseline | undefined {
	return loadClaimBaselines()[normalizePubKey(ownerPubkey ?? getActivePubkey())];
}

export function setLastResortClaimBaseline(
	baseline: LastResortClaimBaseline | undefined,
	ownerPubkey?: string
): void {
	const owner = normalizePubKey(ownerPubkey ?? getActivePubkey());
	const baselines = loadClaimBaselines();
	if (baseline) {
		baselines[owner] = {
			keyPackageRef: baseline.keyPackageRef,
			coordinators: [...baseline.coordinators]
		};
	} else {
		delete baselines[owner];
	}
	if (browser) {
		localStorage.setItem(LAST_RESORT_BASELINE_KEY, JSON.stringify(baselines));
	}
}

/** Set equality over coordinator pubkeys (claim sets are deduped by construction). */
function sameClaimSet(a: string[], b: string[]): boolean {
	if (a.length !== b.length) return false;
	const set = new Set(a.map(normalizePubKey));
	return b.every((key) => set.has(key));
}

/**
 * Load the account's last-resort key package from a meta document (spec §11.5)
 * so this device can process a Welcome built against it. Idempotent by
 * `keyPackageRef`: a package already held is not re-added — but its publish
 * claims are re-adopted (replace-on-adopt, spec §4.2 `coordinators`). Returns
 * true if newly loaded, false if it was already present.
 */
export async function loadLastResortKeyPackage(entry: LastResortKeyPackageEntry): Promise<boolean> {
	const ownerPubkey = normalizePubKey(getActivePubkey());
	const keyPackageDecoded = keyPackageDecoder(base64ToBytes(entry.keyPackage), 0);
	if (!keyPackageDecoded) throw new Error('Unable to decode last-resort key package');
	const cipherSuite = await getCipherSuite();
	const keyPackageRef = bytesToHex(await makeKeyPackageRef(keyPackageDecoded[0], cipherSuite.hash));
	const coordinators = (entry.coordinators ?? []).map((c) => normalizePubKey(c));
	const held = chatKeyPackagesStore.keyPackages.find((kp) => kp.keyPackageRef === keyPackageRef);
	if (held) {
		// Replace-on-adopt: `coordinators` is the CURRENT claim set of the carried
		// package (spec §4.2), so a peer's retraction lands here too — without it a
		// purged coordinator's claim survives every adoption and the coordinator
		// resurrects with it. Absent field = legacy doc: no claim information, never
		// read as a retraction. Skipped while a local last-resort edit is still
		// unsaved to the tip (reconcile-before-push would otherwise re-import the
		// peer's older snapshot and erase this device's retraction/rotation before
		// it reaches the wire); the owed-publish sweep pushes it, then adoption
		// resumes. An incoming entry identical to the local view is never deferred:
		// observation may have pruned its markers first, and adoption is then the
		// only remaining retraction/retirement signal. Nothing would be overwritten.
		const canAdoptClaims =
			entry.coordinators !== undefined &&
			(metaViewHash({ lastResortKeyPackage: entry }) ===
				metaViewHash({ lastResortKeyPackage: getLastResortKeyPackageEntry() }) ||
				!hasUnpublishedLastResortChange());
		if (canAdoptClaims) {
			// The retraction is tip-vs-tip — the previous EXPLICIT claim set for
			// this package minus this document's — not local-markers-vs-doc: the
			// startup observation reconcile can prune the local marker first,
			// which would erase the signal (and the retirement) while the purge
			// still needs it.
			const baseline = getLastResortClaimBaseline(ownerPubkey);
			const previousClaims =
				baseline?.keyPackageRef === keyPackageRef
					? baseline.coordinators
					: held.publishedCoordinatorKeys;
			const retracted = previousClaims.filter((key) => !coordinators.includes(key));
			if (!sameClaimSet(held.publishedCoordinatorKeys, coordinators)) {
				await setKeyPackages(
					chatKeyPackagesStore.keyPackages.map((kp) =>
						kp.keyPackageRef === keyPackageRef
							? { ...kp, publishedCoordinatorKeys: coordinators }
							: kp
					)
				);
				for (const coordinator of coordinators) markCoordinatorUsed(coordinator);
			}
			// A coordinator the current set just dropped was purged fleet-wide:
			// retire it from automatic coverage (device-local, per owner; any later
			// use re-arms it) or the reachability pass would re-publish the
			// last-resort to it and resurrect the deletion.
			if (retracted.length) retireAutoCoverage(ownerPubkey, retracted);
			setLastResortClaimBaseline({ keyPackageRef, coordinators }, ownerPubkey);
		}
		return false; // already held
	}
	const privateKeyPackageDecoded = privateKeyPackageDecoder(
		base64ToBytes(entry.privateKeyPackage),
		0
	);
	if (!privateKeyPackageDecoded)
		throw new Error('Unable to decode last-resort private key package');
	// Coordinator association (spec §11.5 + cordn-web): the meta doc carries the
	// coordinators this last-resort is published to, so a linked device restores
	// the full state — the kp record's per-coordinator markers AND the coordinator
	// list (markCoordinatorUsed). Mirrors seedGroup marking the group's coordinator
	// on adoption; fires only on first load (early-return above), so once-per-kp —
	// same frequency profile as seedGroup.
	// Mint time travels inside the authenticated KeyPackage bytes. Local mints,
	// replicas, and records loaded from storage all use the same derived value,
	// so the canonical-pick rotation order cannot differ between devices.
	const timestamp = keyPackageMintedAt(keyPackageDecoded[0], Date.now());
	const record: StoredKeyPackageRecord = {
		id: `${ownerPubkey.slice(0, 8)}-lr-${timestamp}`,
		ownerPubkey,
		label: 'Last resort (replicated)',
		isLastResort: true,
		keyPackageRef,
		keyPackageBase64: entry.keyPackage,
		privateKeyPackageBase64: entry.privateKeyPackage,
		cipherSuite: CLI_CIPHERSUITE,
		createdAt: timestamp,
		publishedCoordinatorKeys: coordinators
	};
	followLastResortLifetime(record, ownerPubkey);
	await setKeyPackages([record, ...chatKeyPackagesStore.keyPackages]);
	// Establish each coordinator relationship so they appear in the coordinator
	// list + operational queries — idempotent if already known.
	for (const c of coordinators) markCoordinatorUsed(c);
	if (entry.coordinators !== undefined) {
		// First adoption of this package: it IS what the tip carries now.
		setLastResortClaimBaseline({ keyPackageRef, coordinators }, ownerPubkey);
	}
	return true;
}

let lastResortRepairInFlight = false;

/**
 * Repair the §11.5 invariant after a meta adoption: the last-resort each
 * coordinator serves must be processable by every device — it either IS the
 * fleet-held pick, or we hold the coordinator's entry so it can become the
 * pick. Order matters: marker reconcile FIRST, because stale markers poison
 * both the pick and the planner. Coordinator IO is bounded to known
 * coordinators (markers alone never implicate — a removed coordinator is
 * never resurrected), cached, offline-tolerant. Publishes/re-marks ride the
 * existing onMetaStateChange → meta republish lane, so the repaired state
 * propagates and peers converge; the loop terminates because the next pass
 * sees coordinator == pick (or the re-adopted entry as the pick).
 */
export async function repairLastResortAlignment(): Promise<void> {
	if (lastResortRepairInFlight) return;
	lastResortRepairInFlight = true;
	try {
		const ownerPubkey = normalizePubKey(getActivePubkey());
		// (a) true up markers: prune claims the coordinator no longer serves.
		await reconcilePublishedKeyPackagesForActiveAccount();
		// (b) the pick, over post-reconcile truth.
		const pick = pickLastResortRecord(ownerPubkey);
		if (!pick) return;
		const implicated = pick.publishedCoordinatorKeys.map(normalizePubKey);
		// (c) observe every known coordinator in parallel (cached; one offline
		// leg must not stall the rest). Retired coordinators (an adopted
		// retraction) stay out: their orphaned remote copies must not be
		// re-adopted as claims (spec §11.5).
		const observations = await Promise.all(
			dedupeStrings(
				listKnownCoordinatorKeys()
					.map(normalizePubKey)
					.filter((coordinatorKey) => !isAutoCoverageRetired(ownerPubkey, coordinatorKey))
			).map(async (coordinatorKey) => {
				try {
					const available = await queryClient.fetchQuery({
						queryKey: chatQueryKeys.availableKeyPackages(ownerPubkey, coordinatorKey, [
							ownerPubkey
						]),
						queryFn: () =>
							fetchCoordinatorAvailableKeyPackages(coordinatorKey, { search: [ownerPubkey] }),
						staleTime: 30 * 1000
					});
					const served = available
						.filter((entry) => normalizePubKey(entry.pk) === ownerPubkey && entry.last_resort)
						.sort((a, b) => b.at - a.at)[0];
					return { coordinatorKey, servedRef: served?.kp_ref, unreachable: false };
				} catch (error) {
					const log = isCoordinatorReadBackoffError(error) ? console.debug : console.warn;
					log(
						`[key-packages] repair: ${getCoordinatorLabel(coordinatorKey)} unreachable, skipping`,
						error instanceof Error ? error.message : error
					);
					return { coordinatorKey, servedRef: undefined, unreachable: true };
				}
			})
		);
		// (d+e) plan per coordinator and execute.
		for (const observation of observations) {
			const plan = planLastResortRepair({
				pickRef: pick.keyPackageRef,
				coordinatorLastResortRef: observation.servedRef,
				reachable: !observation.unreachable,
				heldLocally: observation.servedRef
					? chatKeyPackagesStore.keyPackages.some(
							(kp) => kp.keyPackageRef === observation.servedRef
						)
					: false,
				implicated: implicated.includes(observation.coordinatorKey)
			});
			if (plan.kind === 'remark') {
				// Zero coordinator writes: the served entry is held locally, so
				// re-adopt it as canonical (marker restore flips the pick to it).
				markCoordinatorUsed(observation.coordinatorKey);
				await markKeyPackagePublished(plan.keyPackageRef, observation.coordinatorKey, true);
				console.debug(
					`[key-packages] repair: re-adopted ${plan.keyPackageRef.slice(0, 12)}… as canonical on ${getCoordinatorLabel(observation.coordinatorKey)}`
				);
			} else if (plan.kind === 'publish') {
				await publishChatKeyPackage(plan.keyPackageRef, observation.coordinatorKey);
				console.debug(
					`[key-packages] repair: published ${plan.keyPackageRef.slice(0, 12)}… over a foreign/absent last-resort on ${getCoordinatorLabel(observation.coordinatorKey)}`
				);
			}
		}
	} catch (error) {
		console.warn('[key-packages] last-resort repair failed', error);
	} finally {
		lastResortRepairInFlight = false;
	}
}

/**
 * Whether Cordn keeps a last-resort key package published on every known
 * coordinator automatically (opt-out; default on). When off, the chat-home
 * callout and "Ensure reachable" stay the manual path.
 */
const autoPublishKeyPackagesSetting = persistedChatBool('cordn.autoPublishKeyPackages');

export function getAutoPublishKeyPackages(): boolean {
	return autoPublishKeyPackagesSetting.get();
}

export function setAutoPublishKeyPackages(value: boolean): void {
	autoPublishKeyPackagesSetting.set(value);
	// Turning it on takes effect now, not at the next sweep; real failures
	// surface on the callout, so swallow the rejection here.
	if (value) void maintainReachability({ publish: true }).catch(() => undefined);
}

/**
 * Verified reachability summary for the chat-home callout, written by
 * {@link maintainReachability}. `uncoveredCoordinatorKeys` lists coordinators
 * that VERIFIED no key package exists for the active identity — an unreachable
 * coordinator never appears (absent from a response is not the same as
 * unpublished), and one that reports a successful publish is dropped.
 */
export const reachabilityStore = $state<{
	checked: boolean;
	/** Whose summary this is — a stale summary from another account must never render. */
	ownerPubkey: string;
	uncoveredCoordinatorKeys: string[];
}>({
	checked: false,
	ownerPubkey: '',
	uncoveredCoordinatorKeys: []
});

export interface CoordinatorReachabilitySummary {
	/** The coordinator serves at least one key package for the identity: invitable here. */
	reachable: boolean;
	/** The last-resort it serves for the identity, when it holds one. */
	lastResort?: { ref: string; held: boolean };
}

/**
 * Pure classification of one coordinator's key-package listing for the active
 * identity: is the identity invitable there, and do we hold the last-resort
 * the coordinator serves? `entries` undefined = the coordinator call failed —
 * unverifiable, never "unreachable". Any served key package counts as
 * reachable (a one-time package invites just as well); last-resort detail
 * drives the auto-publish decision.
 */
export function summarizeCoordinatorReachability(input: {
	entries: readonly { pk: string; kp_ref: string; last_resort: boolean; at: number }[] | undefined;
	ownerPubkey: string;
	heldRefs: ReadonlySet<string>;
}): CoordinatorReachabilitySummary | undefined {
	if (!input.entries) return undefined;
	const own = input.entries.filter((entry) => normalizePubKey(entry.pk) === input.ownerPubkey);
	const servedLastResort = own.filter((entry) => entry.last_resort).sort((a, b) => b.at - a.at)[0];
	return {
		reachable: own.length > 0,
		lastResort: servedLastResort
			? { ref: servedLastResort.kp_ref, held: input.heldRefs.has(servedLastResort.kp_ref) }
			: undefined
	};
}

const FOREIGN_SEEN_KEY = 'cordn.foreignLastResortSeen';
const FOREIGN_ADOPTED_KEY = 'cordn.foreignLastResortAdopted';
/** A stray last-resort nobody links to within a day may be replaced by an install that is invitable nowhere. */
const FOREIGN_ADOPTION_GRACE_MS = 24 * 60 * 60 * 1000;
let foreignSeenByOwner: Record<string, Record<string, { ref: string; at: number }>> | null = null;
let foreignAdoptedByOwner: Record<string, boolean> | null = null;

function loadForeignSeen(): Record<string, Record<string, { ref: string; at: number }>> {
	if (!foreignSeenByOwner) {
		foreignSeenByOwner = {};
		if (browser) {
			try {
				foreignSeenByOwner = JSON.parse(
					localStorage.getItem(FOREIGN_SEEN_KEY) ?? '{}'
				) as typeof foreignSeenByOwner;
			} catch {
				/* corrupted → start empty */
			}
		}
	}
	return foreignSeenByOwner!;
}

function saveForeignSeen() {
	if (!browser || !foreignSeenByOwner) return;
	try {
		localStorage.setItem(FOREIGN_SEEN_KEY, JSON.stringify(foreignSeenByOwner));
	} catch {
		/* storage blocked: memory keeps the pass's view */
	}
}

function loadForeignAdopted(): Record<string, boolean> {
	if (!foreignAdoptedByOwner) {
		foreignAdoptedByOwner = {};
		if (browser) {
			try {
				foreignAdoptedByOwner = JSON.parse(
					localStorage.getItem(FOREIGN_ADOPTED_KEY) ?? '{}'
				) as typeof foreignAdoptedByOwner;
			} catch {
				/* corrupted → start empty */
			}
		}
	}
	return foreignAdoptedByOwner!;
}

function markForeignAdopted(ownerPubkey: string) {
	loadForeignAdopted()[ownerPubkey] = true;
	if (browser) {
		try {
			localStorage.setItem(FOREIGN_ADOPTED_KEY, JSON.stringify(foreignAdoptedByOwner));
		} catch {
			/* storage blocked: the once-per-session memory flag still bounds it */
		}
	}
}

let maintainReachabilityChain: Promise<void> = Promise.resolve();
let lastMaintainAt = 0;
let lastMaintainFingerprint = '';

/** Account + coordinator set — a change here means new coverage obligations. */
function reachabilityFingerprint(ownerPubkey: string): string {
	return `${ownerPubkey}|${dedupeStrings(listKnownCoordinatorKeys().map(normalizePubKey))
		.sort()
		.join(',')}`;
}

/**
 * Keep the account reachable on every known coordinator: verify what each one
 * serves for us, then (unless opted out) publish the canonical fit last-resort
 * where it is missing, converge onto it over other held last-resorts, withdraw
 * older held duplicates, and mint one fresh proven package per pass to replace
 * an unfit held last-resort — the staircase KeyPackageReconciler model, last-resort only (it
 * is the one package the meta document replicates, so every device can process
 * a Welcome against it). A foreign last-resort is only taken over by a fresh
 * install that is invitable nowhere after a 24-hour grace; otherwise never
 * minted over a fleet-owned identity. Writes the callout's
 * {@link reachabilityStore} summary from what was verified: a failed publish or
 * an opted-out run leaves the coordinator listed as uncovered.
 */
export async function maintainReachability(
	options: { publish?: boolean; asked?: boolean } = {}
): Promise<void> {
	// Serialize passes (startup, heartbeat sweep, callout button): each caller
	// gets a full pass, in order, without interleaved store writes.
	const run = maintainReachabilityChain.then(() => runMaintainReachability(options));
	maintainReachabilityChain = run.catch(() => undefined);
	return run;
}

async function withdrawOlderServedLastResorts(
	coordinatorKey: string,
	entries: readonly { pk: string; kp_ref: string; last_resort: boolean }[] | undefined,
	canonicalRef: string | undefined,
	heldRefs: ReadonlySet<string>,
	ownerPubkey: string
): Promise<void> {
	if (!entries || !canonicalRef) return;
	// Only packages whose private half we hold are ours to withdraw; never
	// another holder's packages. Some coordinators list old beside new.
	const older = entries
		.filter(
			(entry) =>
				normalizePubKey(entry.pk) === ownerPubkey &&
				entry.last_resort &&
				entry.kp_ref !== canonicalRef &&
				heldRefs.has(entry.kp_ref)
		)
		.map((entry) => entry.kp_ref);
	if (older.length === 0) return;
	try {
		const account = requireActiveAccount('Logged out');
		await withCoordinatorClient(account, coordinatorKey, (client) =>
			client.RemoveKeyPackages({ kp_refs: older })
		);
		await setKeyPackages(
			chatKeyPackagesStore.keyPackages.map((entry) =>
				older.includes(entry.keyPackageRef) &&
				entry.publishedCoordinatorKeys.includes(coordinatorKey)
					? {
							...entry,
							publishedCoordinatorKeys: entry.publishedCoordinatorKeys.filter(
								(key) => key !== coordinatorKey
							)
						}
					: entry
			)
		);
	} catch (error) {
		console.debug(
			`[key-packages] maintain: could not withdraw older last-resorts on ${getCoordinatorLabel(coordinatorKey)}`,
			errorMessage(error)
		);
	}
}

async function runMaintainReachability(options: {
	publish?: boolean;
	asked?: boolean;
}): Promise<void> {
	if (!manager.getActive()) return;
	const ownerPubkey = normalizePubKey(getActivePubkey());
	const publish = options.publish ?? getAutoPublishKeyPackages();
	const localKeyPackages = listChatKeyPackages(ownerPubkey);
	const heldRefs = new Set(localKeyPackages.map((entry) => entry.keyPackageRef));
	const holdsLastResort = localKeyPackages.some((entry) => entry.isLastResort);
	// Auto-coverage targets only: coordinators retired by an adopted retraction
	// (fleet-wide purge) stay out of the automatic pass — explicit per-
	// coordinator actions still reach them through ensureLastResortPublished.
	const allCoordinatorKeys = dedupeStrings(listKnownCoordinatorKeys().map(normalizePubKey));
	const retiredCoordinatorKeys = new Set(
		allCoordinatorKeys.filter((key) => isAutoCoverageRetired(ownerPubkey, key))
	);
	// Sweep dedupe stamp: the heartbeat sweep skips while this holds — a
	// changed account or coordinator set (a group's coordinator, an added one)
	// re-checks immediately, so a newly joined coordinator publishes without
	// waiting for the TTL or a reload.
	lastMaintainFingerprint = reachabilityFingerprint(ownerPubkey);
	lastMaintainAt = Date.now();

	// Parallel observation: one offline coordinator must not stall the rest
	// (same as reconcilePublishedKeyPackagesForActiveAccount).
	const observations = await Promise.all(
		allCoordinatorKeys.map(async (coordinatorKey) => {
			try {
				const entries = await queryClient.fetchQuery({
					queryKey: chatQueryKeys.availableKeyPackages(ownerPubkey, coordinatorKey, [ownerPubkey]),
					queryFn: () =>
						fetchCoordinatorAvailableKeyPackages(coordinatorKey, { search: [ownerPubkey] }),
					staleTime: 30 * 1000
				});
				return {
					coordinatorKey,
					entries,
					summary: summarizeCoordinatorReachability({ entries, ownerPubkey, heldRefs })
				};
			} catch (error) {
				const log = isCoordinatorReadBackoffError(error) ? console.debug : console.warn;
				log(
					`[key-packages] maintain: ${getCoordinatorLabel(coordinatorKey)} unreachable, skipping`,
					error instanceof Error ? error.message : error
				);
				return { coordinatorKey, entries: undefined, summary: undefined };
			}
		})
	);
	// Retired coordinators are never published to or healed, but a package of
	// ours a coordinator still serves after Stop publishing is asked for again.
	await Promise.all(
		observations
			.filter(({ coordinatorKey }) => retiredCoordinatorKeys.has(coordinatorKey))
			.map(async ({ coordinatorKey, entries }) => {
				if (!entries) return;
				const served = entries
					.filter(
						(entry) =>
							normalizePubKey(entry.pk) === ownerPubkey &&
							entry.last_resort &&
							heldRefs.has(entry.kp_ref)
					)
					.map((entry) => entry.kp_ref);
				if (served.length === 0) return;
				try {
					await withCoordinatorClient(manager.getActive()!, coordinatorKey, (client) =>
						client.RemoveKeyPackages({ kp_refs: served })
					);
				} catch (error) {
					console.warn(
						`[key-packages] maintain: retired ${getCoordinatorLabel(coordinatorKey)} still serves our last-resort`,
						error instanceof Error ? error.message : error
					);
				}
			})
	);
	const activeObservations = observations.filter(
		({ coordinatorKey }) => !retiredCoordinatorKeys.has(coordinatorKey)
	);

	// Mint gate: a served last-resort we do not hold means the fleet owns a
	// canonical this device has not adopted — minting here would evict it and
	// strand invites citing it. The migration banner's link/restore flow
	// resolves those; this pass only publishes material we already hold.
	const now = Date.now();
	const seen = loadForeignSeen()[ownerPubkey] ?? {};
	for (const { coordinatorKey, summary } of activeObservations) {
		if (!summary) continue;
		if (summary.lastResort && !summary.lastResort.held) {
			const current = seen[coordinatorKey];
			if (!current || current.ref !== summary.lastResort.ref) {
				seen[coordinatorKey] = { ref: summary.lastResort.ref, at: now };
			}
		} else {
			delete seen[coordinatorKey];
		}
	}
	loadForeignSeen()[ownerPubkey] = seen;
	saveForeignSeen();

	const foreignObserved = activeObservations.some(
		(observation) => observation.summary?.lastResort && !observation.summary.lastResort.held
	);
	const groups = await (await getChatStorage()).listGroups(ownerPubkey);
	const adoptingFleet =
		publish &&
		!loadForeignAdopted()[ownerPubkey] &&
		!isMultiDeviceActive(ownerPubkey) &&
		groups.length === 0 &&
		!localKeyPackages.some(
			(entry) => entry.isLastResort && entry.publishedCoordinatorKeys.length > 0
		) &&
		activeObservations.some(({ coordinatorKey, summary }) => {
			if (!summary?.lastResort || summary.lastResort.held) return false;
			const first = seen[coordinatorKey];
			return first?.ref === summary.lastResort.ref && now - first.at >= FOREIGN_ADOPTION_GRACE_MS;
		});
	// Replace an unfit held last-resort (unproved, or outside its fit window) once
	// per pass BEFORE the per-coordinator fan-out so parallel legs never mint one
	// each. Only coordinators that serve none or one of our held last-resorts
	// qualify — a foreign last-resort is never rotated through this branch.
	if (publish) {
		const canonical = pickLastResortRecord(ownerPubkey);
		const needsUnfitMint =
			canonical !== undefined &&
			!isLastResortFitToServe(canonical) &&
			activeObservations.some(
				({ summary }) => summary !== undefined && (!summary.lastResort || summary.lastResort.held)
			);
		if (needsUnfitMint) {
			try {
				await mintFreshLastResort(options.asked ?? false);
			} catch (error) {
				console.warn(
					'[key-packages] maintain: could not replace unfit last-resort with a proven one',
					errorMessage(error)
				);
			}
		}
	}

	let adoptedOne = false;
	const stillUncovered = await Promise.all(
		activeObservations.map(async ({ coordinatorKey, entries, summary }) => {
			if (!summary) return undefined; // unverifiable: neither a trigger nor a target
			const uncovered = !summary.reachable;
			// Observe-only (opted out): report, never write — the paths below
			// publish (and repair markers), which must never happen behind the
			// user's back.
			if (!publish) return uncovered ? coordinatorKey : undefined;
			// Foreign last-resort: never taken over automatically — except a
			// fresh install invitable nowhere after the stray stood a full day
			// (the dead previous install's package).
			if (summary.lastResort && !summary.lastResort.held) {
				const first = seen[coordinatorKey];
				if (
					adoptingFleet &&
					first?.ref === summary.lastResort.ref &&
					now - first.at >= FOREIGN_ADOPTION_GRACE_MS
				) {
					try {
						await takeOverLastResort(coordinatorKey, { asked: false });
						adoptedOne = true;
						return undefined;
					} catch (error) {
						console.warn(
							`[key-packages] maintain: could not replace stray last-resort on ${getCoordinatorLabel(coordinatorKey)}`,
							error instanceof Error ? error.message : error
						);
					}
				}
				return undefined;
			}
			if (!summary.lastResort && !holdsLastResort && foreignObserved && !adoptingFleet) {
				return uncovered ? coordinatorKey : undefined;
			}
			try {
				// Converge on the canonical fit pick wherever the coordinator serves
				// none or another held last-resort of ours; only mint when nothing
				// is held at all. Foreign ones were handled above.
				const canonical = pickLastResortRecord(ownerPubkey);
				if (
					canonical &&
					(!summary.lastResort || summary.lastResort.ref !== canonical.keyPackageRef)
				) {
					await publishChatKeyPackage(canonical.keyPackageRef, coordinatorKey);
				} else {
					await ensureLastResortPublished(coordinatorKey, { asked: options.asked ?? false });
				}
				await withdrawOlderServedLastResorts(
					coordinatorKey,
					entries,
					canonical?.keyPackageRef,
					heldRefs,
					ownerPubkey
				);
				if (adoptingFleet) adoptedOne = true;
				return undefined;
			} catch (error) {
				console.warn(
					`[key-packages] maintain: could not publish on ${getCoordinatorLabel(coordinatorKey)}`,
					error instanceof Error ? error.message : error
				);
				return uncovered ? coordinatorKey : undefined;
			}
		})
	);
	if (adoptedOne && adoptingFleet) markForeignAdopted(ownerPubkey);
	reachabilityStore.ownerPubkey = ownerPubkey;
	reachabilityStore.uncoveredCoordinatorKeys = stillUncovered.filter(
		(key): key is string => key !== undefined
	);
	reachabilityStore.checked = true;
}

const REACHABILITY_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * Heartbeat-ridden staleness sweep for reachability — rides the watch
 * heartbeat with a TTL, no extra timer (same pattern as
 * sweepStaleCoordinatorRelays): re-verifies coverage at most daily and
 * republishes whatever a coordinator lost (consumed, evicted, data loss)
 * during a long-lived session — and immediately when the account or the
 * coordinator set changes, so a newly joined coordinator publishes without
 * waiting for the TTL or a reload. No-throw; a logged-out account is a no-op.
 */
export async function sweepReachability(): Promise<void> {
	try {
		if (!manager.getActive()) return;
		const ownerPubkey = normalizePubKey(getActivePubkey());
		if (
			reachabilityFingerprint(ownerPubkey) === lastMaintainFingerprint &&
			Date.now() - lastMaintainAt < REACHABILITY_SWEEP_INTERVAL_MS
		)
			return;
		await maintainReachability();
	} catch (error) {
		console.debug(
			'[key-packages] reachability sweep failed',
			error instanceof Error ? error.message : error
		);
	}
}
