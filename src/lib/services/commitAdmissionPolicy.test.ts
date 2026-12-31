import { describe, expect, test } from 'vitest';
import {
	acceptAll,
	bytesToBase64,
	createCommit,
	createGroup,
	createGroupInfoWithExternalPub,
	createUpdateProposal,
	defaultCredentialTypes,
	encode,
	generateKeyPackage,
	joinGroupExternal,
	mlsMessageEncoder,
	nodeTypes,
	processMessage,
	unsafeTestingAuthenticationService,
	type ClientState,
	type KeyPackage,
	type PrivateKeyPackage
} from 'ts-mls';

import {
	addMembersToGroup,
	createCredential,
	createCordnMetadataCapabilities,
	createSelfUpdateCommit,
	getCordnCipherSuite,
	joinGroupFromWelcome,
	makeCordnGroupMetadataExtension,
	replaceMembersInGroup
} from '$lib/services/chatMlsUtils';
import {
	createApplicationMessageBase64,
	encodeAuthenticatedSender,
	ingestChatGroupMessages,
	probeSealedMessage,
	type GroupMessageIngestionTarget,
	type RawChatGroupMessage
} from '$lib/services/chatGroupMessages.svelte';
import {
	CREDENTIAL_CONTINUITY_DETAIL,
	EXTERNAL_COMMIT_DETAIL
} from '$lib/services/chatCommitPolicy';
import { encryptGroupPayloadBase64 } from '$lib/services/chatGroupPayloadCrypto';
import { ChatKinds } from '$lib/chat/kinds';

const ALICE = 'a'.repeat(64);
const BOB = 'b'.repeat(64);
const CAROL = 'c'.repeat(64);
const DAVE = 'd'.repeat(64);

interface Party {
	pubkey: string;
	keyPackage: KeyPackage;
	privateKeyPackage: PrivateKeyPackage;
	state: ClientState;
}

function ingestTarget(state: ClientState): GroupMessageIngestionTarget {
	return {
		state,
		metadata: { name: 'commit-policy-test' },
		lastCursor: 0,
		fetchCursor: 0,
		messages: [],
		syncIssues: []
	};
}

function findLeaf(state: ClientState, pubkey: string): number {
	for (let i = 0; i < state.ratchetTree.length; i++) {
		const node = state.ratchetTree[i];
		if (node?.nodeType !== nodeTypes.leaf) continue;
		const identity =
			'identity' in node.leaf.credential
				? new TextDecoder().decode(node.leaf.credential.identity)
				: '';
		if (identity === pubkey) return i / 2;
	}
	throw new Error(`leaf not found for ${pubkey}`);
}

function replaceOwnLeafCredentialInCopy(state: ClientState, identityHex: string): ClientState {
	const nodeIndex = 2 * state.privatePath.leafIndex;
	const node = state.ratchetTree[nodeIndex];
	if (node?.nodeType !== nodeTypes.leaf) throw new Error('own leaf missing');
	const ratchetTree = state.ratchetTree.slice();
	ratchetTree[nodeIndex] = {
		nodeType: nodeTypes.leaf,
		leaf: {
			...node.leaf,
			credential: {
				credentialType: defaultCredentialTypes.basic,
				identity: new TextEncoder().encode(identityHex)
			}
		}
	};
	return { ...state, ratchetTree };
}

async function makeParty(pubkey: string): Promise<Party> {
	const cipherSuite = await getCordnCipherSuite();
	const now = Math.floor(Date.now() / 1000);
	const generated = await generateKeyPackage({
		credential: createCredential(pubkey),
		cipherSuite,
		capabilities: createCordnMetadataCapabilities(),
		lifetime: { notBefore: BigInt(now - 3600), notAfter: BigInt(now + 86400) }
	});
	return {
		pubkey,
		keyPackage: generated.publicPackage,
		privateKeyPackage: generated.privatePackage,
		state: undefined as unknown as ClientState
	};
}

async function setupGroupAtEpoch1() {
	const alice = await makeParty(ALICE);
	const bob = await makeParty(BOB);
	const carol = await makeParty(CAROL);
	const cipherSuite = await getCordnCipherSuite();
	const context = { cipherSuite, authService: unsafeTestingAuthenticationService };

	alice.state = await createGroup({
		context,
		groupId: new TextEncoder().encode('commit-policy-group'),
		keyPackage: alice.keyPackage,
		privateKeyPackage: alice.privateKeyPackage,
		extensions: [makeCordnGroupMetadataExtension({ name: 'commit-policy-test' })]
	});
	const add = await addMembersToGroup({
		state: alice.state,
		memberKeyPackages: [bob.keyPackage, carol.keyPackage]
	});
	alice.state = add.newState;
	bob.state = await joinGroupFromWelcome({
		welcomeBase64: add.welcomeBase64,
		keyPackage: bob.keyPackage,
		privateKeyPackage: bob.privateKeyPackage
	});
	carol.state = await joinGroupFromWelcome({
		welcomeBase64: add.welcomeBase64,
		keyPackage: carol.keyPackage,
		privateKeyPackage: carol.privateKeyPackage
	});
	return { alice, bob, carol, context, cipherSuite };
}

async function sealOpaque(
	state: ClientState,
	innerBase64: string,
	cursor: number
): Promise<RawChatGroupMessage> {
	const sealed = await encryptGroupPayloadBase64({
		state,
		opaqueMessageBase64: innerBase64
	});
	return {
		cursor,
		createdAt: 1_800_000_000_000 + cursor * 1000,
		opaqueMessageBase64: sealed.encryptedBase64
	};
}

async function appMessageBase64(
	state: ClientState,
	pubkey: string,
	content: string,
	createdAt: number
): Promise<string> {
	const built = await createApplicationMessageBase64({
		state,
		event: { pubkey, kind: ChatKinds.Text, content, tags: [], created_at: createdAt },
		authenticatedData: encodeAuthenticatedSender(pubkey)
	});
	return built.opaqueMessageBase64;
}

describe('inbound commit admission (Cordn spec PR #26 §2.3–2.4)', () => {
	test('refuses an UpdatePath credential rewrite without state change, advances cursor, keeps line healthy', async () => {
		const { alice, bob, carol } = await setupGroupAtEpoch1();
		const stateBefore = alice.state;
		const epochBefore = stateBefore.groupContext.epoch;
		const bobLeaf = findLeaf(stateBefore, BOB);

		// Bob rewrites his own leaf's credential to Alice in his tree before createCommit.
		const forged = await createCommit({
			context: {
				cipherSuite: await getCordnCipherSuite(),
				authService: unsafeTestingAuthenticationService
			},
			state: replaceOwnLeafCredentialInCopy(bob.state, ALICE),
			extraProposals: []
		});
		const forgedInner = bytesToBase64(encode(mlsMessageEncoder, forged.commit));
		const sealedForged = await sealOpaque(bob.state, forgedInner, 1);

		// probeSealedMessage must not open or move epoch on the forged commit.
		const probe = await probeSealedMessage({
			state: alice.state,
			sealedMsg64: sealedForged.opaqueMessageBase64,
			localStablePubkey: ALICE
		});
		expect(probe.opened).toBe(false);
		expect(probe.epochMoved).toBe(false);
		expect(probe.state).toBe(stateBefore);

		// Same-batch honest message from Carol still processes after the refusal.
		const carolAppBase64 = await appMessageBase64(carol.state, CAROL, 'still here', 1_800_000_020);
		const sealedCarol = await sealOpaque(carol.state, carolAppBase64, 2);
		const target = ingestTarget(stateBefore);
		const result = await ingestChatGroupMessages({
			group: target,
			localStablePubkey: ALICE,
			messages: [sealedForged, sealedCarol]
		});

		expect(result.issues).toHaveLength(1);
		expect(result.issues[0]).toMatchObject({ cursor: 1, detail: CREDENTIAL_CONTINUITY_DETAIL });
		expect(result.poisoned).toBe(false);
		expect(result.removedLocalMember).toBe(false);
		// The tree and groupContext are still the exact pre-forgery objects
		// (only secretTree ratcheted for Carol's following app message).
		expect(target.state.ratchetTree).toBe(stateBefore.ratchetTree);
		expect(target.state.groupContext).toBe(stateBefore.groupContext);
		expect(target.state.groupContext.epoch).toBe(epochBefore);
		expect(target.fetchCursor).toBe(2);
		expect(target.lastCursor).toBe(2);
		expect(findLeaf(target.state, BOB)).toBe(bobLeaf);
		expect(listPubkeys(target.state).filter((pk) => pk === ALICE)).toHaveLength(1);
		expect(result.received.some((m) => m.sender === CAROL && m.content === 'still here')).toBe(
			true
		);
		expect(target.staleMark).toBeUndefined();

		// Bob's honest commit from the original epoch still applies on Alice next.
		const honest = await createSelfUpdateCommit({ state: bob.state });
		const sealedHonest = await sealOpaque(bob.state, honest.commitMessageBase64, 3);
		const nextResult = await ingestChatGroupMessages({
			group: target,
			localStablePubkey: ALICE,
			messages: [sealedHonest]
		});
		expect(nextResult.issues).toEqual([]);
		expect(target.state.groupContext.epoch).toBe(epochBefore + 1n);
		expect(listPubkeys(target.state).filter((pk) => pk === ALICE)).toHaveLength(1);
	});

	test('refuses case-only / whitespace credential identity rewrites (no §2.1 normalization)', async () => {
		const { alice, bob } = await setupGroupAtEpoch1();
		const stateBefore = alice.state;
		for (const renamed of [BOB.toUpperCase(), `${BOB} `]) {
			const forged = await createCommit({
				context: {
					cipherSuite: await getCordnCipherSuite(),
					authService: unsafeTestingAuthenticationService
				},
				state: replaceOwnLeafCredentialInCopy(bob.state, renamed),
				extraProposals: []
			});
			const sealed = await sealOpaque(
				bob.state,
				bytesToBase64(encode(mlsMessageEncoder, forged.commit)),
				1
			);
			const target = ingestTarget(stateBefore);
			const result = await ingestChatGroupMessages({
				group: target,
				localStablePubkey: ALICE,
				messages: [sealed]
			});
			expect(result.issues[0]?.detail).toBe(CREDENTIAL_CONTINUITY_DETAIL);
			expect(target.state).toBe(stateBefore);
			expect(target.fetchCursor).toBe(1);
		}
	});

	test('refuses forged standalone Update and a commit referencing it without wedging the cursor', async () => {
		const { alice, bob, carol, context } = await setupGroupAtEpoch1();
		const stateBefore = alice.state;

		const forgedUpdate = await createUpdateProposal({
			context,
			state: replaceOwnLeafCredentialInCopy(carol.state, ALICE)
		});
		const sealedProposal = await sealOpaque(
			carol.state,
			bytesToBase64(encode(mlsMessageEncoder, forgedUpdate.message)),
			1
		);

		const target = ingestTarget(stateBefore);
		const propResult = await ingestChatGroupMessages({
			group: target,
			localStablePubkey: ALICE,
			messages: [sealedProposal]
		});
		expect(propResult.issues[0]?.detail).toBe(CREDENTIAL_CONTINUITY_DETAIL);
		expect(target.state).toBe(stateBefore);
		expect(target.fetchCursor).toBe(1);
		expect(Object.keys(target.state.unappliedProposals)).toHaveLength(0);

		// Non-upgraded committer Bob accepted the standalone proposal into his
		// unappliedProposals and commits it by reference.
		const bobProcessed = await processMessage({
			context,
			state: bob.state,
			message: forgedUpdate.message,
			callback: acceptAll
		});
		expect(bobProcessed.kind).toBe('newState');
		if (bobProcessed.kind !== 'newState') throw new Error('expected state');
		const bobWithProposal = bobProcessed.newState;
		expect(Object.keys(bobWithProposal.unappliedProposals)).toHaveLength(1);

		const bobCommit = await createCommit({ context, state: bobWithProposal });
		const sealedCommit = await sealOpaque(
			bobWithProposal,
			bytesToBase64(encode(mlsMessageEncoder, bobCommit.commit)),
			2
		);
		const commitResult = await ingestChatGroupMessages({
			group: target,
			localStablePubkey: ALICE,
			messages: [sealedCommit]
		});
		expect(commitResult.issues).toHaveLength(1);
		expect(commitResult.issues[0]?.detail).toBe('Could not find proposal with supplied reference');
		expect(target.state).toBe(stateBefore);
		expect(target.state.groupContext.epoch).toBe(1n);
		expect(target.fetchCursor).toBe(2);

		// Stream is not wedged: the next honest commit still applies.
		const honest = await createSelfUpdateCommit({ state: bob.state });
		const sealedHonest = await sealOpaque(bob.state, honest.commitMessageBase64, 3);
		const after = await ingestChatGroupMessages({
			group: target,
			localStablePubkey: ALICE,
			messages: [sealedHonest]
		});
		expect(after.issues).toEqual([]);
		expect(target.state.groupContext.epoch).toBe(2n);
	});

	test('refuses a sealed external commit naming Alice (new_member_commit impersonation)', async () => {
		const { alice, bob, cipherSuite, context } = await setupGroupAtEpoch1();
		const stateBefore = alice.state;

		// Attacker generates a fresh key package carrying Alice's identity.
		const now = Math.floor(Date.now() / 1000);
		const attackerKp = await generateKeyPackage({
			credential: createCredential(ALICE),
			cipherSuite,
			capabilities: createCordnMetadataCapabilities(),
			lifetime: { notBefore: BigInt(now - 3600), notAfter: BigInt(now + 86400) }
		});
		const groupInfo = await createGroupInfoWithExternalPub(alice.state, [], cipherSuite);
		const ext = await joinGroupExternal({
			context,
			groupInfo,
			keyPackage: attackerKp.publicPackage,
			privateKeys: attackerKp.privatePackage,
			resync: false,
			tree: alice.state.ratchetTree
		});
		const inner = bytesToBase64(encode(mlsMessageEncoder, ext.commit));
		// Sealed by a party holding the current epoch's payload key (PR #26 §7).
		const sealedExt = await sealOpaque(bob.state, inner, 1);

		const probe = await probeSealedMessage({
			state: alice.state,
			sealedMsg64: sealedExt.opaqueMessageBase64,
			localStablePubkey: ALICE
		});
		expect(probe.opened).toBe(false);
		expect(probe.epochMoved).toBe(false);

		const target = ingestTarget(stateBefore);
		const result = await ingestChatGroupMessages({
			group: target,
			localStablePubkey: ALICE,
			messages: [sealedExt]
		});
		expect(result.issues).toHaveLength(1);
		expect(result.issues[0]?.detail).toBe(EXTERNAL_COMMIT_DETAIL);
		expect(result.poisoned).toBe(false);
		expect(target.state).toBe(stateBefore);
		expect(target.fetchCursor).toBe(1);
		expect(listPubkeys(target.state).filter((pk) => pk === ALICE)).toHaveLength(1);
		expect(listPubkeys(target.state)).toHaveLength(3);

		// Next honest traffic still opens on the untouched state.
		const honest = await createSelfUpdateCommit({ state: bob.state });
		const sealedHonest = await sealOpaque(bob.state, honest.commitMessageBase64, 2);
		const after = await ingestChatGroupMessages({
			group: target,
			localStablePubkey: ALICE,
			messages: [sealedHonest]
		});
		expect(after.issues).toEqual([]);
		expect(target.state.groupContext.epoch).toBe(2n);
	});

	test('allows a legitimate by-reference Update proposal from another member to be committed', async () => {
		const { alice, bob, carol, context } = await setupGroupAtEpoch1();
		const update = await createUpdateProposal({ context, state: carol.state });
		const sealedProposal = await sealOpaque(
			carol.state,
			bytesToBase64(encode(mlsMessageEncoder, update.message)),
			1
		);

		const aliceTarget = ingestTarget(alice.state);
		const bobTarget = ingestTarget(bob.state);
		const aRes = await ingestChatGroupMessages({
			group: aliceTarget,
			localStablePubkey: ALICE,
			messages: [sealedProposal]
		});
		const bRes = await ingestChatGroupMessages({
			group: bobTarget,
			localStablePubkey: BOB,
			messages: [sealedProposal]
		});
		expect(aRes.issues).toEqual([]);
		expect(bRes.issues).toEqual([]);
		expect(Object.keys(aliceTarget.state.unappliedProposals)).toHaveLength(1);

		const commit = await createCommit({ context, state: bobTarget.state });
		const sealedCommit = await sealOpaque(
			bobTarget.state,
			bytesToBase64(encode(mlsMessageEncoder, commit.commit)),
			2
		);
		const result = await ingestChatGroupMessages({
			group: aliceTarget,
			localStablePubkey: ALICE,
			messages: [sealedCommit]
		});
		expect(result.issues).toEqual([]);
		expect(aliceTarget.state.groupContext.epoch).toBe(2n);
		expect(findLeaf(aliceTarget.state, CAROL)).toBe(findLeaf(carol.state, CAROL));
	});

	test('allows a one-commit Remove+Add slot refill by an admin (repair replace)', async () => {
		const { alice, bob } = await setupGroupAtEpoch1();
		const dave = await makeParty(DAVE);
		const carolLeaf = findLeaf(alice.state, CAROL);

		const replaced = await replaceMembersInGroup({
			state: alice.state,
			removedLeafIndices: [carolLeaf],
			memberKeyPackages: [dave.keyPackage]
		});
		const sealed = await sealOpaque(alice.state, replaced.commitMessageBase64, 1);
		const bobTarget = ingestTarget(bob.state);
		const result = await ingestChatGroupMessages({
			group: bobTarget,
			localStablePubkey: BOB,
			messages: [sealed]
		});

		expect(result.issues).toEqual([]);
		expect(bobTarget.state.groupContext.epoch).toBe(2n);
		const members = listPubkeys(bobTarget.state);
		expect(members).not.toContain(CAROL);
		expect(members).toContain(DAVE);
		expect(members).toContain(BOB);
	});
});

function listPubkeys(state: ClientState): string[] {
	const out: string[] = [];
	for (const node of state.ratchetTree) {
		if (node?.nodeType !== nodeTypes.leaf || !('identity' in node.leaf.credential)) continue;
		out.push(new TextDecoder().decode(node.leaf.credential.identity));
	}
	return out;
}
