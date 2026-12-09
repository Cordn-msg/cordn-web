import { describe, expect, it } from 'vitest';
import { mergeMemberOptions, retainSelectedMemberOptions } from './groupMemberSelection';

const alice = { pubkey: 'alice', description: 'Alice' };
const bob = { pubkey: 'bob', description: 'Bob' };

describe('group member selection', () => {
	it('keeps a selected person when a later search returns someone else', () => {
		const retained = retainSelectedMemberOptions([alice], ['alice'], {});
		const next = retainSelectedMemberOptions([bob], ['alice'], retained);

		expect(next).toEqual({ alice });
		expect(mergeMemberOptions([bob], next)).toEqual([bob, alice]);
	});

	it('drops a person once they are deselected', () => {
		const retained = retainSelectedMemberOptions([alice], [], { alice });

		expect(retained).toEqual({});
		expect(mergeMemberOptions([bob], retained)).toEqual([bob]);
	});
});
