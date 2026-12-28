import { beforeEach, describe, expect, test } from 'vitest';
import type { Filter } from 'applesauce-core/helpers';
import type { NostrEvent } from 'nostr-tools';
import { finalizeEvent } from 'nostr-tools/pure';
import {
	TipDocTransport,
	type TipDocIo,
	type TipDocPublishReply
} from '$lib/services/tipDocTransport';
import { FolderDocSync, folderDocKeys } from '$lib/services/folderDocSync';
import {
	createFolder,
	deleteFolder,
	emptyFolderDoc,
	encodeFolderDoc,
	mergeFolderDocs,
	moveChat,
	pinnedOf,
	pruneFolderDoc,
	setPinned,
	type FolderDoc
} from '$lib/services/folderDoc';

const DEK = '11'.repeat(32);
const OTHER_DEK = '22'.repeat(32);
const RELAY = 'wss://folders';
let nowSeconds = 1_700_000_000;

beforeEach(() => {
	nowSeconds = 1_700_000_000;
});

class FakeRelay implements TipDocIo {
	events: NostrEvent[] = [];
	accept: (event: NostrEvent) => boolean = () => true;
	onPublish: (() => Promise<void>) | null = null;

	async newest(relays: string[], filter: Filter) {
		if (relays.length === 0) return { answered: false };
		const authors = Array.isArray(filter.authors) ? filter.authors : [filter.authors];
		const kind = Array.isArray(filter.kinds) ? filter.kinds[0] : filter.kinds;
		let best: NostrEvent | undefined;
		for (const event of this.events) {
			if (event.kind !== kind) continue;
			if (authors[0] && event.pubkey !== authors[0]) continue;
			if (!best || best.created_at < event.created_at) best = event;
		}
		return { answered: true, event: best };
	}

	follow(
		_relays: string[],
		_filter: Filter,
		handlers: { onEvent: (event: NostrEvent) => void; onEnd: () => void }
	) {
		return () => handlers.onEnd();
	}

	async publish(relays: string[], event: NostrEvent): Promise<TipDocPublishReply[]> {
		if (this.onPublish) await this.onPublish();
		if (!this.accept(event)) {
			return relays.map((relay) => ({ relay, ok: false, message: 'rejected: refused' }));
		}
		this.events.push(event);
		return relays.map((relay) => ({ relay, ok: true, message: '' }));
	}
}

function device(relay: FakeRelay | null, dek = DEK) {
	let doc: FolderDoc = emptyFolderDoc();
	const keys = folderDocKeys(dek)!;
	const sync = new FolderDocSync({
		transport: new TipDocTransport(relay ?? ({} as TipDocIo), { queryTimeoutMs: 2000 }),
		route: () => (relay ? { keys, relays: [RELAY] } : null),
		current: () => doc,
		mergeIn: (theirs, now) => {
			const merged = pruneFolderDoc(mergeFolderDocs(theirs, doc), now);
			const changed = encodeFolderDoc(merged) !== encodeFolderDoc(doc);
			if (changed) doc = merged;
			return changed;
		},
		nowSeconds: () => nowSeconds
	});
	return {
		sync,
		get doc() {
			return doc;
		},
		set doc(next: FolderDoc) {
			doc = next;
		}
	};
}

function folderDoc(name: string, id: string) {
	return createFolder(emptyFolderDoc(), name, nowSeconds, 'phon', id)!.doc;
}

describe('FolderDocSync', () => {
	test('a folder made on one device reaches the other and is not republished unchanged', async () => {
		const relay = new FakeRelay();
		const phone = device(relay);
		const made = createFolder(emptyFolderDoc(), 'Work', nowSeconds, 'phon', 'work')!;
		phone.doc = moveChat(made.doc, 'g1', made.id, nowSeconds, 'phon');
		const out = await phone.sync.sync();
		expect(out.published).toBe(true);
		expect(relay.events).toHaveLength(1);

		const desk = device(relay);
		const pulled = await desk.sync.sync();
		expect(pulled.pulled).toBe(true);
		expect(desk.doc.folders.map((folder) => folder.name.value)).toEqual(['Work']);
		expect(folderKeysOpen(relay.events[0])).toContain('"Work"');
		expect(pulled.published).toBe(false);
		expect(relay.events).toHaveLength(1);
	});

	test('both devices edit while apart and neither loses its work', async () => {
		const relay = new FakeRelay();
		const phone = device(relay);
		const desk = device(relay);
		const made = createFolder(emptyFolderDoc(), 'Work', nowSeconds, 'phon', 'work')!;
		phone.doc = made.doc;
		await phone.sync.sync();
		await desk.sync.sync();
		expect(desk.doc.folders).toHaveLength(1);

		nowSeconds += 10;
		phone.doc = moveChat(phone.doc, 'g1', 'work', nowSeconds, 'phon');
		desk.doc = moveChat(
			createFolder(desk.doc, 'Home', nowSeconds, 'desk', 'home')!.doc,
			'g2',
			'home',
			nowSeconds,
			'desk'
		);
		expect((await desk.sync.sync()).published).toBe(true);
		expect((await phone.sync.sync()).published).toBe(true);
		await desk.sync.sync();
		for (const who of [phone, desk]) {
			expect(who.doc.folders.map((folder) => folder.name.value).sort()).toEqual(['Home', 'Work']);
			expect(who.doc.chats.find((entry) => entry.gid === 'g1')?.folderId.value).toBe('work');
			expect(who.doc.chats.find((entry) => entry.gid === 'g2')?.folderId.value).toBe('home');
		}
	});

	test('an edit no relay took goes out on the next sync', async () => {
		const relay = new FakeRelay();
		relay.accept = () => false;
		const phone = device(relay);
		phone.doc = folderDoc('Work', 'work');
		const refused = await phone.sync.sync();
		expect(refused.answered).toBe(true);
		expect(refused.published).toBe(false);
		expect(relay.events).toHaveLength(0);
		expect(phone.doc.folders).toHaveLength(1);

		relay.accept = () => true;
		expect((await phone.sync.sync()).published).toBe(true);
		const desk = device(relay);
		await desk.sync.sync();
		expect(desk.doc.folders.map((folder) => folder.name.value)).toEqual(['Work']);
	});

	test('without multi-device nothing is asked or published', async () => {
		const phone = device(null);
		phone.doc = folderDoc('Work', 'work');
		const result = await phone.sync.sync();
		expect(result.local).toBe(true);
		expect(result.answered).toBe(false);
		expect(result.published).toBe(false);
		expect(phone.doc.folders).toHaveLength(1);
	});

	test('a stale copy left on a relay does not undo the newer one', async () => {
		const relay = new FakeRelay();
		const keys = folderDocKeys(DEK)!;
		const stale = keys.signEvent(
			nowSeconds - 86_400,
			30078,
			keys.seal(encodeFolderDoc(emptyFolderDoc()))
		);
		relay.events.push(stale);
		const phone = device(relay);
		phone.doc = folderDoc('Work', 'work');
		expect((await phone.sync.sync()).published).toBe(true);

		const desk = device(relay);
		await desk.sync.sync();
		expect(desk.doc.folders.map((folder) => folder.name.value)).toEqual(['Work']);
	});

	test('deleting a folder on one device removes it on the other', async () => {
		const relay = new FakeRelay();
		const phone = device(relay);
		const desk = device(relay);
		const made = createFolder(emptyFolderDoc(), 'Work', nowSeconds, 'phon', 'work')!;
		phone.doc = moveChat(made.doc, 'g1', made.id, nowSeconds, 'phon');
		await phone.sync.sync();
		await desk.sync.sync();
		expect(desk.doc.chats[0].folderId.value).toBe('work');

		nowSeconds += 10;
		phone.doc = deleteFolder(phone.doc, 'work', nowSeconds, 'phon');
		await phone.sync.sync();
		await desk.sync.sync();
		expect(desk.doc.folders.some((folder) => !folder.deleted.value)).toBe(false);
		expect(desk.doc.chats[0].folderId.value).toBeNull();
	});

	test('a new device with nothing and an empty relay publishes nothing', async () => {
		const relay = new FakeRelay();
		const fresh = device(relay);
		const result = await fresh.sync.sync();
		expect(result.answered).toBe(true);
		expect(result.published).toBe(false);
		expect(relay.events).toHaveLength(0);
	});

	test('an unreadable copy is never overwritten', async () => {
		const relay = new FakeRelay();
		const keys = folderDocKeys(DEK)!;
		const other = folderDocKeys(OTHER_DEK)!;
		relay.events.push(
			finalizeEvent(
				{
					kind: 30078,
					created_at: nowSeconds,
					tags: [['d', keys.dTag]],
					content: other.seal(encodeFolderDoc(emptyFolderDoc()))
				},
				keys.privateKey
			)
		);
		const desk = device(relay);
		desk.doc = folderDoc('Work', 'work');
		const result = await desk.sync.sync();
		expect(result.answered).toBe(true);
		expect(result.published).toBe(false);
		expect(result.error).toContain("couldn't open the stored folders");
		expect(relay.events).toHaveLength(1);
	});

	test('syncs do not overlap', async () => {
		const relay = new FakeRelay();
		let inside = 0;
		let most = 0;
		let release!: () => void;
		const publishing = new Promise<void>((resolve) => {
			release = resolve;
		});
		let started!: () => void;
		const publishStarted = new Promise<void>((resolve) => {
			started = resolve;
		});
		relay.onPublish = async () => {
			inside++;
			most = Math.max(most, inside);
			started();
			await publishing;
			inside--;
		};
		const phone = device(relay);
		phone.doc = folderDoc('Work', 'work');
		const first = phone.sync.sync();
		await publishStarted;
		phone.doc = moveChat(
			createFolder(phone.doc, 'Home', nowSeconds, 'phon', 'home')!.doc,
			'g1',
			'work',
			nowSeconds,
			'phon'
		);
		const second = phone.sync.sync();
		release();
		expect((await first).published).toBe(true);
		expect((await second).published).toBe(true);
		expect(most).toBe(1);
		const desk = device(relay);
		await desk.sync.sync();
		expect(desk.doc.folders.map((folder) => folder.name.value).sort()).toEqual(['Home', 'Work']);
	});

	test('pins and unpins travel between devices', async () => {
		const relay = new FakeRelay();
		const phone = device(relay);
		const desk = device(relay);

		phone.doc = setPinned(phone.doc, 'g1', true, nowSeconds, 'phon');
		expect((await phone.sync.sync()).published).toBe(true);

		const pulled = await desk.sync.sync();
		expect(pulled.pulled).toBe(true);
		expect(pulled.published).toBe(false);
		expect(pinnedOf(desk.doc, 'g1')).toBe(true);

		nowSeconds += 10;
		desk.doc = setPinned(desk.doc, 'g1', false, nowSeconds, 'desk');
		expect((await desk.sync.sync()).published).toBe(true);
		expect((await phone.sync.sync()).pulled).toBe(true);
		expect(pinnedOf(phone.doc, 'g1')).toBe(false);
	});
});

function folderKeysOpen(event: NostrEvent): string {
	return folderDocKeys(DEK)!.open(event.content);
}
