import { defaultProposalTypes, type ClientState, type IncomingMessageCallback } from 'ts-mls';

import type { CordnGroupMetadata } from '$lib/services/chatMlsUtils';
import { normalizePubKey, safeNormalizePubKey } from '$lib/utils';

export class UnauthorizedGroupAdminActionError extends Error {
	constructor(groupId: string) {
		super(`Current session is not authorized to perform admin actions in group: ${groupId}`);
		this.name = 'UnauthorizedGroupAdminActionError';
	}
}

function decodeCredentialIdentity(identity: Uint8Array): string {
	return new TextDecoder().decode(identity);
}

export function listGroupMembers(
	state: ClientState
): Array<{ leafIndex: number; stablePubkey: string }> {
	const leaves = state.ratchetTree as
		| Array<
				| {
						nodeType?: number;
						leaf?: {
							credential?: {
								identity?: Uint8Array;
							};
						};
				  }
				| undefined
		  >
		| undefined;

	if (!leaves) return [];

	const members: Array<{ leafIndex: number; stablePubkey: string }> = [];
	for (let index = 0; index < leaves.length; index += 1) {
		if (leaves[index]?.nodeType !== 1) {
			continue;
		}

		const leaf = leaves[index]?.leaf;
		if (!leaf?.credential || !('identity' in leaf.credential) || !leaf.credential.identity) {
			continue;
		}

		// Credential identities are peer-controlled bytes: safe-normalize at this
		// single source so every consumer (UI deriveds, system-message synthesis,
		// admin checks) sees valid lowercase hex or skips the member entirely,
		// instead of throwing out of a render or ingestion path.
		const stablePubkey = safeNormalizePubKey(decodeCredentialIdentity(leaf.credential.identity));
		if (!stablePubkey) {
			continue;
		}

		members.push({
			leafIndex: index / 2,
			stablePubkey
		});
	}

	return members;
}

export interface GroupStateFacts {
	members: Array<{ leafIndex: number; stablePubkey: string }>;
	removed: boolean;
	gid: string;
	epoch: string;
}

const groupIdTextDecoder = new TextDecoder();

/** Tiny list/boot facts derived from an already-decoded MLS state. */
export function deriveGroupStateFacts(state: ClientState): GroupStateFacts {
	return {
		members: listGroupMembers(state),
		removed: state.groupActiveState?.kind === 'removedFromGroup',
		gid: groupIdTextDecoder.decode(state.groupContext.groupId),
		epoch: state.groupContext.epoch.toString()
	};
}

export function getGroupAdminPubkeys(metadata?: CordnGroupMetadata): string[] {
	return (metadata?.adminPubkeys ?? [])
		.map(safeNormalizePubKey)
		.filter((pubkey): pubkey is string => Boolean(pubkey));
}

export function isEgalitarianGroup(metadata?: CordnGroupMetadata): boolean {
	return getGroupAdminPubkeys(metadata).length === 0;
}

export function isGroupAdmin(params: {
	metadata?: CordnGroupMetadata;
	stablePubkey: string;
}): boolean {
	const stablePubkey = normalizePubKey(params.stablePubkey);
	const admins = getGroupAdminPubkeys(params.metadata);
	return admins.length === 0 || admins.includes(stablePubkey);
}

export function assertCanAdministerGroup(params: {
	groupId: string;
	metadata?: CordnGroupMetadata;
	stablePubkey: string;
}): void {
	if (!isGroupAdmin({ metadata: params.metadata, stablePubkey: params.stablePubkey })) {
		throw new UnauthorizedGroupAdminActionError(params.groupId);
	}
}

function isAdminProposalType(proposalType: number): boolean {
	return (
		proposalType === defaultProposalTypes.add ||
		proposalType === defaultProposalTypes.remove ||
		proposalType === defaultProposalTypes.group_context_extensions
	);
}

export function commitRequiresAdmin(incoming: {
	proposals: Array<{ proposal: { proposalType: number } }>;
}): boolean {
	return incoming.proposals.some(({ proposal }) => isAdminProposalType(proposal.proposalType));
}

export function proposalRequiresAdmin(incoming: {
	proposal: { proposal: { proposalType: number } };
}): boolean {
	return isAdminProposalType(incoming.proposal.proposal.proposalType);
}

export function createAdminAuthorizationCallback(params: {
	state: ClientState;
	metadata?: CordnGroupMetadata;
}): IncomingMessageCallback {
	return (incoming) => {
		const requiresAdmin =
			incoming.kind === 'commit' ? commitRequiresAdmin(incoming) : proposalRequiresAdmin(incoming);

		if (!requiresAdmin) return 'accept';

		const senderLeafIndex =
			incoming.kind === 'commit' ? incoming.senderLeafIndex : incoming.proposal.senderLeafIndex;

		if (senderLeafIndex === undefined) return 'reject';

		const sender = listGroupMembers(params.state).find(
			(member) => member.leafIndex === senderLeafIndex
		);
		if (!sender) return 'reject';

		return isGroupAdmin({ metadata: params.metadata, stablePubkey: sender.stablePubkey })
			? 'accept'
			: 'reject';
	};
}

export function createUnauthorizedAdminRejectionDetail(params: { groupId: string }): string {
	return `Rejected unauthorized admin action in group ${params.groupId}`;
}
