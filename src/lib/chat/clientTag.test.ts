import { describe, expect, it } from 'vitest';
import { cordnClientTag, findClientInfo, stampClientTag } from './clientTag';
import { getMessageReactionReference, getMessageThreadReference } from './references';

describe('cordnClientTag', () => {
	it('names cordn-web and its version and nothing else', () => {
		expect(cordnClientTag('0.8.0')).toEqual(['client', 'cordn-web', '0.8.0']);
		expect(cordnClientTag(' 0.8.0\n')).toEqual(['client', 'cordn-web', '0.8.0']);
	});

	it('sends the name alone when the host has no version string', () => {
		expect(cordnClientTag(undefined)).toEqual(['client', 'cordn-web']);
		expect(cordnClientTag('   ')).toEqual(['client', 'cordn-web']);
	});
});

describe('stampClientTag', () => {
	const tag = cordnClientTag('0.8.0');

	it('keeps exactly one client tag, at the end, from the current sender', () => {
		const carried = [
			['p', 'bb'.repeat(32)],
			['client', 'cordn-web', '9.9'],
			['client', 'staircase', '0.1.1']
		];
		expect(stampClientTag(carried, tag)).toEqual([['p', 'bb'.repeat(32)], tag]);
		expect(stampClientTag([], tag)).toEqual([tag]);
	});

	it('leaves tags untouched when opted out (tag is null)', () => {
		const tags = [['p', 'bb'.repeat(32)]];
		expect(stampClientTag(tags, null)).toBe(tags);
	});
});

describe('findClientInfo', () => {
	it('finds the client tags name and formats its label like Staircase', () => {
		const tag = cordnClientTag('0.8.0');
		expect(findClientInfo([['p', 'bb'.repeat(32)], tag])).toEqual({
			name: 'cordn-web',
			version: '0.8.0',
			label: 'cordn-web 0.8.0'
		});
		expect(findClientInfo([['client', 'staircase', '0.1.67']])?.label).toBe('Staircase 0.1.67');
		expect(findClientInfo([['client', 'staircase']])?.label).toBe('Staircase');
		expect(findClientInfo([['client', 'other-app', '1.2']])?.label).toBe('other-app 1.2');
	});

	it('returns null where tags name no usable client', () => {
		expect(findClientInfo(undefined)).toBeNull();
		expect(findClientInfo([])).toBeNull();
		expect(findClientInfo([['p', 'bb'.repeat(32)]])).toBeNull();
		expect(findClientInfo([['client']])).toBeNull();
		expect(findClientInfo([['client', '  ']])).toBeNull();
	});

	it('keeps another member strings on one short line', () => {
		const info = findClientInfo([
			['client', 'evil\nclient\u0000\tx', `${'9'.repeat(45)}${'8'.repeat(500)}`]
		]);
		expect(info?.name).toBe('evilclientx');
		expect(info?.version).toHaveLength(40);
	});

	it('never collides with tags other readers look up by name', () => {
		const pk = 'a'.repeat(32);
		const stamped = stampClientTag(
			[
				['E', 'r1', '', pk],
				['K', '9'],
				['e', 'r1', '', pk],
				['k', '9']
			],
			cordnClientTag('0.8.0')
		);
		expect(getMessageThreadReference(stamped)?.rootId).toBe('r1');
		const reactionTags = stampClientTag(
			[
				['e', 'r1', '', pk],
				['p', pk],
				['k', '9']
			],
			cordnClientTag('0.8.0')
		);
		expect(getMessageReactionReference(7, '👍', reactionTags)).toMatchObject({
			targetId: 'r1',
			reaction: '👍'
		});
	});
});
