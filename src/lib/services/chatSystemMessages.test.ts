import { describe, expect, test } from 'vitest';
import { defaultProposalTypes, type ClientState, type ProposalWithSender } from 'ts-mls';
import {
	createSystemMessagesFromCommitProposals,
	createSystemMessagesFromStateChange,
	type StoredChatMessage
} from './chatGroupMessages.svelte';

const ALICE = '11'.repeat(32);
const BOB = '22'.repeat(32);
const CAROL = '33'.repeat(32);
const DAVE = '44'.repeat(32);
const COMMITTER = '55'.repeat(32);

/** Minimal ClientState shape consumed by listGroupMembers + epoch check. */
function stateWithLeafPubkeys(epoch: bigint, leafPubkeys: Array<string | undefined>): ClientState {
	const ratchetTree: unknown[] = [];
	leafPubkeys.forEach((pk, leafIndex) => {
		ratchetTree[leafIndex * 2] = pk
			? {
					nodeType: 1,
					leaf: {
						credential: { credentialType: 1, identity: new TextEncoder().encode(pk) }
					}
				}
			: undefined;
		ratchetTree[leafIndex * 2 + 1] = undefined;
	});
	return {
		groupContext: { epoch, groupId: new TextEncoder().encode('group-id') },
		ratchetTree,
		groupActiveState: { kind: 'active' }
	} as unknown as ClientState;
}

function addProposal(pk: string, leafHint: number): ProposalWithSender {
	return {
		proposal: {
			proposalType: defaultProposalTypes.add,
			add: {
				keyPackage: {
					leafNode: {
						credential: { credentialType: 1, identity: new TextEncoder().encode(pk) },
						encryptionKey: new Uint8Array([leafHint + 1])
					}
				}
			}
		},
		senderLeafIndex: 0
	} as unknown as ProposalWithSender;
}

function removeProposal(removedLeafIndex: number): ProposalWithSender {
	return {
		proposal: {
			proposalType: defaultProposalTypes.remove,
			remove: { removed: removedLeafIndex }
		},
		senderLeafIndex: 0
	} as unknown as ProposalWithSender;
}

function summarize(rows: StoredChatMessage[]) {
	return rows
		.map((row) => ({ id: row.id, content: row.content }))
		.sort((a, b) => a.id.localeCompare(b.id));
}

describe('member-readded system message parity (Staircase format)', () => {
	test('one-commit self-replace yields one member-readded row, identical across committer, bystander and sibling-skip', () => {
		const oldState = stateWithLeafPubkeys(5n, [ALICE, BOB]);
		// Replace re-adds BOB into the same leaf slot 1 with a new key package:
		// pubkey set is unchanged and epoch advances by one.
		const newState = stateWithLeafPubkeys(6n, [ALICE, BOB]);
		const proposals = [removeProposal(1), addProposal(BOB, 99)];

		const bystander = createSystemMessagesFromStateChange({
			cursor: 42,
			createdAt: 1_000,
			oldState,
			newState,
			committerPubkey: COMMITTER,
			proposals
		});
		const committer = createSystemMessagesFromStateChange({
			cursor: 42,
			createdAt: 1_000,
			oldState,
			newState,
			committerPubkey: COMMITTER,
			readdedTargets: [BOB]
		});
		const siblingSkip = createSystemMessagesFromCommitProposals({
			cursor: 42,
			createdAt: 1_000,
			oldState,
			proposals,
			committerPubkey: COMMITTER
		});

		expect(bystander).toHaveLength(1);
		expect(bystander[0].id).toBe(`system:42:member-readded:${BOB}`);
		expect(JSON.parse(bystander[0].content)).toEqual({
			systemKind: 'member-readded',
			committer: COMMITTER,
			target: BOB
		});
		expect(summarize(committer)).toEqual(summarize(bystander));
		expect(summarize(siblingSkip)).toEqual(summarize(bystander));
	});

	test('mixed commit separates newcomer adds, real removals and re-adds consistently', () => {
		// Leaves: 0 ALICE, 1 BOB (replaced), 2 CAROL (new), 3 DAVE (removed)
		const oldState = stateWithLeafPubkeys(5n, [ALICE, BOB, undefined, DAVE]);
		const newState = stateWithLeafPubkeys(6n, [ALICE, BOB, CAROL, undefined]);
		const proposals = [
			removeProposal(1),
			addProposal(BOB, 99),
			addProposal(CAROL, 98),
			removeProposal(3)
		];

		const bystander = createSystemMessagesFromStateChange({
			cursor: 50,
			createdAt: 2_000,
			oldState,
			newState,
			committerPubkey: COMMITTER,
			proposals
		});
		const committer = createSystemMessagesFromStateChange({
			cursor: 50,
			createdAt: 2_000,
			oldState,
			newState,
			committerPubkey: COMMITTER,
			readdedTargets: [BOB]
		});
		const siblingSkip = createSystemMessagesFromCommitProposals({
			cursor: 50,
			createdAt: 2_000,
			oldState,
			proposals,
			committerPubkey: COMMITTER
		});

		expect(summarize(committer)).toEqual(summarize(bystander));
		expect(summarize(siblingSkip)).toEqual(summarize(bystander));
		const kinds = bystander
			.map((m) => {
				const parsed = JSON.parse(m.content) as { systemKind: string; target: string };
				return { systemKind: parsed.systemKind, target: parsed.target };
			})
			.sort((a, b) => a.target.localeCompare(b.target));
		expect(kinds).toEqual([
			{ systemKind: 'member-readded', target: BOB },
			{ systemKind: 'member-added', target: CAROL },
			{ systemKind: 'member-removed', target: DAVE }
		]);
	});

	test('a pure key-rotation commit still emits the group-keys change row', () => {
		const oldState = stateWithLeafPubkeys(5n, [ALICE, BOB]);
		const newState = stateWithLeafPubkeys(6n, [ALICE, BOB]);

		const rows = createSystemMessagesFromStateChange({
			cursor: 51,
			createdAt: 2_100,
			oldState,
			newState,
			committerPubkey: COMMITTER,
			proposals: []
		});

		expect(rows).toHaveLength(1);
		expect(JSON.parse(rows[0].content)).toMatchObject({
			systemKind: 'metadata-changed',
			detail: 'the group keys'
		});
	});
});
