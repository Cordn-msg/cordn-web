import { beforeEach, describe, expect, test, vi } from 'vitest';

const h = vi.hoisted(() => ({
	enqueued: [] as Array<{ groupId: string; content: string }>
}));

vi.mock('$app/environment', () => ({ browser: true }));

vi.mock('$lib/services/chatOutboxQueue', () => ({
	enqueueTextMessage: (input: { groupId: string; content: string }) => void h.enqueued.push(input)
}));

const storage = new Map<string, string>();

type GreetModule = typeof import('./chatGreet.svelte');
let greet: GreetModule;

const ADMIN = 'ee'.repeat(32);
const GROUP = 'group-1';

beforeEach(async () => {
	storage.clear();
	h.enqueued = [];
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => storage.get(key) ?? null,
		setItem: (key: string, value: string) => void storage.set(key, value),
		removeItem: (key: string) => void storage.delete(key)
	});
	vi.resetModules();
	greet = await import('./chatGreet.svelte');
	greet.loadChatGreetForOwner(ADMIN);
});

describe('chatGreet', () => {
	test('defaults off and sends nothing when off', async () => {
		expect(greet.isGreetEnabled(GROUP)).toBe(false);
		await greet.greetNewMembers(GROUP, 'Ranch');
		expect(h.enqueued).toEqual([]);
	});

	test('sends the default naming the group once', async () => {
		greet.setGreetEnabled(GROUP, true);
		await greet.greetNewMembers(GROUP, 'Ranch');
		expect(h.enqueued).toEqual([
			{
				groupId: GROUP,
				content:
					'Welcome to Ranch! You cannot see anything posted before you arrived. Go ahead and introduce yourself. 👋'
			}
		]);
	});

	test('uses the custom text when set, capped at 500 chars, blank resets to default', async () => {
		greet.setGreetEnabled(GROUP, true);
		greet.setGreetText(GROUP, '  Howdy, partner.  ');
		expect(greet.resolveGreetingText(GROUP, 'Ranch')).toBe('Howdy, partner.');
		await greet.greetNewMembers(GROUP, 'Ranch');
		expect(h.enqueued[0]?.content).toBe('Howdy, partner.');

		greet.setGreetText(GROUP, 'x'.repeat(600));
		expect(greet.getGreetCustomText(GROUP)).toHaveLength(greet.MAX_GREETING_LENGTH);

		greet.setGreetText(GROUP, '   ');
		expect(greet.getGreetCustomText(GROUP)).toBe('');
		expect(greet.resolveGreetingText(GROUP, 'Ranch')).toBe(greet.defaultGreetingText('Ranch'));
	});

	test('falls back to "this group" when the group has no name', () => {
		greet.setGreetEnabled(GROUP, true);
		expect(greet.resolveGreetingText(GROUP, '')).toContain('Welcome to this group!');
	});

	test('persists per owner and clears on delete', () => {
		greet.setGreetEnabled(GROUP, true);
		greet.setGreetText(GROUP, 'Hi there');
		greet.loadChatGreetForOwner(ADMIN);
		expect(greet.isGreetEnabled(GROUP)).toBe(true);
		expect(greet.getGreetCustomText(GROUP)).toBe('Hi there');

		greet.deleteChatGreetForOwner(ADMIN);
		expect(greet.isGreetEnabled(GROUP)).toBe(false);
		expect(storage.has(`cordn-chat-greet:${ADMIN}`)).toBe(false);
		expect(storage.has(`cordn-chat-folder-doc:${ADMIN}`)).toBe(false);
	});
});
