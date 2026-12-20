import { peekMessageMedia, resolveMessageMedia } from '$lib/services/chatMediaStorage.svelte';
import { downloadObjectUrl } from '$lib/utils';
import type { ChatMessage } from '$lib/components/chat/chat.types';

export function hasDownloadableMessageMedia(message: ChatMessage): boolean {
	return Boolean(message.media || (message.tags && peekMessageMedia(message.tags)));
}

export async function downloadChatMessageMedia(message: ChatMessage): Promise<void> {
	// Optimistic (still uploading): fall back to the local preview if present.
	if (message.media) {
		if (message.media.previewUrl)
			downloadObjectUrl(message.media.previewUrl, message.media.filename);
		return;
	}
	if (!message.tags || !message.mediaKeyBase64) return;
	const resolved = await resolveMessageMedia({
		messageId: message.eventId,
		tags: message.tags,
		mediaKeyBase64: message.mediaKeyBase64
	});
	if (resolved) downloadObjectUrl(resolved.url, resolved.filename);
}
