/**
 * Read-marks synchronization logic (`staircase/read/v1`), mirroring Staircase's
 * ReadMarkerSync. Pure enough to test with a fake transport; the browser
 * session/triggers live in chatReadSync.svelte.ts.
 */
import { deriveTipDocKeys, type TipDocKeys } from '$lib/services/tipDoc';
import type { TipDocTransport } from '$lib/services/tipDocTransport';
import {
	decodeReadMarks,
	emptyReadMarks,
	encodeReadMarks,
	outgoingReadMarks,
	readMarkDay,
	readMarksAhead,
	readMarksCover,
	READ_MARKS_VERSION,
	type ReadMarksDoc,
	type ReadMarkRow
} from '$lib/services/readMarks';
import type { NostrEvent } from 'nostr-tools';

export const READ_MARK_KEYS_SALT = 'staircase/read/v1';

export interface ReadMarkerRoute {
	keys: TipDocKeys;
	relays: string[];
}

export function readMarkKeys(dekPrivateKeyHex: string): TipDocKeys | null {
	return deriveTipDocKeys(dekPrivateKeyHex, READ_MARK_KEYS_SALT);
}

export interface ReadSyncResult {
	answered: boolean;
	published: boolean;
	applied: number;
	error: string | null;
	local: boolean;
	unreadable: boolean;
}

function localResult(): ReadSyncResult {
	return {
		answered: false,
		published: false,
		applied: 0,
		error: null,
		local: true,
		unreadable: false
	};
}

export interface ReadMarkerSyncDeps {
	transport: TipDocTransport;
	route: () => ReadMarkerRoute | null;
	rows: () => ReadMarkRow[];
	apply: (ahead: Map<string, number>) => number;
	clock: () => number;
	/** False once the owning account/session changed, so an in-flight sync cannot cross accounts. */
	isActive?: () => boolean;
}

export class ReadMarkerSync {
	private tail: Promise<void> = Promise.resolve();

	constructor(private readonly deps: ReadMarkerSyncDeps) {}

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

	/** Fetch the stored marks and move forward every chat they are ahead of. Never publishes. */
	pull(): Promise<ReadSyncResult> {
		return this.withLock(async () => {
			if (!this.stillActive()) return localResult();
			const route = this.deps.route();
			if (!route) return localResult();
			const fetched = await this.fetch(route);
			if (!this.stillActive()) return localResult();
			if (!fetched) return { ...localResult(), local: false, error: 'fetch failed' };
			if (!fetched.answered) return { ...localResult(), local: false, error: 'no relay answered' };
			if (!fetched.doc) {
				return { ...localResult(), local: false, answered: true, unreadable: true };
			}
			return {
				...localResult(),
				local: false,
				answered: true,
				applied: this.applyDoc(fetched.doc)
			};
		});
	}

	/**
	 * Fetch, merge what arrived, then publish this device's marks unless the
	 * stored copy already covers them. Unreadable/other-version copies are left
	 * alone and never overwritten.
	 */
	publish(): Promise<ReadSyncResult> {
		return this.withLock(async () => {
			if (!this.stillActive()) return localResult();
			const route = this.deps.route();
			if (!route) return localResult();
			const fetched = await this.fetch(route);
			if (!this.stillActive()) return localResult();
			if (!fetched) return { ...localResult(), local: false, error: 'fetch failed' };
			if (!fetched.answered) return { ...localResult(), local: false, error: 'no relay answered' };
			if (!fetched.doc) {
				return {
					...localResult(),
					local: false,
					answered: true,
					unreadable: true,
					error: 'the stored read marks could not be opened; left alone'
				};
			}
			const stored = fetched.doc;
			const applied = this.applyDoc(stored);
			const wanted = outgoingReadMarks(stored, this.deps.rows(), readMarkDay(this.deps.clock()));
			if (!wanted) {
				return { ...localResult(), local: false, answered: true, applied, error: 'too big' };
			}
			if (fetched.event && readMarksCover(stored, wanted)) {
				return { ...localResult(), local: false, answered: true, applied };
			}
			if (!fetched.event && wanted.marks.size === 0) {
				return { ...localResult(), local: false, answered: true, applied };
			}
			try {
				const at = Math.max(
					Math.floor(this.deps.clock() / 1000),
					(fetched.event?.created_at ?? 0) + 1
				);
				const accepted = await this.deps.transport.publish(
					route.keys,
					route.relays,
					at,
					encodeReadMarks(wanted)
				);
				return {
					...localResult(),
					local: false,
					answered: true,
					applied,
					published: accepted,
					error: accepted ? null : 'no relay accepted the update'
				};
			} catch (error) {
				return {
					...localResult(),
					local: false,
					answered: true,
					applied,
					error: error instanceof Error ? error.message : String(error)
				};
			}
		});
	}

	/**
	 * Follow the document live (in front only, caller cancels via signal). Every
	 * copy delivered is applied as a pull applies one. Resolves on end/abort.
	 */
	async follow(onApplied: (count: number) => void, signal?: AbortSignal): Promise<void> {
		const route = this.deps.route();
		if (!route || signal?.aborted) return;
		let newest = -1;
		await new Promise<void>((resolve) => {
			let done = false;
			let unsubscribe = () => {};
			const finish = () => {
				if (done) return;
				done = true;
				signal?.removeEventListener('abort', abort);
				unsubscribe();
				resolve();
			};
			const abort = () => finish();
			signal?.addEventListener('abort', abort, { once: true });
			unsubscribe = this.deps.transport.follow(route.keys, route.relays, {
				onEvent: (event: NostrEvent) => {
					if (event.created_at <= newest) return;
					newest = event.created_at;
					const doc = this.openEvent(route.keys, event);
					if (!doc || !this.stillActive()) return;
					void this.withLock(async () => {
						if (!this.stillActive()) return 0;
						return this.applyDoc(doc);
					}).then((count) => {
						if (count > 0 && this.stillActive()) onApplied(count);
					});
				},
				onEnd: finish
			});
			if (!unsubscribe) unsubscribe = () => {};
			if (signal?.aborted) finish();
		});
	}

	private applyDoc(doc: ReadMarksDoc): number {
		const ahead = readMarksAhead(doc, this.deps.rows());
		if (ahead.size === 0) return 0;
		return this.deps.apply(ahead);
	}

	private openEvent(keys: TipDocKeys, event: NostrEvent): ReadMarksDoc | null {
		let text: string;
		try {
			text = keys.open(event.content);
		} catch {
			return null;
		}
		const doc = decodeReadMarks(text);
		if (!doc || doc.version !== READ_MARKS_VERSION) return null;
		return doc;
	}

	private async fetch(
		route: ReadMarkerRoute
	): Promise<{ answered: boolean; event?: NostrEvent; doc: ReadMarksDoc | null } | null> {
		let found: { answered: boolean; event?: NostrEvent };
		try {
			found = await this.deps.transport.newest(route.keys, route.relays);
		} catch {
			return null;
		}
		if (!found.event) return { answered: found.answered, event: undefined, doc: emptyReadMarks() };
		const doc = this.openEvent(route.keys, found.event);
		return { answered: found.answered || !!found.event, event: found.event, doc };
	}
}
