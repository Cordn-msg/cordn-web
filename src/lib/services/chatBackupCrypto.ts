/**
 * Crypto constants + worker message protocol shared between the main thread
 * (chatBackup.svelte.ts) and the backup worker (chatBackupWorker.ts).
 *
 * Deliberately has NO @noble imports: the main thread imports the constants and
 * protocol types from here, and that must NOT drag @noble's pure-JS crypto into
 * the main bundle. Only the worker imports @noble.
 */

// OWASP 2023 floor for PBKDF2-SHA256. @noble/hashes is sync pure-JS and runs
// entirely off-thread in the backup worker — ~0.3s on a desktop CPU but easily
// 2–10s on a phone, which is exactly why the work is in a worker. Do not raise
// without measuring mobile; lower only if you accept weaker brute-force
// resistance.
export const PBKDF2_ITERATIONS = 600_000;
export const PBKDF2_HASH = 'SHA-256';
export const SALT_BYTES = 16;
export const IV_BYTES = 12;
export const KEY_BYTES = 32;

export interface EncryptRequest {
	op: 'encrypt';
	passphrase: string;
	/** Pre-serialized backup document (JSON.stringify of BackupDocument). */
	plaintext: string;
}

export interface DecryptRequest {
	op: 'decrypt';
	passphrase: string;
	salt: string;
	iv: string;
	ciphertext: string;
}

/** Encrypt with a raw 32-byte AES-GCM key (signer-locked backups). */
export interface EncryptWithKeyRequest {
	op: 'encrypt-with-key';
	keyHex: string;
	plaintext: string;
}

/** Decrypt with a raw 32-byte AES-GCM key (signer-locked backups). */
export interface DecryptWithKeyRequest {
	op: 'decrypt-with-key';
	keyHex: string;
	iv: string;
	ciphertext: string;
}

export type BackupWorkerRequest =
	EncryptRequest | DecryptRequest | EncryptWithKeyRequest | DecryptWithKeyRequest;

export interface EncryptResponse {
	ok: true;
	salt: string;
	iv: string;
	ciphertext: string;
}

export interface EncryptWithKeyResponse {
	ok: true;
	iv: string;
	ciphertext: string;
}

export interface DecryptResponse {
	ok: true;
	plaintext: string;
}

export interface ErrorResponse {
	ok: false;
	message: string;
}

export type BackupWorkerResponse =
	EncryptResponse | EncryptWithKeyResponse | DecryptResponse | ErrorResponse;

/** What a backup file's readable header says it is locked with (Staircase's BackupLock). */
export type BackupLockInfo =
	{ kind: 'none' } | { kind: 'passphrase' } | { kind: 'nip44'; pubkey: string };

/** Read only the envelope header: needs no key material. */
export function parseBackupLockText(text: string): BackupLockInfo {
	let root: unknown;
	try {
		root = JSON.parse(text);
	} catch {
		return { kind: 'none' };
	}
	if (!root || typeof root !== 'object' || Array.isArray(root)) return { kind: 'none' };
	const obj = root as Record<string, unknown>;
	if (obj.magic !== 'cordn-web-backup' || obj.encrypted !== true) return { kind: 'none' };
	const kdf = obj.kdf;
	if (!kdf || typeof kdf !== 'object' || Array.isArray(kdf)) return { kind: 'passphrase' };
	const header = kdf as Record<string, unknown>;
	if (header.algorithm === 'nip44') {
		return { kind: 'nip44', pubkey: typeof header.pubkey === 'string' ? header.pubkey : '' };
	}
	return { kind: 'passphrase' };
}

/** Refuse a signer-locked file for a different active account, naming the key it needs. */
export function signerLockRefusal(
	filePubkey: string,
	activePubkey: string | null | undefined
): string | null {
	if (!activePubkey || filePubkey.toLowerCase() !== activePubkey.toLowerCase()) {
		return `This backup is locked to ${filePubkey} — sign in as that account to open it`;
	}
	return null;
}

export type SignerEnvelopeValidation =
	| { ok: true; pubkey: string; wrappedKey: string; iv: string; ciphertext: string }
	| { ok: false; message: string };

/** Validate a signer-locked envelope's parameters without unlocking it. */
export function validateSignerEnvelope(envelope: {
	kdf?: { algorithm?: unknown; pubkey?: unknown; wrappedKey?: unknown };
	cipher?: { algorithm?: unknown; iv?: unknown };
	ciphertext?: unknown;
}): SignerEnvelopeValidation {
	if (
		envelope.kdf?.algorithm !== 'nip44' ||
		envelope.cipher?.algorithm !== 'AES-GCM' ||
		typeof envelope.kdf.pubkey !== 'string' ||
		typeof envelope.kdf.wrappedKey !== 'string' ||
		typeof envelope.cipher.iv !== 'string' ||
		typeof envelope.ciphertext !== 'string'
	) {
		return { ok: false, message: 'Unsupported encryption parameters in backup' };
	}
	return {
		ok: true,
		pubkey: envelope.kdf.pubkey,
		wrappedKey: envelope.kdf.wrappedKey,
		iv: envelope.cipher.iv,
		ciphertext: envelope.ciphertext
	};
}

/** The NIP-44 unwrapped key must be 64 hex characters (32 bytes). */
export function keyHexFromUnwrapped(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	return /^[0-9a-fA-F]{64}$/.test(trimmed) ? trimmed : null;
}
