import { mount, unmount, flushSync } from 'svelte';
import { afterEach, expect, test } from 'vitest';
import Harness from './ChatReactionPicker.test-harness.svelte';
import { QUICK_REACTIONS } from './reactionPicker.svelte';

afterEach(() => {
	document.body.innerHTML = '';
});

async function mountPicker(collapsible: boolean, onReact = (_reaction: string) => {}) {
	const target = document.createElement('div');
	document.body.append(target);
	const component = mount(Harness, { target, props: { collapsible, onReact } });
	flushSync();
	target.querySelector<HTMLButtonElement>('button')!.click();
	flushSync();
	return { target, component };
}

function menu() {
	return document.querySelector<HTMLElement>('[data-slot="dropdown-menu-content"]');
}

test('collapsible picker starts as a single scrollable row with an expand button', async () => {
	const { component } = await mountPicker(true);
	expect(component.getOpen()).toBe(true);
	const row = menu()!.querySelector<HTMLElement>('[aria-label="Quick reactions"]')!;
	expect(row.className).toContain('overflow-x-auto');
	for (const reaction of QUICK_REACTIONS) {
		expect(row.textContent).toContain(reaction);
	}
	expect(menu()!.querySelector('[aria-label="More reactions"]')).not.toBeNull();
	expect(menu()!.querySelector('[aria-label="Custom reaction"]')).toBeNull();
	await unmount(component);
});

test('expanding reveals custom reactions without closing the menu', async () => {
	const { component } = await mountPicker(true);
	menu()!.querySelector<HTMLButtonElement>('[aria-label="More reactions"]')!.click();
	flushSync();
	expect(component.getOpen()).toBe(true);
	expect(menu()!.querySelector('[aria-label="More reactions"]')).toBeNull();
	expect(menu()!.querySelector('[aria-label="Quick reactions"]')!.className).toContain(
		'grid-cols-6'
	);
	expect(menu()!.querySelector('[aria-label="Custom reaction"]')).not.toBeNull();
	await unmount(component);
});

test('non-collapsible picker renders the full picker immediately', async () => {
	const { component } = await mountPicker(false);
	expect(menu()!.querySelector('[aria-label="More reactions"]')).toBeNull();
	expect(menu()!.querySelector('[aria-label="Custom reaction"]')).not.toBeNull();
	await unmount(component);
});
