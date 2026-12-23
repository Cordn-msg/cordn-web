/**
 * Keys and event sealing for the account-wide Staircase tip-shaped documents
 * (kind 30078). Mirrors `TipDocKeys` in Staircase: HKDF-SHA256 from the
 * multi-device DEK under the document's own stable salt, with labels
 * `author/<n>`, `seal/<n>` and `d`; NIP-44 v2 self-seal under the seal key.
 */
import { expand, extract } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { nip44 } from 'applesauce-core/helpers/encryption';
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import type { NostrEvent } from 'nostr-tools';
import { bytesToHex, hexToBytes } from 'nostr-tools/utils';

export interface TipDocKeys {
	/** The derived event author key — signs every document event. */
	readonly privateKey: Uint8Array;
	readonly pubkey: string;
	readonly dTag: string;
	readonly seal: (plaintext: string) => string;
	readonly open: (payload: string) => string;
	signEvent(at: number, kind: number, payload: string): NostrEvent;
}

export const TIP_DOC_KIND = 30078;

const textEncoder = new TextEncoder();

function validSecretKey(bytes: Uint8Array): boolean {
	if (bytes.length !== 32) return false;
	try {
		getPublicKey(bytes);
		return true;
	} catch {
		return false;
	}
}

/**
 * Derive a document's keys from the identity's DEK private key (hex) and the
 * document's stable salt. Returns null for a malformed DEK (or, with
 * negligible probability, no valid secp256k1 scalar in the counter range).
 */
export function deriveTipDocKeys(dekPrivateKeyHex: string, salt: string): TipDocKeys | null {
	if (!/^[0-9a-fA-F]{64}$/.test(dekPrivateKeyHex)) return null;
	const dek = hexToBytes(dekPrivateKeyHex.toLowerCase());
	const prk = extract(sha256, dek, textEncoder.encode(salt));
	const okm = (label: string) => expand(sha256, prk, textEncoder.encode(label), 32);
	const secretKey = (label: string): Uint8Array | null => {
		for (let n = 0; n < 8; n++) {
			const candidate = okm(`${label}/${n}`);
			if (validSecretKey(candidate)) return candidate;
		}
		return null;
	};
	const author = secretKey('author');
	const sealKey = secretKey('seal');
	if (!author || !sealKey) return null;

	const authorPubkey = getPublicKey(author);
	const sealPubkey = getPublicKey(sealKey);
	const conversationKey = nip44.v2.utils.getConversationKey(sealKey, sealPubkey);
	const dTag = bytesToHex(okm('d').slice(0, 16));

	const seal = (plaintext: string) => nip44.v2.encrypt(plaintext, conversationKey);
	const open = (payload: string) => nip44.v2.decrypt(payload, conversationKey);

	return {
		privateKey: author,
		pubkey: authorPubkey,
		dTag,
		seal,
		open,
		signEvent(at: number, kind: number, payload: string): NostrEvent {
			return finalizeEvent(
				{
					kind,
					created_at: at,
					tags: [['d', dTag]],
					content: seal(payload)
				},
				author
			);
		}
	};
}
