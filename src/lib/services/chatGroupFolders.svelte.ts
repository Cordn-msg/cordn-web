import { browser } from '$app/environment';
import {
	deleteFolderDocForOwner,
	editFolderDoc,
	getFolderDoc,
	loadFolderDocForOwner
} from '$lib/services/chatFolderDoc.svelte';
import {
	FOLDER_MAX,
	FOLDER_MAX_NAME,
	createFolder,
	deleteFolder,
	folderIdsOf,
	liveFolders,
	renameFolder,
	setChatFolderIds
} from '$lib/services/folderDoc';
import { listChatGroupMembers, type StoredChatGroup } from './chatGroups.svelte';

/**
 * User-defined chat folders: explicit group membership, persisted inside the
 * per-account folder document and synced when multi-device is on. The fixed
 * All/DMs/Groups tabs are derived; only custom folders live in the document.
 */
export interface ChatGroupFolder {
	id: string;
	name: string;
	groupIds: string[];
}

export type ChatFolderSelection = 'all' | 'dms' | 'groups' | `folder:${string}`;

export const CHAT_FOLDER_NAME_MAX = FOLDER_MAX_NAME;
const RESERVED_FOLDER_NAMES = new Set(['all', 'dms', 'groups']);
const FOLDER_KEY_PREFIX = 'folder:';

const chatGroupFoldersStore = $state({
	selected: 'all' as ChatFolderSelection
});

/** '' = valid. Reserved built-in names and case-insensitive duplicates are rejected. */
function validateChatGroupFolderName(name: string, excludeFolderId?: string): string {
	const trimmed = name.trim();
	if (!trimmed) return 'Enter a name.';
	const lower = trimmed.toLowerCase();
	if (RESERVED_FOLDER_NAMES.has(lower)) return '“All”, “DMs” and “Groups” are built-in filters.';
	const clash = listChatGroupFolders().some(
		(folder) => folder.id !== excludeFolderId && folder.name.toLowerCase() === lower
	);
	if (clash) return 'A folder with this name already exists.';
	return '';
}

export function loadChatGroupFoldersForOwner(ownerPubkey?: string) {
	if (!browser) return;
	loadFolderDocForOwner(ownerPubkey);
	chatGroupFoldersStore.selected = 'all';
}

export function deleteChatGroupFoldersForOwner(ownerPubkey: string) {
	if (!browser) return;
	deleteFolderDocForOwner(ownerPubkey);
	chatGroupFoldersStore.selected = 'all';
}

export function listChatGroupFolders(): ChatGroupFolder[] {
	const doc = getFolderDoc();
	const folders = liveFolders(doc);
	return folders.map((folder) => ({
		id: folder.id,
		name: folder.name.value,
		groupIds: doc.chats
			.filter((entry) => folderIdsOf(doc, entry.gid).includes(folder.id))
			.map((entry) => entry.gid)
	}));
}

export function createChatGroupFolder(
	name: string,
	groupIds: string[] = [],
	select = false
): { folder?: ChatGroupFolder; error?: string } {
	const error = validateChatGroupFolderName(name);
	if (error) return { error };
	if (liveFolders(getFolderDoc()).length >= FOLDER_MAX) {
		return { error: 'You can have at most 64 folders.' };
	}
	let folder: ChatGroupFolder | undefined;
	const changed = editFolderDoc((doc, nowSeconds, by) => {
		const created = createFolder(doc, name, nowSeconds, by);
		if (!created) return null;
		const cleanName = name.trim().slice(0, CHAT_FOLDER_NAME_MAX);
		const members = [...new Set(groupIds)];
		let next = created.doc;
		for (const groupId of members) {
			const current = folderIdsOf(next, groupId);
			next = setChatFolderIds(next, groupId, [...current, created.id], nowSeconds, by);
		}
		folder = { id: created.id, name: cleanName, groupIds: members };
		return next;
	});
	if (!changed || !folder) return { error: 'Could not create the folder.' };
	if (select) chatGroupFoldersStore.selected = `${FOLDER_KEY_PREFIX}${folder.id}`;
	return { folder };
}

export function updateChatGroupFolder(
	folderId: string,
	name: string,
	groupIds: string[]
): { error?: string } {
	const error = validateChatGroupFolderName(name, folderId);
	if (error) return { error };
	const doc = getFolderDoc();
	const live = liveFolders(doc).some((folder) => folder.id === folderId);
	if (!live) return {};
	const nextMembers = new Set(groupIds);
	editFolderDoc((current, nowSeconds, by) => {
		let next = renameFolder(current, folderId, name, nowSeconds, by);
		const affected = new Set<string>(groupIds);
		for (const entry of current.chats) {
			if (folderIdsOf(current, entry.gid).includes(folderId)) affected.add(entry.gid);
		}
		for (const groupId of affected) {
			const memberships = folderIdsOf(next, groupId);
			const has = memberships.includes(folderId);
			const should = nextMembers.has(groupId);
			if (has === should) continue;
			const updated = should
				? [...memberships, folderId]
				: memberships.filter((id) => id !== folderId);
			next = setChatFolderIds(next, groupId, updated, nowSeconds, by);
		}
		return next;
	});
	return {};
}

export function deleteChatGroupFolder(folderId: string) {
	if (!liveFolders(getFolderDoc()).some((folder) => folder.id === folderId)) return;
	editFolderDoc((doc, nowSeconds, by) => deleteFolder(doc, folderId, nowSeconds, by));
	if (chatGroupFoldersStore.selected === `${FOLDER_KEY_PREFIX}${folderId}`) {
		chatGroupFoldersStore.selected = 'all';
	}
}

export function toggleChatGroupFolderMembership(folderId: string, groupId: string) {
	if (!liveFolders(getFolderDoc()).some((folder) => folder.id === folderId)) return;
	editFolderDoc((doc, nowSeconds, by) => {
		const current = folderIdsOf(doc, groupId);
		const updated = current.includes(folderId)
			? current.filter((id) => id !== folderId)
			: [...current, folderId];
		return setChatFolderIds(doc, groupId, updated, nowSeconds, by);
	});
}

/** Drop a deleted group's membership from every folder, mirroring removeChatGroupPin. */
export function removeChatGroupFromFolders(groupId: string) {
	if (folderIdsOf(getFolderDoc(), groupId).length === 0) return;
	editFolderDoc((doc, nowSeconds, by) => setChatFolderIds(doc, groupId, [], nowSeconds, by));
}

export function getChatFolderSelection(): ChatFolderSelection {
	return chatGroupFoldersStore.selected;
}

export function selectChatFolder(selection: ChatFolderSelection) {
	if (
		selection !== 'all' &&
		selection !== 'dms' &&
		selection !== 'groups' &&
		!listChatGroupFolders().some((folder) => `${FOLDER_KEY_PREFIX}${folder.id}` === selection)
	) {
		return;
	}
	chatGroupFoldersStore.selected = selection;
}

/** The folder a `folder:` selection points at, if it still exists. */
export function getSelectedChatGroupFolder(): ChatGroupFolder | undefined {
	const selected = chatGroupFoldersStore.selected;
	if (!selected.startsWith(FOLDER_KEY_PREFIX)) return undefined;
	const folderId = selected.slice(FOLDER_KEY_PREFIX.length);
	return listChatGroupFolders().find((folder) => folder.id === folderId);
}

/** Pure match rule so tests never need the group store: DM = exactly two
 *  members (the roster includes me), custom folders match stored membership. */
export function chatFolderSelectionMatches(
	selection: ChatFolderSelection,
	memberCount: number,
	groupId: string
): boolean {
	if (selection === 'all') return true;
	if (selection === 'dms') return memberCount === 2;
	if (selection === 'groups') return memberCount !== 2;
	const folderId = selection.slice(FOLDER_KEY_PREFIX.length);
	return folderIdsOf(getFolderDoc(), groupId).includes(folderId);
}

export function chatFolderMatchesGroup(
	selection: ChatFolderSelection,
	group: StoredChatGroup
): boolean {
	return chatFolderSelectionMatches(selection, listChatGroupMembers(group.id).length, group.id);
}

/** Aggregate a tab from cached per-chat summaries. Mention counts stay a
 *  separate flag: they are already included in unreadCount and must not be
 *  added a second time, but a mention-only chat still needs attention. */
export function summarizeChatFolderUnread(
	groupIds: Iterable<string>,
	summaries: ReadonlyMap<string, { unreadCount: number; unreadReferenceCount: number }>
): { unreadCount: number; hasUnreadReferences: boolean } {
	let unreadCount = 0;
	let hasUnreadReferences = false;
	for (const groupId of groupIds) {
		const summary = summaries.get(groupId);
		unreadCount += summary?.unreadCount ?? 0;
		hasUnreadReferences ||= (summary?.unreadReferenceCount ?? 0) > 0;
	}
	return { unreadCount, hasUnreadReferences };
}
