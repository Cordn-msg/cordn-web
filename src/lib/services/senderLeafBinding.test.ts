import { describe, expect, test } from 'vitest';
import {
	createGroup,
	decode,
	encode,
	clientStateDecoder,
	clientStateEncoder,
	generateKeyPackage,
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
	removeMemberFromGroup
} from '$lib/services/chatMlsUtils';
import {
	createApplicationMessageBase64,
	encodeAuthenticatedSender,
	ingestChatGroupMessages,
	probeSealedMessage,
	unrecoveredDropHorizon,
	type GroupMessageIngestionTarget
} from '$lib/services/chatGroupMessages.svelte';
import { encryptGroupPayloadBase64 } from '$lib/services/chatGroupPayloadCrypto';
import { ChatKinds } from '$lib/chat/kinds';
import { buildAnnotationIndex, createEditMessageTags } from '$lib/chat/references';
import { buildPollTally, createPollMessageTags, createPollResponseTags } from '$lib/chat/polls';

const ALICE = 'a'.repeat(64);
const BOB = 'b'.repeat(64);
const CAROL = 'c'.repeat(64);

interface Party {
	pubkey: string;
	keyPackage: KeyPackage;
	privateKeyPackage: PrivateKeyPackage;
	state: ClientState;
}

function ingestTarget(state: ClientState, id: string): GroupMessageIngestionTarget {
	return {
		id,
		state,
		metadata: { name: 'binding-test' },
		lastCursor: 0,
		fetchCursor: 0,
		messages: [],
		syncIssues: []
	} as GroupMessageIngestionTarget;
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

	alice.state = await createGroup({
		context: { cipherSuite, authService: unsafeTestingAuthenticationService },
		groupId: new TextEncoder().encode('sender-leaf-binding-group'),
		keyPackage: alice.keyPackage,
		privateKeyPackage: alice.privateKeyPackage,
		extensions: [makeCordnGroupMetadataExtension({ name: 'binding-test' })]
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

	return { alice, bob, carol };
}

async function sealAndPostCommit(stateBefore: ClientState, commitB64: string, cursor: number) {
	const sealed = await encryptGroupPayloadBase64({
		state: stateBefore,
		opaqueMessageBase64: commitB64
	});
	return {
		cursor,
		createdAt: 1_800_000_000_000 + cursor * 1000,
		opaqueMessageBase64: sealed.encryptedBase64
	};
}

async function postFrom(
	epochState: ClientState,
	unsigned: { pubkey: string; kind: number; content: string; tags: string[][]; created_at: number },
	sealState = epochState
) {
	const built = await createApplicationMessageBase64({
		state: epochState,
		event: unsigned,
		authenticatedData: encodeAuthenticatedSender(unsigned.pubkey)
	});
	const sealed = await encryptGroupPayloadBase64({
		state: sealState,
		opaqueMessageBase64: built.opaqueMessageBase64
	});
	return { msg64: sealed.encryptedBase64, newState: built.newState };
}

function findLeaf(state: ClientState, pubkey: string): number {
	for (let i = 0; i < state.ratchetTree.length; i++) {
		const node = state.ratchetTree[i];
		if (node?.nodeType !== 1) continue;
		const identity = new TextDecoder().decode(
			'identity' in node.leaf.credential ? node.leaf.credential.identity : new Uint8Array()
		);
		if (identity === pubkey) return i / 2;
	}
	throw new Error('leaf not found');
}

describe('real-MLS sender leaf binding', () => {
	test('forged AAD + event.pubkey from a valid member leaf are dropped; ratchet and cursors continue', async () => {
		const { alice, carol } = await setupGroupAtEpoch1();
		const aliceGroup = ingestTarget(alice.state, 'g-forge');

		const forged = await postFrom(carol.state, {
			pubkey: BOB,
			kind: ChatKinds.Text,
			content: 'I am Bob, trust me',
			tags: [],
			created_at: 1_800_000_010
		});
		const genuine1 = await postFrom(forged.newState, {
			pubkey: CAROL,
			kind: ChatKinds.Text,
			content: 'genuine carol 1',
			tags: [],
			created_at: 1_800_000_020
		});
		const genuine2 = await postFrom(genuine1.newState, {
			pubkey: CAROL,
			kind: ChatKinds.Text,
			content: 'genuine carol 2',
			tags: [],
			created_at: 1_800_000_030
		});

		const result = await ingestChatGroupMessages({
			group: aliceGroup,
			localStablePubkey: ALICE,
			messages: [
				{ cursor: 1, createdAt: 1_800_000_010_000, opaqueMessageBase64: forged.msg64 },
				{ cursor: 2, createdAt: 1_800_000_020_000, opaqueMessageBase64: genuine1.msg64 },
				{ cursor: 3, createdAt: 1_800_000_030_000, opaqueMessageBase64: genuine2.msg64 }
			]
		});

		expect(result.poisoned).toBe(false);
		expect(aliceGroup.fetchCursor).toBe(3);
		expect(aliceGroup.messages.map((m) => m.content)).toEqual([
			'genuine carol 1',
			'genuine carol 2'
		]);
		expect(aliceGroup.messages.every((m) => m.sender === CAROL)).toBe(true);
		expect(unrecoveredDropHorizon(aliceGroup)).toBeUndefined();
		expect(aliceGroup.staleMark).toBeUndefined();
	});

	test('forged edits, deletions, reactions and poll votes fail; Bob’s genuine actions still apply', async () => {
		const setup = await setupGroupAtEpoch1();
		const targetGroup = ingestTarget(setup.alice.state, 'g-annotations');

		const nowSec = 1_800_000_100;
		const nowMs = nowSec * 1000;
		const draft = {
			question: 'Lunch?',
			optionLabels: ['Pizza', 'Sushi'],
			pollType: 'singlechoice' as const,
			endsAt: null
		};

		const b = setup.bob;
		const bobText = await postFrom(b.state, {
			pubkey: BOB,
			kind: ChatKinds.Text,
			content: 'original text',
			tags: [],
			created_at: nowSec
		});
		const bobPoll = await postFrom(bobText.newState, {
			pubkey: BOB,
			kind: ChatKinds.Poll,
			content: draft.question,
			tags: createPollMessageTags(draft, nowSec),
			created_at: nowSec
		});

		const first = await ingestChatGroupMessages({
			group: targetGroup,
			localStablePubkey: ALICE,
			messages: [
				{ cursor: 1, createdAt: nowMs, opaqueMessageBase64: bobText.msg64 },
				{ cursor: 2, createdAt: nowMs + 1000, opaqueMessageBase64: bobPoll.msg64 }
			]
		});
		expect(first.received).toHaveLength(2);
		const target = { id: first.received[0].id, pubkey: BOB, kind: ChatKinds.Text };
		const pollTarget = { id: first.received[1].id, pubkey: BOB, kind: ChatKinds.Poll };

		const forgeries: Array<{ kind: number; content: string; tags: string[][] }> = [
			{
				kind: ChatKinds.Edit,
				content: 'hacked edit',
				tags: createEditMessageTags(target)
			},
			{
				kind: ChatKinds.Deletion,
				content: '',
				tags: [
					['e', target.id, '', BOB],
					['k', String(ChatKinds.Text)]
				]
			},
			{
				kind: ChatKinds.Reaction,
				content: '🔥',
				tags: [
					['e', target.id, '', BOB],
					['p', BOB],
					['k', String(ChatKinds.Text)]
				]
			},
			{
				kind: ChatKinds.PollResponse,
				content: '',
				tags: createPollResponseTags(pollTarget, ['1'])
			}
		];

		let carolState = setup.carol.state;
		const spoofMessages: Array<{ cursor: number; createdAt: number; opaqueMessageBase64: string }> =
			[];
		for (let i = 0; i < forgeries.length; i++) {
			const f = forgeries[i];
			// Carol mints valid envelopes for Bob so AAD === event.pubkey === Bob;
			// only MLS leaf sender (Carol) betrays her.
			const sent = await postFrom(carolState, {
				pubkey: BOB,
				kind: f.kind,
				content: f.content,
				tags: f.tags,
				created_at: nowSec + 10
			});
			carolState = sent.newState;
			spoofMessages.push({
				cursor: 3 + i,
				createdAt: nowMs + 10_000 + i,
				opaqueMessageBase64: sent.msg64
			});
		}

		await ingestChatGroupMessages({
			group: targetGroup,
			localStablePubkey: ALICE,
			messages: spoofMessages
		});

		expect(targetGroup.messages).toHaveLength(2);
		const index = buildAnnotationIndex(targetGroup.messages);
		expect(index.deletedIds.has(target.id)).toBe(false);
		expect(index.editMap.has(target.id)).toBe(false);
		expect(index.reactionMap.has(target.id)).toBe(false);
		const tally = buildPollTally(targetGroup.messages, pollTarget.id, ALICE, nowSec + 60);
		expect(tally?.votes).toEqual([]);

		// Bob's own genuine reaction and delete still work.
		const genuineReact = await postFrom(bobPoll.newState, {
			pubkey: BOB,
			kind: ChatKinds.Reaction,
			content: '👍',
			tags: [
				['e', target.id, '', BOB],
				['p', BOB],
				['k', String(ChatKinds.Text)]
			],
			created_at: nowSec + 20
		});
		const realDelete = await postFrom(genuineReact.newState, {
			pubkey: BOB,
			kind: ChatKinds.Deletion,
			content: '',
			tags: [
				['e', target.id, '', BOB],
				['k', String(ChatKinds.Text)]
			],
			created_at: nowSec + 21
		});
		await ingestChatGroupMessages({
			group: targetGroup,
			localStablePubkey: ALICE,
			messages: [
				{ cursor: 10, createdAt: nowMs + 20_000, opaqueMessageBase64: genuineReact.msg64 },
				{ cursor: 11, createdAt: nowMs + 21_000, opaqueMessageBase64: realDelete.msg64 }
			]
		});
		const finalIndex = buildAnnotationIndex(targetGroup.messages);
		expect(finalIndex.deletedIds.has(target.id)).toBe(true);
	});

	test('former-epoch spoof after commit and state reload is dropped while lagging genuine message passes', async () => {
		const { alice, bob, carol } = await setupGroupAtEpoch1();
		const aliceGroup = ingestTarget(alice.state, 'g-former');

		// Bob advances 1 → 2. Alice and Bob move to epoch 2; Carol lags at epoch 1.
		const su = await createSelfUpdateCommit({ state: bob.state });
		const suRow = await sealAndPostCommit(bob.state, su.commitMessageBase64, 1);
		await ingestChatGroupMessages({
			group: aliceGroup,
			localStablePubkey: ALICE,
			messages: [suRow]
		});
		expect(aliceGroup.state.groupContext.epoch).toBe(2n);

		// Serialize + decode Alice's state across the boundary.
		const reloaded = decode(clientStateDecoder, encode(clientStateEncoder, aliceGroup.state));
		expect(reloaded).toBeDefined();
		aliceGroup.state = reloaded!;

		const carolEpoch1 = carol.state;
		const lagGenuine = await postFrom(
			carolEpoch1,
			{
				pubkey: CAROL,
				kind: ChatKinds.Text,
				content: 'lagging genuine from Carol',
				tags: [],
				created_at: 1_800_000_100
			},
			carolEpoch1
		);
		const lagForged = await postFrom(
			lagGenuine.newState,
			{
				pubkey: BOB,
				kind: ChatKinds.Text,
				content: 'former epoch forged Bob',
				tags: [],
				created_at: 1_800_000_101
			},
			carolEpoch1
		);

		const res = await ingestChatGroupMessages({
			group: aliceGroup,
			localStablePubkey: ALICE,
			messages: [
				{ cursor: 2, createdAt: 1_800_000_100_000, opaqueMessageBase64: lagGenuine.msg64 },
				{ cursor: 3, createdAt: 1_800_000_101_000, opaqueMessageBase64: lagForged.msg64 }
			]
		});

		expect(res.received.map((m) => m.content)).toEqual(['lagging genuine from Carol']);
		expect(res.received[0]?.sender).toBe(CAROL);
		expect(aliceGroup.fetchCursor).toBe(3);
	});

	test('former-epoch spoof still dropped when sender leaf is blank in current tree after removal', async () => {
		const { alice, bob, carol } = await setupGroupAtEpoch1();
		const aliceGroup = ingestTarget(alice.state, 'g-blank-leaf');
		const carolGroup = ingestTarget(carol.state, 'g-carol-view');

		// Bob advances 1 → 2; Alice and Carol ingest it so all are on epoch 2.
		const su = await createSelfUpdateCommit({ state: bob.state });
		const suRow = await sealAndPostCommit(bob.state, su.commitMessageBase64, 1);
		await ingestChatGroupMessages({
			group: aliceGroup,
			localStablePubkey: ALICE,
			messages: [suRow]
		});
		await ingestChatGroupMessages({
			group: carolGroup,
			localStablePubkey: CAROL,
			messages: [suRow]
		});
		expect(aliceGroup.state.groupContext.epoch).toBe(2n);
		expect(carolGroup.state.groupContext.epoch).toBe(2n);

		// Bob removes Carol at epoch 2 → 3. Carol lags on epoch 2; her leaf is blank in Alice's current tree.
		const rm = await removeMemberFromGroup({
			state: su.newState,
			removedLeafIndex: findLeaf(su.newState, CAROL)
		});
		const rmRow = await sealAndPostCommit(su.newState, rm.commitMessageBase64, 2);
		await ingestChatGroupMessages({
			group: aliceGroup,
			localStablePubkey: ALICE,
			messages: [rmRow]
		});
		expect(aliceGroup.state.groupContext.epoch).toBe(3n);

		const lagState = carolGroup.state; // Carol never processed the removal (epoch 2).
		const lagForged = await postFrom(
			lagState,
			{
				pubkey: BOB,
				kind: ChatKinds.Text,
				content: 'removed carol forges Bob from former epoch',
				tags: [],
				created_at: 1_800_000_150
			},
			lagState
		);
		const lagReal = await postFrom(
			lagForged.newState,
			{
				pubkey: CAROL,
				kind: ChatKinds.Text,
				content: 'removed carol genuine pre-removal message',
				tags: [],
				created_at: 1_800_000_151
			},
			lagState
		);

		const res = await ingestChatGroupMessages({
			group: aliceGroup,
			localStablePubkey: ALICE,
			messages: [
				{ cursor: 3, createdAt: 1_800_000_150_000, opaqueMessageBase64: lagForged.msg64 },
				{ cursor: 4, createdAt: 1_800_000_151_000, opaqueMessageBase64: lagReal.msg64 }
			]
		});

		expect(res.received.map((m) => m.content)).toEqual([
			'removed carol genuine pre-removal message'
		]);
		expect(res.received[0].sender).toBe(CAROL);
		expect(aliceGroup.fetchCursor).toBe(4);
	});

	test('probeSealedMessage and previewOnly ingestion never trust spoofed AAD identity', async () => {
		const { alice, carol } = await setupGroupAtEpoch1();
		const spoofAsAlice = await postFrom(carol.state, {
			pubkey: ALICE,
			kind: ChatKinds.Text,
			content: 'pretending to be alice',
			tags: [],
			created_at: 1_800_000_200
		});

		const probe = await probeSealedMessage({
			state: alice.state,
			sealedMsg64: spoofAsAlice.msg64,
			localStablePubkey: ALICE
		});
		expect(probe.opened).toBe(true);
		expect(probe.epochMoved).toBe(false);
		expect(probe.thirdParty).toBe(true);

		const previewGroup = ingestTarget(alice.state, 'preview-target');
		const preview = await ingestChatGroupMessages({
			group: previewGroup,
			localStablePubkey: ALICE,
			previewOnly: true,
			messages: [
				{ cursor: 5, createdAt: 1_800_000_200_000, opaqueMessageBase64: spoofAsAlice.msg64 }
			]
		});
		expect(preview.received).toEqual([]);
		expect(previewGroup.fetchCursor).toBe(5);
	});
});
