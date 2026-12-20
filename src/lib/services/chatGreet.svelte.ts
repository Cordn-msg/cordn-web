import { browser } from '$app/environment';

/**
 * Per-group "Greet new people" switches, device-local and never synced (same
 * model as chatAutoApprove). When on, a commit from this device that adds new
 * members sends one plain chat message welcoming them, so it is the first
 * thing a newcomer can read (their fetch starts `after` the add commit, so
 * they see none of the pre-join history).
 */
const STORAGE_KEY = 'cordn-chat-greet';
export const MAX_GREETING_LENGTH = 500;

export interface GreetSettings {
	on: boolean;
	/** Custom text; empty/absent means the default naming the group. */
	text?: string;
}

type GreetMap = Record<string, GreetSettings>;

let activeStorageKey = getStorageKey();
let greetMap = $state<GreetMap>({});

function getStorageKey(ownerPubkey?: string) {
	return ownerPubkey ? `${STORAGE_KEY}:${ownerPubkey}` : STORAGE_KEY;
}

function saveMap() {
	if (!browser) return;
	localStorage.setItem(activeStorageKey, JSON.stringify(greetMap));
}

export function loadChatGreetForOwner(ownerPubkey?: string) {
	if (!browser) return;
	activeStorageKey = getStorageKey(ownerPubkey);
	try {
		const raw = localStorage.getItem(activeStorageKey);
		const parsed = raw ? (JSON.parse(raw) as Record<string, GreetSettings>) : {};
		const next: GreetMap = {};
		if (parsed && typeof parsed === 'object') {
			for (const [groupId, value] of Object.entries(parsed)) {
				if (!value || typeof value !== 'object') continue;
				next[groupId] = {
					on: value.on === true,
					text: typeof value.text === 'string' ? value.text : undefined
				};
			}
		}
		greetMap = next;
	} catch {
		greetMap = {};
	}
}

export function deleteChatGreetForOwner(ownerPubkey: string) {
	if (!browser) return;
	const storageKey = getStorageKey(ownerPubkey);
	localStorage.removeItem(storageKey);
	if (activeStorageKey === storageKey) {
		activeStorageKey = getStorageKey();
		greetMap = {};
	}
}

export function isGreetEnabled(groupId: string): boolean {
	return greetMap[groupId]?.on === true;
}

export function getGreetCustomText(groupId: string): string {
	return greetMap[groupId]?.text ?? '';
}

function update(groupId: string, patch: Partial<GreetSettings>) {
	const current = greetMap[groupId] ?? { on: false };
	const nextEntry: GreetSettings = { ...current, ...patch };
	greetMap = { ...greetMap, [groupId]: nextEntry };
	saveMap();
}

export function setGreetEnabled(groupId: string, enabled: boolean) {
	update(groupId, { on: enabled });
}

/** Empty text goes back to the default naming the group. */
export function setGreetText(groupId: string, text: string) {
	update(groupId, { text: text.trim().slice(0, MAX_GREETING_LENGTH) });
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
