/**
 * Tiny event seam between read-marking (chatGroupPresence) and read-sync
 * publication, kept separate so neither module imports the other.
 */
type Listener = () => void;
const listeners = new Set<Listener>();

export function onChatReadCleared(listener: Listener): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function notifyChatReadCleared(): void {
	for (const listener of [...listeners]) {
		try {
			listener();
		} catch {
			/* a sync listener must not break read marking */
		}
	}
}
