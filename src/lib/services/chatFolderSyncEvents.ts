/** Seam from local folder-document edits to the folder sync loop (avoids an import cycle). */
type Listener = () => void;
const listeners = new Set<Listener>();

export function onFolderDocChanged(listener: Listener): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function notifyFolderDocChanged(): void {
	for (const listener of [...listeners]) {
		try {
			listener();
		} catch {
			/* a sync listener must not break a local edit */
		}
	}
}
