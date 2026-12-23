/**
 * Transport for one account-wide Staircase tip-shaped document: kind 30078 on
 * the multi-device tip relays, authored and sealed by the document's derived
 * keys. Mirrors `TipDocTransport` in Staircase, including per-relay kind
 * refusal memory and the "no relay answered" distinction from "nothing there".
 */
import { verifyEvent } from 'nostr-tools/pure';
import type { NostrEvent } from 'nostr-tools';
import type { Filter } from 'applesauce-core/helpers';
import { TIP_DOC_KIND, type TipDocKeys } from '$lib/services/tipDoc';

export interface TipDocPublishReply {
	relay: string;
	ok: boolean;
	message?: string;
}

export interface TipDocIo {
	/** One newest-document query; resolves after EOSE/grace/timeout. */
	newest(
		relays: string[],
		filter: Filter,
		opts: { queryTimeoutMs: number; eoseGraceMs: number }
	): Promise<{ answered: boolean; event?: NostrEvent }>;
	/** Live subscription; returns its unsubscribe function. */
	follow(
		relays: string[],
		filter: Filter,
		handlers: { onEvent: (event: NostrEvent) => void; onEnd: () => void }
	): () => void;
	publish(relays: string[], event: NostrEvent, timeoutMs: number): Promise<TipDocPublishReply[]>;
}

export interface TipDocFound {
	answered: boolean;
	event?: NostrEvent;
}

/** NIP-01 refusal of the kind itself (as opposed to a rate limit or connection error). */
export function relayRefusesKind(reply: string | undefined): boolean {
	if (!reply) return false;
	const text = reply.startsWith('rejected:')
		? reply.slice('rejected:'.length).trim()
		: reply.trim();
	return text.startsWith('blocked') && (text.includes('kind') || text.includes('not allowed'));
}

export interface TipDocTransportOptions {
	queryTimeoutMs?: number;
	eoseGraceMs?: number;
	publishTimeoutMs?: number;
}

export class TipDocTransport {
	readonly kind: number;
	private readonly refused = new Set<string>();
	private readonly queryTimeoutMs: number;
	private readonly eoseGraceMs: number;
	private readonly publishTimeoutMs: number;

	constructor(
		private readonly io: TipDocIo,
		opts: TipDocTransportOptions = {},
		kind = TIP_DOC_KIND
	) {
		this.kind = kind;
		this.queryTimeoutMs = opts.queryTimeoutMs ?? 8_000;
		this.eoseGraceMs = opts.eoseGraceMs ?? 2_000;
		this.publishTimeoutMs = opts.publishTimeoutMs ?? 5_000;
	}

	private targets(relays: string[]): string[] {
		const seen = new Set<string>();
		const out: string[] = [];
		for (const raw of relays) {
			const relay = raw.trim().replace(/\/+$/, '');
			if (!/^wss?:\/\//i.test(relay) || this.refused.has(relay) || seen.has(relay)) continue;
			seen.add(relay);
			out.push(relay);
		}
		return out;
	}

	private filter(keys: TipDocKeys): Filter {
		return { kinds: [this.kind], authors: [keys.pubkey], '#d': [keys.dTag] };
	}

	private isValidEvent(keys: TipDocKeys, event: NostrEvent): boolean {
		if (!event || event.kind !== this.kind || event.pubkey !== keys.pubkey) return false;
		if (!event.tags?.some((tag) => tag[0] === 'd' && tag[1] === keys.dTag)) return false;
		try {
			return verifyEvent(event);
		} catch {
			return false;
		}
	}

	/** The newest copy of the document at keys' address as it stands on relays. */
	async newest(keys: TipDocKeys, relays: string[]): Promise<TipDocFound> {
		const where = this.targets(relays);
		if (where.length === 0) return { answered: false };
		const found = await this.io.newest(where, this.filter(keys), {
			queryTimeoutMs: this.queryTimeoutMs,
			eoseGraceMs: this.eoseGraceMs
		});
		if (found.event && !this.isValidEvent(keys, found.event)) {
			return { answered: found.answered };
		}
		return found;
	}

	/** Live copies of the document; stops on the returned unsubscribe. */
	follow(
		keys: TipDocKeys,
		relays: string[],
		handlers: { onEvent: (event: NostrEvent) => void; onEnd?: () => void }
	): () => void {
		const where = this.targets(relays);
		if (where.length === 0) {
			queueMicrotask(() => handlers.onEnd?.());
			return () => {};
		}
		return this.io.follow(where, this.filter(keys), {
			onEvent: (event) => {
				if (this.isValidEvent(keys, event)) handlers.onEvent(event);
			},
			onEnd: () => handlers.onEnd?.()
		});
	}

	/** Sign the payload into the document's event at `at` and publish; true when a relay accepted it. */
	async publish(keys: TipDocKeys, relays: string[], at: number, payload: string): Promise<boolean> {
		const where = this.targets(relays);
		if (where.length === 0) return false;
		const event = keys.signEvent(at, this.kind, payload);
		const replies = await this.io.publish(where, event, this.publishTimeoutMs);
		let accepted = false;
		for (const reply of replies) {
			if (reply.ok) accepted = true;
			if (relayRefusesKind(reply.message)) {
				this.refused.add(reply.relay.trim().replace(/\/+$/, ''));
			}
		}
		return accepted;
	}

	/** Test/diagnostic access to the relay refusal memory. */
	refusedRelays(): string[] {
		return [...this.refused];
	}
}
