import { browser } from '$app/environment';
import {
	deleteFolderDocForOwner,
	editFolderDoc,
	getFolderDoc,
	loadFolderDocForOwner
} from '$lib/services/chatFolderDoc.svelte';
import {
	FOLDER_MAX_GREETING,
	greetOf,
	greetTextOf,
	setGreet,
	setGreetText as setDocGreetText
} from '$lib/services/folderDoc';

/**
 * Per-group "Greet new people" switches, carried in the synced folder document.
 * When on, a commit from this device that adds new members sends one plain
 * chat message welcoming them, so it is the first thing a newcomer can read.
 */
export const MAX_GREETING_LENGTH = FOLDER_MAX_GREETING;

export interface GreetSettings {
	on: boolean;
	/** Custom text; empty/absent means the default naming the group. */
	text?: string;
}

export function loadChatGreetForOwner(ownerPubkey?: string) {
	if (!browser) return;
	loadFolderDocForOwner(ownerPubkey);
}

export function deleteChatGreetForOwner(ownerPubkey: string) {
	if (!browser) return;
	deleteFolderDocForOwner(ownerPubkey);
}

export function isGreetEnabled(groupId: string): boolean {
	return greetOf(getFolderDoc(), groupId);
}

export function getGreetCustomText(groupId: string): string {
	return greetTextOf(getFolderDoc(), groupId);
}

export function setGreetEnabled(groupId: string, enabled: boolean) {
	editFolderDoc((doc, nowSeconds, by) => setGreet(doc, groupId, enabled, nowSeconds, by));
}

/** Empty text goes back to the default naming the group. */
export function setGreetText(groupId: string, text: string) {
	editFolderDoc((doc, nowSeconds, by) => setDocGreetText(doc, groupId, text, nowSeconds, by));
}

export function defaultGreetingText(groupName: string): string {
	const name = groupName.trim() || 'this group';
	return `Welcome to ${name}! You cannot see anything posted before you arrived. Go ahead and introduce yourself. 👋`;
}

export function resolveGreetingText(groupId: string, groupName: string): string {
	return getGreetCustomText(groupId) || defaultGreetingText(groupName);
}

/**
 * Send the greeting for a commit that added new members, from this account.
 * Player-visible message is a normal outbox text send so it seals at the
 * current epoch and queues FIFO after the add commit.
 *
 * shortcut: if this device dies after the add commit lands but before the
 * enqueue below, no greeting goes out (no durable owed-greeting ledger);
 * upgrade only if a missed hello ever matters.
 */
export async function greetNewMembers(groupId: string, groupName: string): Promise<void> {
	if (!isGreetEnabled(groupId)) return;
	const content = resolveGreetingText(groupId, groupName);
	// Dynamic import: chatOutboxQueue imports chatGroups, so a static import here
	// would close an import cycle (and load the outbox stack when the switch is off).
	const { enqueueTextMessage } = await import('$lib/services/chatOutboxQueue');
	enqueueTextMessage({ groupId, content });
}
