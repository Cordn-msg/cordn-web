import {
	defaultProposalTypes,
	getCredentialFromLeafIndex,
	isDefaultProposal,
	type ClientState,
	type Credential,
	type IncomingMessageCallback,
	type LeafIndex,
	type RatchetTree
} from 'ts-mls';

import { errorMessage } from '$lib/utils';

/** Cordn spec PR #26 §2.3–2.4: refusals keep MLS state/epoch and advance the cursor. */
export class MlsPolicyRejectionError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'MlsPolicyRejectionError';
	}
}

export const CREDENTIAL_CONTINUITY_DETAIL =
	'MLS commit refused: leaf credential identity changed (credential continuity)';
export const EXTERNAL_COMMIT_DETAIL = 'MLS commit refused: external MLS commits are not accepted';

type IncomingMessage = Parameters<IncomingMessageCallback>[0];

function leafCredential(tree: RatchetTree, leafIndex: number | undefined): Credential | undefined {
	if (leafIndex === undefined || !Number.isInteger(leafIndex) || leafIndex < 0) return undefined;
	try {
		return getCredentialFromLeafIndex(tree, leafIndex as LeafIndex);
	} catch {
		return undefined;
	}
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	for (let index = 0; index < a.length; index += 1) {
		if (a[index] !== b[index]) return false;
	}
	return true;
}

/** §2.3: exact credentialType and exact identity bytes — never §2.1 trim/lowercase. */
export function credentialsIdentical(a: Credential, b: Credential): boolean {
	if (a.credentialType !== b.credentialType) return false;
	if ('identity' in a && 'identity' in b) return bytesEqual(a.identity, b.identity);
	if ('data' in a && 'data' in b) return bytesEqual(a.data, b.data);
	if ('certificates' in a && 'certificates' in b) {
		return (
			a.certificates.length === b.certificates.length &&
			a.certificates.every((cert, index) => bytesEqual(cert, b.certificates[index]!))
		);
	}
	return false;
}

function assertSameLeafCredential(
	tree: RatchetTree,
	leafIndex: number | undefined,
	credential: Credential
): void {
	const current = leafCredential(tree, leafIndex);
	if (!current || !credentialsIdentical(current, credential)) {
		throw new MlsPolicyRejectionError(CREDENTIAL_CONTINUITY_DETAIL);
	}
}

/**
 * Run BEFORE delegating to the admin/sibling callback so refused external commits
 * never trigger sibling-skip bookkeeping or enter `unappliedProposals`.
 */
export function assertMlsIncomingPolicy(incoming: IncomingMessage, preState: ClientState): void {
	if (incoming.kind === 'commit') {
		if (incoming.senderLeafIndex === undefined) {
			throw new MlsPolicyRejectionError(EXTERNAL_COMMIT_DETAIL);
		}
		for (const { proposal, senderLeafIndex } of incoming.proposals ?? []) {
			if (!isDefaultProposal(proposal)) continue;
			if (proposal.proposalType === defaultProposalTypes.external_init) {
				throw new MlsPolicyRejectionError(
					'MLS commit refused: member commits must not contain ExternalInit'
				);
			}
			if (proposal.proposalType === defaultProposalTypes.update) {
				assertSameLeafCredential(
					preState.ratchetTree,
					senderLeafIndex,
					proposal.update.leafNode.credential
				);
			}
		}
		return;
	}

	const { proposal, senderLeafIndex } = incoming.proposal;
	if (!isDefaultProposal(proposal)) return;
	if (proposal.proposalType === defaultProposalTypes.external_init) {
		throw new MlsPolicyRejectionError(
			'MLS proposal refused: standalone ExternalInit is not accepted'
		);
	}
	if (proposal.proposalType === defaultProposalTypes.update) {
		assertSameLeafCredential(
			preState.ratchetTree,
			senderLeafIndex,
			proposal.update.leafNode.credential
		);
	}
}

/**
 * Post-`processMessage` check for the commit's UpdatePath leaf and Update proposal
 * target leaves. Compare ONLY these indices: a slot removed and refilled by an Add
 * in the same Commit is not a credential change (PR #26 implementation note).
 */
export function assertCommitCredentialContinuity(
	preTree: RatchetTree,
	postTree: RatchetTree,
	leafIndices: Iterable<number>
): void {
	for (const leafIndex of new Set(leafIndices)) {
		const before = leafCredential(preTree, leafIndex);
		const after = leafCredential(postTree, leafIndex);
		if (!before || !after || !credentialsIdentical(before, after)) {
			throw new MlsPolicyRejectionError(CREDENTIAL_CONTINUITY_DETAIL);
		}
	}
}

// Proposal validation and by-reference lookup run inside ts-mls BEFORE the
// callback fires, so a malformed commit (ExternalInit mix, inline Update by
// committer, or referencing a proposal we refused to store) never reaches our
// callback. Matched by exact rc15 messages to advance cursor, not wedge ingest.
const PRE_CALLBACK_REFUSAL_DETAILS = new Set([
	'Could not find proposal with supplied reference',
	'Commit cannot contain an update proposal sent by committer',
	'Cannot contain more than one external_init proposal',
	'Cannot contain more than one remove proposal',
	'Invalid proposals'
]);

export function isNonFatalCommitSkipError(error: unknown): boolean {
	return (
		error instanceof MlsPolicyRejectionError ||
		PRE_CALLBACK_REFUSAL_DETAILS.has(errorMessage(error))
	);
}
