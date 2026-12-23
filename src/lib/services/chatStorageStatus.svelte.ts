/**
 * Device-storage health for the UI: which chat groups could not be saved to
 * IndexedDB (a full disk, private mode, a blocked store) and whether the
 * browser is likely to keep our data. Persistence failures used to be only a
 * console.error — the person kept chatting while the next reload rolled back.
 */
export const chatStorageStatusStore = $state<{ failedGroupIds: string[] }>({
	failedGroupIds: []
});

export function noteChatGroupPersistFailure(groupId: string): void {
	if (chatStorageStatusStore.failedGroupIds.includes(groupId)) return;
	chatStorageStatusStore.failedGroupIds = [...chatStorageStatusStore.failedGroupIds, groupId];
}

export function noteChatGroupPersistSuccess(groupId: string): void {
	if (!chatStorageStatusStore.failedGroupIds.includes(groupId)) return;
	chatStorageStatusStore.failedGroupIds = chatStorageStatusStore.failedGroupIds.filter(
		(id) => id !== groupId
	);
}

export function clearChatGroupPersistFailures(): void {
	chatStorageStatusStore.failedGroupIds = [];
}
