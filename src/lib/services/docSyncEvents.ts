/** Seam from multi-device route changes (enable/link/rotate/unlink) to document sync loops. */
type Listener = () => void;
const listeners = new Set<Listener>();

export function onDocSyncRoutesChanged(listener: Listener): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function notifyDocSyncRoutesChanged(): void {
	for (const listener of [...listeners]) {
		try {
			listener();
		} catch {
			/* a sync listener must not break multi-device */
		}
	}
}
