/**
 * Client data backup / restore.
 *
 * The backup is a dumb object serializer: it snapshots the in-memory group
 * objects (which carry MLS ClientState secrets), the active account's private
 * keys, and the coordinator list (needed for relay resolution). It does not
 * model sync, decryptability, or MLS — those concerns live inside the group
 * object, so whatever fields exist on the group ride along.
 *
 * Key packages, welcome/join notifications, presence, and sent-join-requests
 * are intentionally excluded: all regenerable (key packages via coordinator
 * reconcile, the rest re-fetched on re-stream). The shared last-resort key
 * package is the exception: it rides the `staircase` extension so Staircase can
 * restore the key invitations were sealed to.
 *
 * Security: the document carries nsec private keys and group secrets, so the
 * passphrase-encrypted envelope (PBKDF2 + AES-GCM) is the default. The crypto
 * runs off-thread in chatBackupWorker.ts: @noble/hashes + @noble/ciphers are
 * pure-JS, so on a phone the 600k-iteration PBKDF2 would otherwise freeze the
 * UI for seconds. @noble is used instead of WebCrypto specifically because it
 * works on http:// self-host (crypto.subtle needs a secure context).
 * Unencrypted export/import is exposed as an explicit opt-in for dev/inspection.
 */
import { browser } from '$app/environment';
import { getChatStorage } from '$lib/storage/chatStorage';
import type { SerializedAccount } from 'applesauce-accounts';
import {
	PBKDF2_HASH,
	PBKDF2_ITERATIONS,
	type BackupLockInfo,
	type BackupWorkerRequest,
	type BackupWorkerResponse,
	type DecryptRequest,
	type DecryptResponse,
	type DecryptWithKeyRequest,
	type EncryptRequest,
	type EncryptResponse,
	type EncryptWithKeyRequest,
	type EncryptWithKeyResponse,
	type ErrorResponse,
	keyHexFromUnwrapped,
	parseBackupLockText,
	signerLockRefusal,
	validateSignerEnvelope
} from '$lib/services/chatBackupCrypto';

import { manager } from '$lib/services/accountManager.svelte';
import {
	ensureGroupsLoaded,
	listChatGroups,
	reloadChatGroupsForOwner,
	importChatGroups,
	type StoredChatGroup
} from '$lib/services/chatGroups.svelte';
import {
	chatCoordinatorsStore,
	importChatCoordinators,
	type StoredCoordinator
} from '$lib/services/chatCoordinators.svelte';
import { requireActiveAccount } from '$lib/services/chatRuntime';
import { normalizePubKey } from '$lib/utils';
import { getMultiDeviceConfig, buildConnectionString } from '$lib/services/multiDevice.svelte';
import { getLastResortKeyPackageEntry } from '$lib/services/chatKeyPackages.svelte';
import type { LastResortKeyPackageEntry } from '$lib/services/multiDevice';
import { bytesToHex } from 'nostr-tools/utils';

const BACKUP_MAGIC = 'cordn-web-backup';
const BACKUP_SCHEMA_VERSION = 1;

const APP_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev';

/**
 * StoredChatGroup with `joinEpoch` as string — the only bigint field, and
 * JSON.stringify throws on bigint. Round-trips via groupToBackup/groupFromBackup.
 */
type BackupGroup = Omit<StoredChatGroup, 'joinEpoch'> & { joinEpoch: string };

export interface BackupManifest {
	magic: typeof BACKUP_MAGIC;
	schemaVersion: typeof BACKUP_SCHEMA_VERSION;
	createdAt: number;
	appVersion: string;
	ownerPubkey: string;
	includeMessages: boolean;
	encrypted: false;
}

/** Top-level Staircase-only extension: lets Staircase restore our link + shared key. */
export interface StaircaseBackupExtension {
	formatVersion: 1;
	multiDevice: { connection: string; blossomServers: string[] } | null;
	lastResortKeyPackage?: LastResortKeyPackageEntry;
}

export interface BackupDocument {
	manifest: BackupManifest;
	accounts: SerializedAccount[];
	activeAccountId: string | null;
	coordinators: StoredCoordinator[];
	groups: BackupGroup[];
	staircase?: StaircaseBackupExtension;
}

export interface PassphraseEnvelope {
	magic: typeof BACKUP_MAGIC;
	encrypted: true;
	kdf: {
		algorithm: 'PBKDF2';
		hash: typeof PBKDF2_HASH;
		iterations: number;
		salt: string;
	};
	cipher: {
		algorithm: 'AES-GCM';
		iv: string;
	};
	ciphertext: string;
}

export interface SignerEnvelope {
	magic: typeof BACKUP_MAGIC;
	encrypted: true;
	kdf: {
		algorithm: 'nip44';
		pubkey: string;
		wrappedKey: string;
	};
	cipher: {
		algorithm: 'AES-GCM';
		iv: string;
	};
	ciphertext: string;
}

export type EncryptedEnvelope = PassphraseEnvelope | SignerEnvelope;

export interface ExportOptions {
	includeMessages?: boolean;
	passphrase?: string | null;
	/** Lock the file to the active account's NIP-44 signer instead of a passphrase. */
	signerLock?: boolean;
}

export interface ImportOptions {
	passphrase?: string | null;
	/** Acknowledge a cross-account restore (active pubkey not in the backup). */
	confirmCrossAccount?: boolean;
}

export interface ImportResult {
	accounts: number;
	coordinators: number;
	groups: number;
	encrypted: boolean;
}

class BackupError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'BackupError';
	}
}

/**
 * Thrown by importClientData when the active account's pubkey is not among the
 * backup's accounts, before any state is mutated. Re-call import with
 * `confirmCrossAccount: true` to proceed.
 */
export class CrossAccountRestoreError extends BackupError {
	activePubkey: string;
	backupPubkeys: string[];
	constructor(activePubkey: string, backupPubkeys: string[]) {
		super('The active account is not in this backup');
		this.name = 'CrossAccountRestoreError';
		this.activePubkey = activePubkey;
		this.backupPubkeys = backupPubkeys;
	}
}

function groupToBackup(group: StoredChatGroup): BackupGroup {
	const { joinEpoch, ...rest } = group;
	return { ...rest, joinEpoch: joinEpoch.toString() };
}

function groupFromBackup(group: BackupGroup): StoredChatGroup {
	return { ...group, joinEpoch: BigInt(group.joinEpoch) };
}

/**
 * Run one crypto op in the backup worker and resolve its reply. Creates a
 * throwaway worker per call — backup/restore is rare, so no pool, and terminate
 * on the first reply or startup error to avoid leaks. Encrypt can't fail at
 * the crypto layer (only noble calls on valid inputs), so its failures surface
 * as a promise rejection via onerror; decrypt can fail (wrong passphrase /
 * corruption), so its return includes the error variant.
 *
 * `new Worker(new URL(..., import.meta.url), { type: 'module' })` is the
 * standard Vite module-worker pattern: Vite bundles chatBackupWorker.ts as a
 * separate chunk, so @noble never lands in the main bundle.
 */
function runBackupWorker(req: EncryptRequest): Promise<EncryptResponse>;
function runBackupWorker(
	req: EncryptWithKeyRequest
): Promise<EncryptWithKeyResponse | ErrorResponse>;
function runBackupWorker(req: DecryptRequest): Promise<DecryptResponse | ErrorResponse>;
function runBackupWorker(req: DecryptWithKeyRequest): Promise<DecryptResponse | ErrorResponse>;
function runBackupWorker(req: BackupWorkerRequest): Promise<BackupWorkerResponse> {
	return new Promise((resolve, reject) => {
		const worker = new Worker(new URL('./chatBackupWorker.ts', import.meta.url), {
			type: 'module'
		});
		const finish = (result: BackupWorkerResponse) => {
			worker.terminate();
			resolve(result);
		};
		worker.onmessage = (event: MessageEvent<BackupWorkerResponse>) => finish(event.data);
		worker.onerror = (event) => {
			worker.terminate();
			reject(new BackupError(event.message || 'Backup worker failed to start'));
		};
		worker.postMessage(req);
	});
}

async function encryptDocument(doc: BackupDocument, passphrase: string): Promise<string> {
	const res = await runBackupWorker({
		op: 'encrypt',
		passphrase,
		plaintext: JSON.stringify(doc)
	});
	const envelope: EncryptedEnvelope = {
		magic: BACKUP_MAGIC,
		encrypted: true,
		kdf: {
			algorithm: 'PBKDF2',
			hash: PBKDF2_HASH,
			iterations: PBKDF2_ITERATIONS,
			salt: res.salt
		},
		cipher: { algorithm: 'AES-GCM', iv: res.iv },
		ciphertext: res.ciphertext
	};
	return JSON.stringify(envelope, null, 2);
}

/** Lock with a random AES-256 file key wrapped to the account pubkey through NIP-44. */
async function encryptDocumentWithSigner(
	doc: BackupDocument,
	account: NonNullable<ReturnType<typeof manager.getActive>>
): Promise<string> {
	const pubkey = normalizePubKey(account.pubkey);
	if (!account.nip44) {
		throw new BackupError('This signer cannot encrypt a backup (no NIP-44 support)');
	}
	const fileKeyHex = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
	let wrappedKey: string;
	try {
		wrappedKey = await account.nip44.encrypt(pubkey, fileKeyHex);
	} catch (error) {
		throw new BackupError(
			`The signer could not wrap the backup's key: ${error instanceof Error ? error.message : String(error)}`
		);
	}
	const res = await runBackupWorker({
		op: 'encrypt-with-key',
		keyHex: fileKeyHex,
		plaintext: JSON.stringify(doc)
	});
	if (!res.ok) throw new BackupError(res.message || 'Backup encryption failed');
	const envelope: SignerEnvelope = {
		magic: BACKUP_MAGIC,
		encrypted: true,
		kdf: { algorithm: 'nip44', pubkey, wrappedKey },
		cipher: { algorithm: 'AES-GCM', iv: res.iv },
		ciphertext: res.ciphertext
	};
	return JSON.stringify(envelope, null, 2);
}

async function decryptEnvelope(
	envelope: PassphraseEnvelope,
	passphrase: string
): Promise<BackupDocument> {
	if (envelope.kdf?.algorithm !== 'PBKDF2' || envelope.cipher?.algorithm !== 'AES-GCM') {
		throw new BackupError('Unsupported encryption parameters in backup');
	}
	let plaintext: string;
	try {
		const res = await runBackupWorker({
			op: 'decrypt',
			passphrase,
			salt: envelope.kdf.salt,
			iv: envelope.cipher.iv,
			ciphertext: envelope.ciphertext
		});
		if (!res.ok) {
			// gcm.decrypt tag mismatch in the worker; keep the cause opaque.
			throw new BackupError('Wrong passphrase or corrupted backup');
		}
		plaintext = res.plaintext;
	} catch (error) {
		throw error instanceof BackupError
			? error
			: new BackupError('Wrong passphrase or corrupted backup');
	}
	try {
		return JSON.parse(plaintext) as BackupDocument;
	} catch {
		throw new BackupError('Decrypted backup is not valid JSON');
	}
}

async function decryptSignerEnvelope(envelope: SignerEnvelope): Promise<BackupDocument> {
	const validated = validateSignerEnvelope(envelope);
	if (!validated.ok) throw new BackupError(validated.message);
	const { pubkey: fileFor, wrappedKey, iv, ciphertext } = validated;
	const active = manager.getActive();
	const refusal = signerLockRefusal(fileFor, active?.pubkey);
	if (refusal) throw new BackupError(refusal);
	if (!active?.nip44) {
		throw new BackupError('This signer cannot open backups (no NIP-44 support)');
	}
	let unwrapped: string;
	try {
		unwrapped = await active.nip44.decrypt(normalizePubKey(fileFor), wrappedKey);
	} catch (error) {
		throw new BackupError(
			`The signer could not unwrap the backup's key: ${error instanceof Error ? error.message : String(error)}`
		);
	}
	const keyHex = keyHexFromUnwrapped(unwrapped);
	if (!keyHex) {
		throw new BackupError("The backup's key did not unwrap to 32 bytes");
	}
	let plaintext: string;
	try {
		const res = await runBackupWorker({
			op: 'decrypt-with-key',
			keyHex,
			iv,
			ciphertext
		});
		if (!res.ok) {
			throw new BackupError('The backup did not open with that key — the file may be corrupted');
		}
		plaintext = res.plaintext;
	} catch (error) {
		throw error instanceof BackupError
			? error
			: new BackupError('The backup did not open with that key — the file may be corrupted');
	}
	try {
		return JSON.parse(plaintext) as BackupDocument;
	} catch {
		throw new BackupError('Decrypted backup is not valid JSON');
	}
}

function buildStaircaseExtension(ownerPubkey: string): StaircaseBackupExtension {
	const config = getMultiDeviceConfig(ownerPubkey);
	const lastResort = getLastResortKeyPackageEntry(ownerPubkey);
	return {
		formatVersion: 1,
		multiDevice: config
			? {
					connection: buildConnectionString(config),
					blossomServers: [...config.blossomServers]
				}
			: null,
		...(lastResort ? { lastResortKeyPackage: lastResort } : {})
	};
}

/** Read a file's lock header without unlocking it (how restore knows whether to ask for a passphrase). */
export async function readBackupLock(file: File): Promise<BackupLockInfo> {
	try {
		return parseBackupLockText(await file.text());
	} catch {
		return { kind: 'none' };
	}
}

/**
 * Serialize the backup document. Returns the JSON text (not a Blob) so the native save path can
 * hand the string straight to the platform save-picker without the Blob→base64 re-encoding that
 * OOM'd large backups on Android; web callers wrap it in a Blob for the `<a download>` path.
 */
export async function exportClientData(options: ExportOptions = {}): Promise<string> {
	if (!browser) throw new BackupError('Backup can only run in the browser');
	const { includeMessages = true, passphrase = null, signerLock = false } = options;
	const account = requireActiveAccount('Log in to export a backup');
	const ownerPubkey = normalizePubKey(account.pubkey);

	await ensureGroupsLoaded();
	const storage = await getChatStorage();
	const groups = await Promise.all(
		listChatGroups().map(async (group) => {
			// Snapshots and sync issues are always regenerable (snapshots rebuild
			// from ClientState in loadAndNormalizeChatGroup; sync issues re-surface
			// on re-stream), so they're never worth the bytes regardless of the
			// messages flag.
			const data = includeMessages ? await storage.getGroup(group.id) : undefined;
			const stripped: StoredChatGroup = {
				...group,
				// Full history from storage: the reactive store only holds a loaded
				// window (docs/long-history.md).
				messages: data?.messages ?? [],
				syncIssues: [],
				snapshots: []
			};
			return groupToBackup(includeMessages ? stripped : { ...stripped, messages: [] });
		})
	);

	if (normalizePubKey(manager.getActive()?.pubkey ?? '') !== ownerPubkey) {
		throw new BackupError('Active account changed during export — try again');
	}

	const doc: BackupDocument = {
		manifest: {
			magic: BACKUP_MAGIC,
			schemaVersion: BACKUP_SCHEMA_VERSION,
			createdAt: Date.now(),
			appVersion: APP_VERSION,
			ownerPubkey,
			includeMessages,
			encrypted: false
		},
		accounts: manager.toJSON(),
		activeAccountId: manager.getActive()?.id ?? null,
		coordinators: chatCoordinatorsStore.coordinators.map((c) => ({ ...c })),
		groups,
		staircase: buildStaircaseExtension(ownerPubkey)
	};

	const serialized = signerLock
		? await encryptDocumentWithSigner(doc, account)
		: passphrase && passphrase.length > 0
			? await encryptDocument(doc, passphrase)
			: JSON.stringify(doc, null, 2);

	return serialized;
}

export async function importClientData(
	file: File,
	options: ImportOptions = {}
): Promise<ImportResult> {
	if (!browser) throw new BackupError('Backup can only run in the browser');
	const { passphrase = null } = options;

	let parsed: unknown;
	try {
		parsed = JSON.parse(await file.text());
	} catch {
		throw new BackupError('File is not valid JSON');
	}

	const envelope = parsed as Partial<EncryptedEnvelope> | undefined;
	const isEncrypted = envelope?.magic === BACKUP_MAGIC && envelope.encrypted === true;

	let doc: BackupDocument;
	if (isEncrypted) {
		const algorithm = (envelope as { kdf?: { algorithm?: unknown } }).kdf?.algorithm;
		if (algorithm === 'nip44') {
			doc = await decryptSignerEnvelope(envelope as SignerEnvelope);
		} else if (algorithm === 'PBKDF2') {
			if (!passphrase || passphrase.length === 0) {
				throw new BackupError('This backup is encrypted — provide a passphrase');
			}
			doc = await decryptEnvelope(envelope as PassphraseEnvelope, passphrase);
		} else {
			throw new BackupError('Unsupported encryption parameters in backup');
		}
	} else {
		doc = parsed as BackupDocument;
	}

	if (doc.manifest?.magic !== BACKUP_MAGIC) {
		throw new BackupError('Not a Cordn backup file');
	}
	if (doc.manifest.schemaVersion > BACKUP_SCHEMA_VERSION) {
		throw new BackupError(
			`Backup schema v${doc.manifest.schemaVersion} is newer than this client supports (v${BACKUP_SCHEMA_VERSION})`
		);
	}

	// Cross-account guard: refuse to silently switch identities. Only fires when
	// the active pubkey is absent from the backup's accounts; the same-pubkey
	// case (signer mismatch) and the no-active-account case (fresh device) pass
	// through unchanged. Re-call with confirmCrossAccount to override.
	if (!options.confirmCrossAccount) {
		const active = manager.getActive();
		if (active) {
			const backupPubkeys = new Set(doc.accounts.map((a) => normalizePubKey(a.pubkey)));
			if (!backupPubkeys.has(normalizePubKey(active.pubkey))) {
				throw new CrossAccountRestoreError(active.pubkey, [...backupPubkeys]);
			}
		}
	}

	const beforeActiveId = manager.getActive()?.id;

	// Persist groups to storage first so the active-account subscriber's reload
	// (fired when we activate below) reads them into the in-memory store.
	const addedGroups = await importChatGroups(doc.groups.map(groupFromBackup));
	importChatCoordinators(doc.coordinators);

	const identityCount = mergeRestoredAccounts(doc.accounts, doc.activeAccountId);

	// If the active account didn't change (e.g. backup's active pubkey was
	// already the local one), the active$ subscriber never fired and the
	// in-memory group store is stale — sync it from storage explicitly.
	const afterAccount = manager.getActive();
	if (afterAccount && afterAccount.id === beforeActiveId) {
		await reloadChatGroupsForOwner(afterAccount.pubkey);
	}

	return {
		accounts: identityCount,
		coordinators: doc.coordinators.length,
		groups: addedGroups,
		encrypted: isEncrypted
	};
}

/**
 * Merge backup accounts into the manager by pubkey (root-cause fix for two
 * bugs at once):
 *  - Dedupe: the manager only dedupes accounts by id, so same-pubkey accounts
 *    with different ids (a known duplication bug) would otherwise accumulate.
 *    Collapse same-pubkey entries in the backup before importing.
 *  - Signer mismatch: if the device is already logged in for a pubkey (e.g.
 *    with an nsec) but the backup holds an extension account for that pubkey,
 *    the local account wins — its signer actually works in this browser.
 *    Activating by pubkey (not the backup's arbitrary id) lands on whichever
 *    account (local or imported) survived for that identity.
 */
function mergeRestoredAccounts(
	serialized: SerializedAccount[],
	activeAccountId: string | null
): number {
	// Collapse same-pubkey duplicates within the backup.
	const deduped = new Map<string, SerializedAccount>();
	for (const json of serialized) {
		if (!deduped.has(json.pubkey)) deduped.set(json.pubkey, json);
	}

	// Local accounts win on pubkey collision.
	const localPubkeys = new Set(manager.accounts.map((account) => account.pubkey));
	const toImport = [...deduped.values()].filter((json) => !localPubkeys.has(json.pubkey));
	if (toImport.length > 0) {
		// quiet=true: skip accounts whose type isn't registered in this client.
		manager.fromJSON(toImport, true);
	}

	// Activate by pubkey so the working local account (if any) is used.
	if (activeAccountId) {
		const activeJson = serialized.find((json) => json.id === activeAccountId);
		const target = activeJson ? manager.getAccountForPubkey(activeJson.pubkey) : undefined;
		if (target) manager.setActive(target.id);
	}

	return deduped.size;
}
