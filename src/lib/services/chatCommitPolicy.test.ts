import { describe, expect, test } from 'vitest';
import {
	defaultCredentialTypes,
	defaultProposalTypes,
	nodeTypes,
	type ClientState,
	type Credential,
	type LeafIndex,
	type ProposalWithSender,
	type RatchetTree
} from 'ts-mls';

import {
	assertCommitCredentialContinuity,
	assertMlsIncomingPolicy,
	CREDENTIAL_CONTINUITY_DETAIL,
	credentialsIdentical,
	EXTERNAL_COMMIT_DETAIL,
	isNonFatalCommitSkipError,
	MlsPolicyRejectionError
} from '$lib/services/chatCommitPolicy';

const ALICE = new TextEncoder().encode('a'.repeat(64));
const BOB = new TextEncoder().encode('b'.repeat(64));

function basic(identity: Uint8Array): Credential {
	return { credentialType: defaultCredentialTypes.basic, identity };
}

function treeWithLeaves(identities: Uint8Array[]): RatchetTree {
	const tree: RatchetTree = [];
	identities.forEach((identity, index) => {
		tree[2 * index] = {
			nodeType: nodeTypes.leaf,
			leaf: {
				credential: basic(identity),
				signaturePublicKey: new Uint8Array(32).fill(index + 1),
				hpkePublicKey: new Uint8Array(32).fill(index + 2),
				capabilities: {
					versions: [1],
					cipherSuites: [],
					extensions: [],
					proposals: [],
					credentials: []
				},
				extensions: []
			} as never
		};
	});
	return tree;
}

function preStateWith(...identities: Uint8Array[]): ClientState {
	return { ratchetTree: treeWithLeaves(identities) } as unknown as ClientState;
}

function updateProposal(
	senderLeafIndex: number | undefined,
	identity: Uint8Array
): {
	kind: 'proposal';
	proposal: ProposalWithSender;
} {
	return {
		kind: 'proposal',
		proposal: {
			senderLeafIndex,
			proposal: {
				proposalType: defaultProposalTypes.update,
				update: { leafNode: { credential: basic(identity) } }
			} as never
		}
	};
}

function externalInitProposal(): ProposalWithSender {
	return {
		senderLeafIndex: 1,
		proposal: {
			proposalType: defaultProposalTypes.external_init,
			externalInit: { kemOutput: new Uint8Array(32) }
		}
	};
}

describe('chatCommitPolicy (Cordn spec PR #26 §2.3–2.4)', () => {
	test('refuses member commits with undefined sender, ExternalInit commits, and standalone ExternalInit', () => {
		const state = preStateWith(ALICE, BOB);
		expect(() =>
			assertMlsIncomingPolicy({ kind: 'commit', senderLeafIndex: undefined, proposals: [] }, state)
		).toThrow(EXTERNAL_COMMIT_DETAIL);
		expect(() =>
			assertMlsIncomingPolicy(
				{ kind: 'commit', senderLeafIndex: 0 as LeafIndex, proposals: [externalInitProposal()] },
				state
			)
		).toThrow(/ExternalInit/);
		expect(() =>
			assertMlsIncomingPolicy({ kind: 'proposal', proposal: externalInitProposal() }, state)
		).toThrow(/ExternalInit/);
	});

	test('checks Update proposals against exact pre-commit credential bytes (no trim/case normalization)', () => {
		const state = preStateWith(ALICE, BOB);
		// Unchanged credential is fine, whether standalone or inside a commit.
		expect(() => assertMlsIncomingPolicy(updateProposal(1, BOB), state)).not.toThrow();
		expect(() =>
			assertMlsIncomingPolicy(
				{
					kind: 'commit',
					senderLeafIndex: 0 as LeafIndex,
					proposals: [{ proposal: updateProposal(1, BOB).proposal.proposal, senderLeafIndex: 1 }]
				},
				state
			)
		).not.toThrow();

		// Different identity and same-normalized-identity (case/space) both fail.
		for (const badIdentity of [
			ALICE,
			new TextEncoder().encode('B'.repeat(64)),
			new TextEncoder().encode(` ${new TextDecoder().decode(BOB)}`)
		]) {
			expect(() => assertMlsIncomingPolicy(updateProposal(1, badIdentity), state)).toThrow(
				CREDENTIAL_CONTINUITY_DETAIL
			);
			expect(() =>
				assertMlsIncomingPolicy(
					{
						kind: 'commit',
						senderLeafIndex: 0 as LeafIndex,
						proposals: [
							{ proposal: updateProposal(1, badIdentity).proposal.proposal, senderLeafIndex: 1 }
						]
					},
					state
				)
			).toThrow(CREDENTIAL_CONTINUITY_DETAIL);
		}
	});

	test('post-commit continuity checks only committer + Update targets, never Add-refilled slots', () => {
		const pre = treeWithLeaves([ALICE, BOB, new TextEncoder().encode('c'.repeat(64))]);
		// Slot 2 was Removed and refilled by an Add for BOB; slot 0 (committer) unchanged.
		const postSlotRefilled = treeWithLeaves([ALICE, BOB, BOB]);
		expect(() => assertCommitCredentialContinuity(pre, postSlotRefilled, [0])).not.toThrow();

		// Changing the committer's slot or an Update target slot is refused.
		const postCommitReplaced = treeWithLeaves([BOB, BOB, new TextEncoder().encode('c'.repeat(64))]);
		expect(() => assertCommitCredentialContinuity(pre, postCommitReplaced, [0, 1])).toThrow(
			CREDENTIAL_CONTINUITY_DETAIL
		);
	});

	test('credentialsIdentical covers credential types and byte arrays', () => {
		expect(credentialsIdentical(basic(ALICE), basic(ALICE))).toBe(true);
		expect(credentialsIdentical(basic(ALICE), basic(BOB))).toBe(false);
		expect(
			credentialsIdentical(basic(ALICE), { credentialType: 42, data: ALICE.slice() } as Credential)
		).toBe(false);
	});

	test('isNonFatalCommitSkipError matches policy errors and exact pre-callback refusal strings', () => {
		expect(isNonFatalCommitSkipError(new MlsPolicyRejectionError('policy'))).toBe(true);
		for (const detail of [
			'Could not find proposal with supplied reference',
			'Commit cannot contain an update proposal sent by committer',
			'Cannot contain more than one external_init proposal',
			'Cannot contain more than one remove proposal',
			'Invalid proposals'
		]) {
			expect(isNonFatalCommitSkipError(new Error(detail))).toBe(true);
		}
		expect(isNonFatalCommitSkipError(new Error('Could not verify confirmation tag'))).toBe(false);
	});
});
