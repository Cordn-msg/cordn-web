/** Seam from local emoji-pack edits to the pack-list sync (avoids an import cycle). */
type Listener = () => void;
const listeners = new Set<Listener>();

export function onEmojiPacksChanged(listener: Listener): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function notifyEmojiPacksChanged(): void {
	for (const listener of [...listeners]) {
		try {
			listener();
		} catch {
			/* a sync listener must not break a local edit */
		}
	}
}
