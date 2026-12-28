import { describe, expect, test } from 'vitest';
import {
	admitCapOf,
	autoAdmitOf,
	createFolder,
	decodeFolderDoc,
	deleteFolder,
	emptyFolderDoc,
	encodeFolderDoc,
	FOLDER_MAX,
	FOLDER_MAX_GREETING,
	FOLDER_MAX_NAME,
	FOLDER_MUTE_FOREVER,
	FOLDER_MUTE_NONE,
	FOLDER_TOMBSTONE_TTL_SECONDS,
	folderById,
	folderIdsOf,
	folderOf,
	greetOf,
	greetTextOf,
	liveFolders,
	mergeFolderDocs,
	moveChat,
	muteChat,
	muteFolder,
	muteOf,
	nextFolderStamp,
	pinnedOf,
	pruneFolderDoc,
	setPinned,
	renameFolder,
	reorderFolders,
	setAdmitCap,
	setAutoAdmit,
	setChatFolderIds,
	setGreet,
	setGreetText
} from './folderDoc';

const t0 = 1_700_000_000;
const threeHours = t0 + 3 * 3600;

function create(doc = emptyFolderDoc(), name = 'Work', id = 'f1') {
	return createFolder(doc, name, t0, 'aaaa', id)!;
}

describe('folderDoc', () => {
	test('matches the Staircase wire shape and key order', () => {
		const created = createFolder(emptyFolderDoc(), 'Work', t0, 'aaaa', 'f1')!;
		expect(encodeFolderDoc(created.doc)).toBe(
			`{"v":1,"folders":[{"id":"f1","name":["Work",${t0},"aaaa"],"pos":[0,${t0},"aaaa"],"del":[false,${t0},"aaaa"],"mute":[0,0,""]}],"chats":[]}`
		);
		const moved = moveChat(created.doc, 'g1', 'f1', t0 + 1, 'aaaa');
		expect(encodeFolderDoc(moved)).toBe(
			`{"v":1,"folders":[{"id":"f1","name":["Work",${t0},"aaaa"],"pos":[0,${t0},"aaaa"],"del":[false,${t0},"aaaa"],"mute":[0,0,""]}],"chats":[{"gid":"g1","folder":["f1",${t0 + 1},"aaaa"],"mute":[0,0,""]}]}`
		);
	});

	test('round-trips folders and chat filing through JSON', () => {
		const one = create();
		const two = create(one.doc, 'Fun', 'f2');
		let d = moveChat(two.doc, 'g1', one.id, t0, 'aaaa');
		d = moveChat(d, 'g2', two.id, t0, 'aaaa');
		d = moveChat(d, 'g3', null, t0, 'aaaa');
		const back = decodeFolderDoc(encodeFolderDoc(d));
		expect(folderOf(back, 'g1')).toBe(one.id);
		expect(folderOf(back, 'g2')).toBe(two.id);
		expect(folderOf(back, 'g3')).toBeNull();
		expect(liveFolders(back).map((folder) => folder.name.value)).toEqual(['Work', 'Fun']);
		expect(encodeFolderDoc(back)).toBe(encodeFolderDoc(d));
	});

	test('a rename on one device and a reorder on the other both survive', () => {
		const one = create();
		const two = create(one.doc, 'Play', 'f2');
		const phone = renameFolder(two.doc, one.id, 'Day job', t0 + 10, 'phone');
		const desktop = reorderFolders(two.doc, [two.id, one.id], t0 + 20, 'deskt');
		const merged = mergeFolderDocs(phone, desktop);
		expect(folderById(merged, one.id)?.name.value).toBe('Day job');
		expect(liveFolders(merged).map((folder) => folder.name.value)).toEqual(['Play', 'Day job']);
	});

	test('filing chats offline is not lost when the other device published first', () => {
		const shared = create();
		let phone = moveChat(shared.doc, 'g1', shared.id, t0 + 5, 'phone');
		phone = moveChat(phone, 'g2', shared.id, t0 + 6, 'phone');
		phone = moveChat(phone, 'g3', shared.id, t0 + 7, 'phone');
		const desktop = create(shared.doc, 'Home', 'f2');
		const merged = mergeFolderDocs(desktop.doc, phone);
		expect(folderOf(merged, 'g1')).toBe(shared.id);
		expect(folderOf(merged, 'g2')).toBe(shared.id);
		expect(folderOf(merged, 'g3')).toBe(shared.id);
		expect(
			liveFolders(merged)
				.map((folder) => folder.name.value)
				.sort()
		).toEqual(['Home', 'Work']);
	});

	test('merge is order independent and idempotent', () => {
		const base = create();
		const a = renameFolder(
			moveChat(base.doc, 'g1', base.id, t0 + 5, 'aaaa'),
			base.id,
			'A',
			t0 + 9,
			'aaaa'
		);
		const b = renameFolder(
			moveChat(base.doc, 'g1', null, t0 + 7, 'bbbb'),
			base.id,
			'B',
			t0 + 8,
			'bbbb'
		);
		const ab = mergeFolderDocs(a, b);
		const ba = mergeFolderDocs(b, a);
		expect(encodeFolderDoc(ab)).toBe(encodeFolderDoc(ba));
		expect(encodeFolderDoc(ab)).toBe(encodeFolderDoc(mergeFolderDocs(ab, ab)));
		expect(encodeFolderDoc(ab)).toBe(encodeFolderDoc(mergeFolderDocs(ab, a)));
		expect(folderOf(ab, 'g1')).toBeNull();
		expect(folderById(ab, base.id)?.name.value).toBe('A');
	});

	test('deleting a folder empties it and the sibling agrees', () => {
		const base = create();
		const shared = moveChat(base.doc, 'g1', base.id, t0 + 1, 'aaaa');
		const deleted = deleteFolder(shared, base.id, t0 + 10, 'phone');
		expect(folderOf(deleted, 'g1')).toBeNull();
		expect(liveFolders(deleted)).toEqual([]);
		const merged = mergeFolderDocs(shared, deleted);
		expect(liveFolders(merged)).toEqual([]);
		expect(folderOf(merged, 'g1')).toBeNull();
	});

	test('a chat moved after the delete stays where it was put', () => {
		const one = create();
		const two = create(one.doc, 'Home', 'f2');
		const withChat = moveChat(two.doc, 'g1', one.id, t0 + 1, 'aaaa');
		const deleted = deleteFolder(withChat, one.id, t0 + 10, 'phone');
		const moved = moveChat(withChat, 'g1', two.id, t0 + 20, 'deskt');
		expect(folderOf(mergeFolderDocs(deleted, moved), 'g1')).toBe(two.id);
	});

	test('a fast clock cannot win every race', () => {
		const base = create();
		const ahead = renameFolder(base.doc, base.id, 'phone wins', t0 + 86_400, 'phone');
		const afterSeeing = renameFolder(
			mergeFolderDocs(base.doc, ahead),
			base.id,
			'desktop wins',
			t0 + 60,
			'deskt'
		);
		expect(folderById(afterSeeing, base.id)?.name.value).toBe('desktop wins');
		expect(folderById(afterSeeing, base.id)!.name.stamp.at).toBeGreaterThan(t0 + 86_400);
	});

	test('a tie at the same tick is broken the same way on both devices', () => {
		const base = create();
		const a = renameFolder(base.doc, base.id, 'from a', t0 + 10, 'aaaa');
		const b = renameFolder(base.doc, base.id, 'from b', t0 + 10, 'bbbb');
		expect(folderById(a, base.id)!.name.stamp.at).toBe(folderById(b, base.id)!.name.stamp.at);
		expect(folderById(mergeFolderDocs(a, b), base.id)?.name.value).toBe('from b');
		expect(folderById(mergeFolderDocs(b, a), base.id)?.name.value).toBe('from b');
	});

	test('prune drops old tombstones and keeps fresh ones', () => {
		const one = create();
		const two = create(one.doc, 'Recent', 'f2');
		const now = t0 + FOLDER_TOMBSTONE_TTL_SECONDS + 10;
		let d = moveChat(two.doc, 'g1', one.id, t0, 'aaaa');
		d = moveChat(d, 'g2', two.id, t0, 'aaaa');
		d = deleteFolder(d, one.id, t0 + 1, 'aaaa');
		d = deleteFolder(d, two.id, now - 10, 'aaaa');
		const pruned = pruneFolderDoc(d, now);
		expect(pruned.folders.find((folder) => folder.id === one.id)).toBeUndefined();
		expect(pruned.folders.find((folder) => folder.id === two.id)).toBeDefined();
		expect(pruned.chats.some((entry) => entry.gid === 'g1')).toBe(false);
		expect(pruned.chats.some((entry) => entry.gid === 'g2')).toBe(true);
	});

	test('decode keeps what it can read', () => {
		const one = create();
		const good = encodeFolderDoc(moveChat(one.doc, 'g1', one.id, t0, 'aaaa'));
		const mixed = good
			.replace('"chats":[', '"chats":[{"gid":"g9"},')
			.replace(`{"id":"${one.id}"`, `{"colour":"red","id":"${one.id}"`);
		const back = decodeFolderDoc(mixed);
		expect(folderOf(back, 'g1')).toBe(one.id);
		expect(liveFolders(back)).toHaveLength(1);
		expect(decodeFolderDoc('not json at all')).toEqual(emptyFolderDoc());
	});

	test('the folder count is capped', () => {
		let d = emptyFolderDoc();
		for (let i = 0; i < FOLDER_MAX; i++) {
			d = createFolder(d, `f${i}`, t0, 'aaaa', `id-${i}`)!.doc;
		}
		expect(createFolder(d, 'one too many', t0, 'aaaa')).toBeNull();
		d = deleteFolder(d, liveFolders(d)[0].id, t0 + 1, 'aaaa');
		expect(createFolder(d, 'room now', t0 + 2, 'aaaa')).not.toBeNull();
	});

	test('a name is trimmed and capped', () => {
		const { doc, id } = createFolder(emptyFolderDoc(), `  ${'x'.repeat(100)}  `, t0, 'aaaa', 'f1')!;
		expect(folderById(doc, id)?.name.value.length).toBe(FOLDER_MAX_NAME);
	});

	test('extra fields round-trip and stamped unknown fields merge by stamp', () => {
		const newer = `{"v":1,"later":["x",5,"z"],"folders":[{"id":"f1","name":["Work",1,"a"],"pos":[0,1,"a"],"del":[false,1,"a"],"mute":[0,1,"a"],"colour":["red",2,"a"]}],"chats":[{"gid":"g1","folder":[null,1,"a"],"mute":[0,1,"a"],"admit":[true,3,"a"],"nickname":["hello",4,"a"]}]} `;
		const d = decodeFolderDoc(newer);
		expect(autoAdmitOf(d, 'g1')).toBe(true);
		const again = encodeFolderDoc(d);
		expect(JSON.parse(again)).toEqual(JSON.parse(newer));
		expect(again).toBe(encodeFolderDoc(decodeFolderDoc(again)));
		const merged = encodeFolderDoc(
			mergeFolderDocs(d, moveChat(emptyFolderDoc(), 'g1', null, 0, ''))
		);
		expect(merged).toContain('"nickname"');
		expect(merged).toContain('"colour"');
		expect(merged).toContain('"later"');
		const newerGreet = newer.replace('["hello",4,"a"]', '["howdy",9,"b"]');
		const m = encodeFolderDoc(mergeFolderDocs(decodeFolderDoc(newer), decodeFolderDoc(newerGreet)));
		expect(m).toContain('howdy');
		expect(m).not.toContain('hello');
	});

	test('auto-admit, greeting text and cap travel and are not pruned away', () => {
		let d = setAutoAdmit(emptyFolderDoc(), 'g1', true, t0, 'aaaa');
		d = setAdmitCap(d, 'g1', 2, t0 + 1, 'aaaa');
		d = setGreet(d, 'g1', true, t0 + 2, 'aaaa');
		d = setGreetText(d, 'g1', 'Howdy', t0 + 3, 'aaaa');
		const atB = mergeFolderDocs(d, emptyFolderDoc());
		expect(autoAdmitOf(atB, 'g1')).toBe(true);
		expect(admitCapOf(atB, 'g1')).toBe(2);
		expect(greetOf(atB, 'g1')).toBe(true);
		expect(greetTextOf(atB, 'g1')).toBe('Howdy');
		expect(
			pruneFolderDoc(d, t0 + FOLDER_TOMBSTONE_TTL_SECONDS + 10).chats.some(
				(entry) => entry.gid === 'g1'
			)
		).toBe(true);
		expect(
			setGreetText(emptyFolderDoc(), 'g1', 'x'.repeat(900), t0, 'a').chats[0].greetText.value
		).toHaveLength(FOLDER_MAX_GREETING);
	});

	test('chat and folder mutes: precedence, stamps and pruning', () => {
		const one = create(emptyFolderDoc(), 'Work', 'f1');
		const filed = moveChat(one.doc, 'g1', one.id, t0, 'aaaa');
		const folderMute = muteFolder(filed, one.id, threeHours, t0, 'aaaa');
		expect(muteOf(folderMute, 'g1').until).toBe(threeHours);
		expect(muteOf(folderMute, 'g1').fromFolder?.id).toBe(one.id);
		const chatLonger = muteChat(folderMute, 'g1', FOLDER_MUTE_FOREVER, t0 + 1, 'aaaa');
		expect(muteOf(chatLonger, 'g1').until).toBe(FOLDER_MUTE_FOREVER);
		expect(muteOf(chatLonger, 'g1').fromFolder).toBeNull();
		const chatShorter = muteChat(folderMute, 'g1', t0 + 60, t0 + 1, 'aaaa');
		expect(muteOf(chatShorter, 'g1').until).toBe(threeHours);
		expect(muteOf(chatShorter, 'g1').fromFolder?.id).toBe(one.id);
		const gone = deleteFolder(folderMute, one.id, t0 + 10, 'aaaa');
		expect(muteOf(gone, 'g1').until).toBe(FOLDER_MUTE_NONE);
		const shared = muteChat(emptyFolderDoc(), 'g1', FOLDER_MUTE_FOREVER, t0, 'phone');
		const unmuted = muteChat(shared, 'g1', FOLDER_MUTE_NONE, t0 + 10, 'deskt');
		const remuted = muteChat(shared, 'g1', FOLDER_MUTE_FOREVER, t0 + 5, 'phone');
		expect(muteOf(mergeFolderDocs(remuted, unmuted), 'g1').until).toBe(FOLDER_MUTE_NONE);
		expect(muteOf(mergeFolderDocs(unmuted, remuted), 'g1').until).toBe(FOLDER_MUTE_NONE);
		const slow = muteChat(
			muteChat(emptyFolderDoc(), 'g1', FOLDER_MUTE_FOREVER, t0 + 10_000, 'fast'),
			'g1',
			FOLDER_MUTE_NONE,
			t0,
			'slow'
		);
		expect(muteOf(slow, 'g1').until).toBe(FOLDER_MUTE_NONE);
	});

	test('pruning keeps forever mutes and drops spent unmuted chat entries only after the TTL', () => {
		const far = t0 + FOLDER_TOMBSTONE_TTL_SECONDS * 2;
		const forever = muteChat(emptyFolderDoc(), 'g1', FOLDER_MUTE_FOREVER, t0, 'aaaa');
		expect(muteOf(pruneFolderDoc(forever, far), 'g1').until).toBe(FOLDER_MUTE_FOREVER);
		const spent = muteChat(emptyFolderDoc(), 'g1', t0 + 60, t0, 'aaaa');
		expect(pruneFolderDoc(spent, far).chats).toEqual([]);
		expect(pruneFolderDoc(spent, t0 + 120).chats).toHaveLength(1);
	});

	test('a mute on any folder containing the chat applies; a dead pointer does not hide a live folder', () => {
		const one = create(emptyFolderDoc(), 'Work', 'f1');
		const two = create(one.doc, 'Quiet', 'f2');
		const filed = setChatFolderIds(two.doc, 'g1', [one.id, two.id], t0 + 1, 'aaaa');
		const muted = muteFolder(filed, two.id, threeHours, t0 + 2, 'aaaa');
		expect(muteOf(muted, 'g1').until).toBe(threeHours);
		expect(muteOf(muted, 'g1').fromFolder?.id).toBe(two.id);

		// Another device deletes f1 without seeing the multi-folder filing.
		const deleted = deleteFolder(two.doc, one.id, t0 + 5, 'bbbb');
		const merged = mergeFolderDocs(filed, deleted);
		expect(folderIdsOf(merged, 'g1')).toEqual([two.id]);
		expect(folderOf(merged, 'g1')).toBe(two.id);
		const wire = encodeFolderDoc(merged);
		expect(wire).toContain('"folder":["f2",');
		expect(wire).not.toContain('x_folders');
		expect(
			folderIdsOf(pruneFolderDoc(merged, t0 + FOLDER_TOMBSTONE_TTL_SECONDS * 2), 'g1')
		).toEqual([two.id]);
	});

	test('Long.MAX_VALUE stays an exact JSON number on the wire', () => {
		const doc = muteChat(emptyFolderDoc(), 'g1', FOLDER_MUTE_FOREVER, t0, 'aaaa');
		const wire = encodeFolderDoc(doc);
		expect(wire).toContain('"mute":[9223372036854775807,');
		expect(wire).not.toContain('9007199254740991');
		const back = decodeFolderDoc(wire);
		expect(muteOf(back, 'g1').until).toBe(FOLDER_MUTE_FOREVER);
		expect(encodeFolderDoc(back)).toBe(wire);
		const folder = muteFolder(create().doc, 'f1', FOLDER_MUTE_FOREVER, t0, 'aaaa');
		expect(encodeFolderDoc(folder)).toContain('"mute":[9223372036854775807,');
		expect(decodeFolderDoc(encodeFolderDoc(folder)).folders[0].muteUntil.value).toBe(
			FOLDER_MUTE_FOREVER
		);
	});

	test('cordn multi-folder membership travels as x_folders and Staircase moves win when newer', () => {
		const one = create();
		const two = create(one.doc, 'Play', 'f2');
		const d = setChatFolderIds(two.doc, 'g1', [one.id, two.id], t0 + 1, 'aaaa');
		expect(folderIdsOf(d, 'g1')).toEqual([one.id, two.id]);
		expect(folderOf(d, 'g1')).toBe(one.id);
		const wire = encodeFolderDoc(d);
		expect(wire).toContain('"x_folders":[["f1","f2"],');
		const back = decodeFolderDoc(wire);
		expect(folderIdsOf(back, 'g1')).toEqual([one.id, two.id]);
		// Staircase changes only `folder` with a newer stamp -> cordn follows single-folder
		const staircase = moveChat(two.doc, 'g1', two.id, t0 + 5, 'deskt');
		expect(folderIdsOf(mergeFolderDocs(back, staircase), 'g1')).toEqual([two.id]);
		// cordn edits multi-membership with an even newer stamp -> the list wins
		const cordn = setChatFolderIds(back, 'g1', [one.id, two.id], t0 + 10, 'phone');
		expect(folderIdsOf(mergeFolderDocs(staircase, cordn), 'g1')).toEqual([one.id, two.id]);
	});

	test('pins round-trip, merge by stamp and survive pruning', () => {
		const base = emptyFolderDoc();
		expect(pinnedOf(base, 'g1')).toBe(false);
		const pinned = setPinned(base, 'g1', true, t0, 'aaaa');
		expect(pinnedOf(pinned, 'g1')).toBe(true);
		expect(encodeFolderDoc(pinned)).toContain(`"x_pinned":[true,${t0},"aaaa"]`);
		expect(encodeFolderDoc(base)).not.toContain('x_pinned');

		const back = decodeFolderDoc(encodeFolderDoc(pinned));
		expect(pinnedOf(back, 'g1')).toBe(true);
		expect(encodeFolderDoc(back)).toBe(encodeFolderDoc(pinned));

		const unpinned = setPinned(pinned, 'g1', false, t0 + 10, 'phone');
		expect(pinnedOf(mergeFolderDocs(unpinned, pinned), 'g1')).toBe(false);
		expect(pinnedOf(mergeFolderDocs(pinned, unpinned), 'g1')).toBe(false);

		const repinned = setPinned(unpinned, 'g1', true, t0 + 20, 'desk');
		expect(pinnedOf(mergeFolderDocs(unpinned, repinned), 'g1')).toBe(true);

		const far = t0 + FOLDER_TOMBSTONE_TTL_SECONDS * 2;
		expect(pruneFolderDoc(pinned, far).chats).toHaveLength(1);
		expect(pruneFolderDoc(unpinned, far).chats).toEqual([]);
		expect(pruneFolderDoc(unpinned, t0 + 120).chats).toHaveLength(1);

		const ahead = setPinned(base, 'g1', true, t0 + 500, 'fast');
		expect(nextFolderStamp(ahead, t0, 'slow').at).toBe(t0 + 501);
	});

	test('malformed x_pinned is ignored instead of carried in extra', () => {
		const raw = `{"v":1,"folders":[],"chats":[{"gid":"g1","folder":[null,1,"a"],"mute":[0,1,"a"],"x_pinned":"yes"}]}`;
		const d = decodeFolderDoc(raw);
		expect(pinnedOf(d, 'g1')).toBe(false);
		expect(encodeFolderDoc(d)).not.toContain('x_pinned');
	});
});
