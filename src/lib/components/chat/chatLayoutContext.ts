import { getContext, setContext } from 'svelte';
import { writable, type Writable } from 'svelte/store';

const CHAT_LAYOUT_CONTEXT = Symbol('chat-layout-context');

export type ChatLayoutContext = {
	mobileSidebarOpen: Writable<boolean>;
	/** Set by the open chat while message selection is active; returns true when
	 *  it consumed a Back press by leaving selection mode. */
	selectionBackHandler: Writable<(() => boolean) | null>;
};

export function createChatLayoutContext(): ChatLayoutContext {
	return {
		mobileSidebarOpen: writable(false),
		selectionBackHandler: writable(null)
	};
}

export function setChatLayoutContext(context: ChatLayoutContext) {
	setContext(CHAT_LAYOUT_CONTEXT, context);
	return context;
}

export function getChatLayoutContext(): ChatLayoutContext {
	return getContext<ChatLayoutContext>(CHAT_LAYOUT_CONTEXT) ?? createChatLayoutContext();
}
