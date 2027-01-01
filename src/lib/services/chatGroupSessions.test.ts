import { describe, expect, test } from 'vitest';
import type { ClientState } from 'ts-mls';
import { makeCordnGroupMetadataExtension } from './chatMlsUtils';
import { buildPersistedChatGroup, type WorkingChatGroupSession } from './chatGroupSessions.svelte';
import type { StoredChatGroup } from './chatGroups.svelte';

const OWNER = '11'.repeat(32);

function fakeState(name: string, epoch: bigint): ClientState {
	return {
		groupContext: {
			groupId: new TextEncoder().encode('gid-session-test'),
			epoch,
			treeHash: new Uint8Array([1, 2, 3]),
			confirmedTranscriptHash: new Uint8Array([4, 5, 6]),
			extensions: [
				makeCordnGroupMetadataExtension({ name, description: 'd', adminPubkeys: [OWNER] })
			]
		},
		ratchetTree: [],
		groupActiveState: { kind: 'active' }
	} as unknown as ClientState;
}

describe('buildPersistedChatGroup', () => {
	test('derives metadata and stateFacts from workingGroup.state, never stale session metadata', () => {
		const state = fakeState('FromState', 4n);
		const group = {
			id: 'gid-session-test',
			stateBase64: 'old',
			metadata: { name: 'StaleGroupMeta', description: 'old' },
			lastCursor: 0,
			fetchCursor: 0,
			messages: [],
			syncIssues: []
		} as unknown as StoredChatGroup;
		const workingGroup = {
			state,
			// Stale session metadata left over from a snapshot restore before replay.
			metadata: { version: 1, name: 'StaleSessionMeta', description: 'old', adminPubkeys: [] },
			lastCursor: 8,
			fetchCursor: 8,
			messages: [],
			syncIssues: []
		} as unknown as WorkingChatGroupSession;

		const next = buildPersistedChatGroup({
			group,
			workingGroup,
			encodeState: () => 'new-state'
		});

		expect(next.stateBase64).toBe('new-state');
		expect(next.metadata).toEqual({ name: 'FromState', description: 'd', adminPubkeys: [OWNER] });
		expect(next.stateFacts).toEqual({
			members: [],
			removed: false,
			gid: 'gid-session-test',
			epoch: '4'
		});
	});
});
