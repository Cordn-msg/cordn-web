/**
 * Folder-document sync (`staircase/folders/v1`), mirroring Staircase's
 * FolderSync.kt. Merges field by field and publishes only when the document
 * differs from what the relays hold; unreadable copies are never overwritten.
 */
import { deriveTipDocKeys, type TipDocKeys } from '$lib/services/tipDoc';
import type { TipDocTransport } from '$lib/services/tipDocTransport';
import { decodeFolderDoc, encodeFolderDoc, type FolderDoc } from '$lib/services/folderDoc';

export const FOLDER_DOC_KEYS_SALT = 'staircase/folders/v1';

export interface FolderDocRoute {
	keys: TipDocKeys;
	relays: string[];
}

export function folderDocKeys(dekPrivateKeyHex: string): TipDocKeys | null {
	return deriveTipDocKeys(dekPrivateKeyHex, FOLDER_DOC_KEYS_SALT);
}

export interface FolderDocSyncResult {
	answered: boolean;
	published: boolean;
	error: string | null;
	pulled: boolean;
	local: boolean;
}

export interface FolderDocSyncDeps {
	transport: TipDocTransport;
	route: () => FolderDocRoute | null;
	current: () => FolderDoc;
	/** Merge what the relays hold into the local copy and persist; true when local changed. */
	mergeIn: (theirs: FolderDoc, nowSeconds: number) => boolean;
	nowSeconds: () => number;
	/** False once the owning account/session changed, so an in-flight sync cannot cross accounts. */
	isActive?: () => boolean;
}

const LOCAL_RESULT: FolderDocSyncResult = {
	answered: false,
	published: false,
	error: null,
	pulled: false,
	local: true
};

export class FolderDocSync {
	private tail: Promise<void> = Promise.resolve();

	constructor(private readonly deps: FolderDocSyncDeps) {}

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

	sync(): Promise<FolderDocSyncResult> {
		return this.withLock(async () => {
			if (!this.stillActive()) return { ...LOCAL_RESULT };
			const route = this.deps.route();
			if (!route) return { ...LOCAL_RESULT };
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
			if (!this.stillActive()) return { ...LOCAL_RESULT };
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
						error: `couldn't open the stored folders: ${error instanceof Error ? error.message : String(error)}`,
						pulled: false,
						local: false
					};
				}
			}
			const theirs = decodeFolderDoc(raw ?? '');
			const pulled = this.deps.mergeIn(theirs, this.deps.nowSeconds());
			const current = this.deps.current();
			const wanted = encodeFolderDoc(current);
			if (raw !== null && wanted === encodeFolderDoc(theirs)) {
				return { answered: true, published: false, error: null, pulled, local: false };
			}
			// A new device with nothing filed and nothing on the relays has nothing to say yet.
			if (!found.event && current.folders.length === 0 && current.chats.length === 0) {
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
