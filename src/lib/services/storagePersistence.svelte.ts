import { browser } from '$app/environment';

/**
 * Whether the browser has granted persistent storage (won't evict our
 * IndexedDB/localStorage under pressure). WebKit/Firefox may deny silently;
 * the UI shows the status instead of promising durability.
 */
export const storagePersistenceStore = $state<{
	supported: boolean;
	persisted: boolean | null;
}>({
	supported: false,
	persisted: null
});

function storageManager(): StorageManager | undefined {
	return browser && typeof navigator !== 'undefined' && 'storage' in navigator
		? (navigator.storage as StorageManager | undefined)
		: undefined;
}

export async function refreshStoragePersistence(): Promise<void> {
	const manager = storageManager();
	if (!manager) {
		storagePersistenceStore.supported = false;
		storagePersistenceStore.persisted = null;
		return;
	}
	storagePersistenceStore.supported = typeof manager.persisted === 'function';
	try {
		storagePersistenceStore.persisted = (await manager.persisted?.()) ?? null;
	} catch {
		storagePersistenceStore.persisted = null;
	}
}

/** Ask once (browsers decide by engagement/installed state); returns the outcome. */
export async function requestPersistentStorage(): Promise<boolean> {
	const manager = storageManager();
	if (!manager || typeof manager.persist !== 'function') {
		storagePersistenceStore.supported = false;
		return false;
	}
	storagePersistenceStore.supported = true;
	let persisted = false;
	try {
		persisted = await manager.persist();
	} catch {
		// denied or unavailable — stays false
	}
	storagePersistenceStore.persisted = persisted;
	return persisted;
}

const REQUESTED_KEY = 'cordn.storagePersistRequested';

/** Best-effort once per browser when a signed-in session is running. */
export async function ensurePersistentStorageRequested(): Promise<void> {
	if (!browser) return;
	await refreshStoragePersistence();
	if (storagePersistenceStore.persisted || storagePersistenceStore.supported === false) return;
	try {
		if (localStorage.getItem(REQUESTED_KEY)) return;
		localStorage.setItem(REQUESTED_KEY, '1');
	} catch {
		// Storage blocked: ask anyway; it is harmless.
	}
	await requestPersistentStorage();
}
