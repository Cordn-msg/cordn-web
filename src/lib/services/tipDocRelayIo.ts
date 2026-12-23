/**
 * Production relay-pool adapter for TipDocTransport. Kept separate so the
 * transport itself stays pure/testable.
 */
import type { Filter } from 'applesauce-core/helpers';
import type { NostrEvent } from 'nostr-tools';
import type { GroupReqMessage, PublishResponse } from 'applesauce-relay';
import { relayPool } from '$lib/services/relay-pool';
import type { TipDocIo, TipDocPublishReply } from '$lib/services/tipDocTransport';

export function createRelayPoolTipDocIo(): TipDocIo {
	return {
		newest(
			relays: string[],
			filter: Filter,
			{ queryTimeoutMs, eoseGraceMs }: { queryTimeoutMs: number; eoseGraceMs: number }
		): Promise<{ answered: boolean; event?: NostrEvent }> {
			return new Promise((resolve) => {
				let answered = 0;
				let best: NostrEvent | undefined;
				let finished = false;
				let graceTimer: ReturnType<typeof setTimeout> | undefined;
				let subscription: { unsubscribe: () => void } | undefined;

				const finish = () => {
					if (finished) return;
					finished = true;
					if (graceTimer !== undefined) clearTimeout(graceTimer);
					clearTimeout(capTimer);
					try {
						subscription?.unsubscribe();
					} catch {
						/* best-effort */
					}
					resolve({ answered: answered > 0, event: best });
				};

				const capTimer = setTimeout(finish, queryTimeoutMs);
				try {
					subscription = relayPool.req(relays, filter).subscribe({
						next: (message: GroupReqMessage) => {
							if (finished) return;
							if (message.type === 'EVENT') {
								// A relay that kept an older copy must not win over a newer one.
								if (!best || best.created_at < message.event.created_at) {
									best = message.event;
								}
							} else if (message.type === 'EOSE') {
								answered++;
								if (answered >= relays.length) {
									finish();
								} else if (graceTimer === undefined) {
									// One relay answered: give the slow ones a moment, not the whole timeout.
									graceTimer = setTimeout(finish, eoseGraceMs);
								}
							}
						},
						error: () => finish(),
						complete: () => finish()
					});
				} catch {
					finish();
				}
			});
		},

		follow(
			relays: string[],
			filter: Filter,
			handlers: { onEvent: (event: NostrEvent) => void; onEnd: () => void }
		): () => void {
			let ended = false;
			const end = () => {
				if (ended) return;
				ended = true;
				handlers.onEnd();
			};
			let subscription: { unsubscribe: () => void } | undefined;
			try {
				subscription = relayPool
					.subscription(relays, filter, { reconnect: Infinity, resubscribe: true })
					.subscribe({
						next: (event) => {
							if (!ended) handlers.onEvent(event);
						},
						error: end,
						complete: end
					});
			} catch {
				queueMicrotask(end);
			}
			return () => {
				if (ended) return;
				ended = true;
				try {
					subscription?.unsubscribe();
				} catch {
					/* best-effort */
				}
			};
		},

		async publish(
			relays: string[],
			event: NostrEvent,
			timeoutMs: number
		): Promise<TipDocPublishReply[]> {
			const responses: PublishResponse[] = await relayPool.publish(relays, event, {
				retries: 1,
				timeout: timeoutMs
			});
			return responses.map((response) => ({
				relay: response.from,
				ok: response.ok,
				message: response.message
			}));
		}
	};
}
