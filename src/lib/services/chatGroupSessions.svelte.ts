import type { ClientState } from 'ts-mls';

import {
	ingestChatGroupMessages,
	type StoredChatMessage,
	type StoredChatSyncIssue
} from '$lib/services/chatGroupMessages.svelte';
import {
	type GroupIngestionOutcome,
	type GroupPendingEpochStore,
	hasPendingEpochOperation,
	reconcilePendingEpochOperations
} from '$lib/services/chatGroupProtocol';
import type { cordnClient } from '$lib/services/coordinatorClient';
import {
	getCordnGroupMetadataExtension,
	type CordnGroupMetadata
} from '$lib/services/chatMlsUtils';
import { noteStateFingerprint } from '$lib/services/multiDevice';
import { deriveGroupStateFacts, type GroupStateFacts } from '$lib/services/chatAdminPolicy';
import type { GroupMetadataInput } from '$lib/services/chatGroupLifecycle.svelte';

export interface PersistedChatGroupLike {
	id: string;
	stateBase64: string;
	metadata?: CordnGroupMetadata;
	stateFacts?: GroupStateFacts;
	lastCursor: number;
	fetchCursor: number;
	messages: StoredChatMessage[];
	syncIssues: StoredChatSyncIssue[];
	status?: 'active' | 'removed' | 'poisoned';
	removedAtCursor?: number;
	poisonedAtCursor?: number;
	/** Last skipped sibling Commit (spec §10 step 1 fork evidence). */
	skippedSiblingCommit?: { epoch: string; cursor: number };
	/** Missed-update evidence (staircase StaleEpochTest): a sealed payload that
	 *  would not open. Commits staged from that view split the group; sends are
	 *  held once the run proves the device is behind. Cleared by any message
	 *  that decrypts at the current epoch. */
	staleMark?: { cursor: number; unopenableCount: number };
	/** Newest cursor opened from another member at the current epoch. */
	lineCursor?: number;
	/** Earliest cursor whose sealed payload never opened here. */
	firstUnopenedCursor?: number;
	/** Retained per-epoch payload keys (epoch → base64 key): a lagging sender
	 *  seals under an epoch we already left. */
	formerPayloadKeys?: Record<string, string>;
	/** Healed floor for unopenable evidence (see GroupMessageIngestionTarget). */
	healedCursor?: number;
	branch?: { kind: 'live' | 'dead'; sinceEpoch: string };
	epochFingerprints?: Record<string, string>;
}

export interface WorkingChatGroupSession {
	/** Group id (StoredChatGroup); optional for bare test sessions. */
	id?: string;
	state: ClientState;
	metadata?: CordnGroupMetadata;
	lastCursor: number;
	fetchCursor: number;
	messages: StoredChatMessage[];
	syncIssues: StoredChatSyncIssue[];
	status?: 'active' | 'removed' | 'poisoned';
	removedAtCursor?: number;
	poisonedAtCursor?: number;
	/** Written by ingestion's sibling-skip hook (spec §10 step 1). */
	skippedSiblingCommit?: { epoch: string; cursor: number };
	/** Updated by ingestion's unseal-failure hook; cleared on a current-epoch
	 *  decrypt (see PersistedChatGroupLike). */
	staleMark?: { cursor: number; unopenableCount: number };
	/** Line and unopened-frontier evidence (see PersistedChatGroupLike). */
	lineCursor?: number;
	firstUnopenedCursor?: number;
	/** Retained per-epoch payload keys (see PersistedChatGroupLike). */
	formerPayloadKeys?: Record<string, string>;
	/** Healed floor for unopenable evidence (see GroupMessageIngestionTarget). */
	healedCursor?: number;
	branch?: { kind: 'live' | 'dead'; sinceEpoch: string };
}

export function createWorkingChatGroupSession(
	group: PersistedChatGroupLike,
	state: ClientState
): WorkingChatGroupSession {
	return {
		id: group.id,
		state,
		metadata: group.metadata,
		lastCursor: group.lastCursor,
		fetchCursor: group.fetchCursor,
		messages: [...group.messages],
		syncIssues: [...group.syncIssues],
		status: group.status,
		removedAtCursor: group.removedAtCursor,
		poisonedAtCursor: group.poisonedAtCursor,
		staleMark: group.staleMark,
		lineCursor: group.lineCursor,
		firstUnopenedCursor: group.firstUnopenedCursor,
		formerPayloadKeys: group.formerPayloadKeys,
		healedCursor: group.healedCursor,
		branch: group.branch
	};
}

export async function syncChatGroupMessages(params: {
	group: PersistedChatGroupLike;
	workingGroup: WorkingChatGroupSession;
	messages: Array<{
		cursor: number;
		createdAt: number;
		opaqueMessageBase64: string;
	}>;
	pendingEpochOperations: GroupPendingEpochStore;
	coordinatorClient: Pick<cordnClient, 'StoreWelcome'>;
	localStablePubkey?: string;
	mdActive?: boolean;
}): Promise<{
	workingGroup: WorkingChatGroupSession;
	received: StoredChatMessage[];
	issues: StoredChatSyncIssue[];
	ingestion: GroupIngestionOutcome;
}> {
	const sync = await ingestChatGroupMessages({
		group: params.workingGroup,
		messages: params.messages,
		hasPendingEpochOperation: (opaqueMessageBase64) =>
			hasPendingEpochOperation(params.pendingEpochOperations, params.group.id, opaqueMessageBase64),
		localStablePubkey: params.localStablePubkey,
		mdActive: params.mdActive
	});

	try {
		await reconcilePendingEpochOperations({
			store: params.pendingEpochOperations,
			groupId: params.group.id,
			client: params.coordinatorClient,
			ingestion: sync
		});
	} catch (error) {
		// Finalization is retry-on-next-sync: a failing StoreWelcome (stale key
		// package, rate limit) must NOT abort the sync — the batch would never
		// persist, fetchCursor would never advance, and one permanently-rejected
		// welcome would wedge the group's entire ingestion. Ops stay pending by
		// design (finalize drops them only on success).
		console.error('[chat-groups] pending epoch op reconcile failed', {
			groupId: params.group.id,
			error
		});
	}

	// Multi-device re-publish on an own-Commit is NOT fired here. It is fired
	// unconditionally at the end of `runOutboundGroupOperation` (the chokepoint
	// invite/remove/metadata route through) — see chatGroups.svelte.ts. Firing it
	// here was contingent on detecting the self-echo
	// (`appliedPendingCommitMessages.size > 0`), which is fragile: the pending-op
	// marker is an in-memory Map lost on reload, and the self-echo needs the watch
	// to be running. The read-path divergence diff (§10.5) is the backstop.

	return {
		workingGroup: params.workingGroup,
		received: sync.received,
		issues: sync.issues,
		ingestion: sync
	};
}

/** Presentation metadata read from this exact state's extension, never a stale session copy. */
function stateMetadataInput(state: ClientState): GroupMetadataInput | undefined {
	try {
		const metadata = getCordnGroupMetadataExtension(state);
		if (!metadata) return undefined;
		return {
			name: metadata.name,
			description: metadata.description,
			icon: metadata.icon,
			imageUrl: metadata.imageUrl,
			adminPubkeys: metadata.adminPubkeys
		};
	} catch {
		return undefined;
	}
}

export function buildPersistedChatGroup<TGroup extends PersistedChatGroupLike>(params: {
	group: TGroup;
	workingGroup: WorkingChatGroupSession;
	encodeState: (state: ClientState) => string;
	metadata?: CordnGroupMetadata;
}): TGroup {
	return {
		...params.group,
		stateBase64: params.encodeState(params.workingGroup.state),
		stateFacts: deriveGroupStateFacts(params.workingGroup.state),
		metadata:
			stateMetadataInput(params.workingGroup.state) ??
			params.metadata ??
			params.workingGroup.metadata ??
			params.group.metadata,
		lastCursor: params.workingGroup.lastCursor,
		fetchCursor: params.workingGroup.fetchCursor,
		messages: params.workingGroup.messages,
		syncIssues: params.workingGroup.syncIssues.slice(-50),
		status: params.workingGroup.status,
		removedAtCursor: params.workingGroup.removedAtCursor,
		poisonedAtCursor: params.workingGroup.poisonedAtCursor,
		// Carried straight (unlike skippedSiblingCommit's no-skip-keeps rule): a
		// current-epoch decrypt CLEARS the mark by writing undefined, and that
		// clear must survive the persist.
		staleMark: params.workingGroup.staleMark,
		lineCursor: params.workingGroup.lineCursor,
		firstUnopenedCursor: params.workingGroup.firstUnopenedCursor,
		formerPayloadKeys: params.workingGroup.formerPayloadKeys ?? params.group.formerPayloadKeys,
		healedCursor: params.workingGroup.healedCursor ?? params.group.healedCursor,
		// Fork evidence written by ingestion's sibling-skip hook (spec §10 step
		// 1) — a fresh skip replaces, no skip keeps the previous one (cleared on
		// document adoption).
		skippedSiblingCommit:
			params.workingGroup.skippedSiblingCommit ?? params.group.skippedSiblingCommit,
		branch: params.workingGroup.branch,
		epochFingerprints: noteStateFingerprint(
			params.group.epochFingerprints,
			params.workingGroup.state
		)
	};
}
