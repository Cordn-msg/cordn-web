/**
 * Emoji-pack list sync logic (`staircase/emoji/v1`), mirroring Staircase's
 * EmojiPackSync. Pictures stay local; only the document travels.
 */
import { deriveTipDocKeys, type TipDocKeys } from '$lib/services/tipDoc';
import type { TipDocTransport } from '$lib/services/tipDocTransport';
import { decodeEmojiPackDoc, encodeEmojiPackDoc, type PackDoc } from '$lib/services/emojiPackDoc';

export const EMOJI_PACK_KEYS_SALT = 'staircase/emoji/v1';

export interface EmojiPackRoute {
	keys: TipDocKeys;
	relays: string[];
}

export function emojiPackKeys(dekPrivateKeyHex: string): TipDocKeys | null {
	return deriveTipDocKeys(dekPrivateKeyHex, EMOJI_PACK_KEYS_SALT);
}

export interface EmojiPackSyncResult {
	answered: boolean;
	published: boolean;
	error: string | null;
	pulled: boolean;
	local: boolean;
}

export interface EmojiPackSyncDeps {
	transport: TipDocTransport;
	route: () => EmojiPackRoute | null;
	current: () => PackDoc;
	/** Merge what the relays hold into the local copy and persist; true when local changed. */
	mergeIn: (theirs: PackDoc, nowSeconds: number) => boolean;
	nowSeconds: () => number;
	/** False once the owning account/session changed, so an in-flight sync cannot cross accounts. */
	isActive?: () => boolean;
}

export class EmojiPackSync {
	private tail: Promise<void> = Promise.resolve();

	constructor(private readonly deps: EmojiPackSyncDeps) {}

	private stillActive(): boolean {
		return this.deps.isActive?.() ?? true;
	}

	private withLock<T>(op: () => Promise<T>): Promise<T> {
		const run = this.tail.then(op, op);
		this.tail = run.then(
			() => undefined,
			() => undefined
		);
		return run;
	}

	sync(): Promise<EmojiPackSyncResult> {
		return this.withLock(async () => {
			if (!this.stillActive()) {
				return { answered: false, published: false, error: null, pulled: false, local: true };
			}
			const route = this.deps.route();
			if (!route)
				return { answered: false, published: false, error: null, pulled: false, local: true };
			let found: { answered: boolean; event?: { content: string; created_at: number } };
			try {
				found = await this.deps.transport.newest(route.keys, route.relays);
			} catch (error) {
				return {
					answered: false,
					published: false,
					error: error instanceof Error ? error.message : String(error),
					pulled: false,
					local: false
				};
			}
			if (!this.stillActive()) {
				return { answered: false, published: false, error: null, pulled: false, local: true };
			}
			if (!found.answered) {
				return {
					answered: false,
					published: false,
					error: 'no relay answered',
					pulled: false,
					local: false
				};
			}
			let raw: string | null = null;
			if (found.event) {
				try {
					raw = route.keys.open(found.event.content);
				} catch (error) {
					return {
						answered: true,
						published: false,
						error: `couldn't open the stored emoji packs: ${error instanceof Error ? error.message : String(error)}`,
						pulled: false,
						local: false
					};
				}
			}
			const theirs = decodeEmojiPackDoc(raw ?? '');
			const pulled = this.deps.mergeIn(theirs, this.deps.nowSeconds());
			const current = this.deps.current();
			const wanted = encodeEmojiPackDoc(current);
			if (raw !== null && wanted === encodeEmojiPackDoc(theirs)) {
				return { answered: true, published: false, error: null, pulled, local: false };
			}
			// A new device with no packs and nothing on the relays has nothing to say yet.
			if (!found.event && current.packs.length === 0) {
				return { answered: true, published: false, error: null, pulled, local: false };
			}
			try {
				const at = Math.max(this.deps.nowSeconds(), (found.event?.created_at ?? 0) + 1);
				const accepted = await this.deps.transport.publish(route.keys, route.relays, at, wanted);
				return {
					answered: true,
					published: accepted,
					error: accepted ? null : 'no relay accepted the update',
					pulled,
					local: false
				};
			} catch (error) {
				return {
					answered: true,
					published: false,
					error: error instanceof Error ? error.message : String(error),
					pulled,
					local: false
				};
			}
		});
	}
}
