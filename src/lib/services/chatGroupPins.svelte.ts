import { browser } from '$app/environment';
import {
	deleteFolderDocForOwner,
	editFolderDoc,
	getFolderDoc,
	loadFolderDocForOwner
} from '$lib/services/chatFolderDoc.svelte';
import { pinnedOf, setPinned } from '$lib/services/folderDoc';

/**
 * Per-account pinned groups ("keep at the top of the list"). Carried in the
 * synced folder document (`x_pinned`) and shared across linked devices like
 * folders and mutes; migration from the legacy localStorage pins key happens
 * inside loadFolderDocForOwner.
 */
export function loadChatGroupPinsForOwner(ownerPubkey?: string) {
	if (!browser) return;
	loadFolderDocForOwner(ownerPubkey);
}

export function deleteChatGroupPinsForOwner(ownerPubkey: string) {
	if (!browser) return;
	deleteFolderDocForOwner(ownerPubkey);
}

export function isChatGroupPinned(groupId: string): boolean {
	return pinnedOf(getFolderDoc(), groupId);
}

export function toggleChatGroupPin(groupId: string): void {
	editFolderDoc((doc, nowSeconds, by) =>
		setPinned(doc, groupId, !pinnedOf(doc, groupId), nowSeconds, by)
	);
}

/** Drop a pin when its group is deleted locally, mirroring removeChatGroupPresence. */
export function removeChatGroupPin(groupId: string) {
	if (!pinnedOf(getFolderDoc(), groupId)) return;
	editFolderDoc((doc, nowSeconds, by) => setPinned(doc, groupId, false, nowSeconds, by));
}
