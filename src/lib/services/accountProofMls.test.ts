import { describe, expect, test } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import {
	base64ToBytes,
	createGroup,
	defaultCapabilities,
	generateKeyPackage,
	mlsMessageDecoder,
	processMessage,
	unsafeTestingAuthenticationService,
	type ClientState
} from 'ts-mls';
import {
	addMembersToGroup,
	createCordnMetadataCapabilities,
	createCredential,
	createSelfUpdateCommit,
	joinGroupFromWelcome,
	ensureAppDataDictionaryCapability,
	getCordnCipherSuite,
	updateGroupMetadataExtension
} from '$lib/services/chatMlsUtils';
import {
	createApplicationMessageBase64,
	encodeAuthenticatedSender,
	ingestChatGroupMessages,
	type GroupMessageIngestionTarget
} from '$lib/services/chatGroupMessages.svelte';
import {
	buildProofLeafExtensions,
	cacheOwnProof,
	cachedOwnLeafProofPatch,
	clearAccountIdentityProofCachesForTests,
	getConfirmedAccountPubkeys,
	requestAccountIdentityProof,
	verifyLeafAccountIdentityProof
} from '$lib/services/chatAccountIdentityProof';
import { encryptGroupPayloadBase64 } from '$lib/services/chatGroupPayloadCrypto';
import { ChatKinds } from '$lib/chat/kinds';
import { getOwnLeafNode } from 'ts-mls';

describe('account identity proof on MLS leaves', () => {
	test('leafNodePatch adds proof via self-update, preserves signature key, survives later commits and keeps ratchet working', async () => {
		const cipherSuite = await getCordnCipherSuite();
		const context = { cipherSuite, authService: unsafeTestingAuthenticationService };
		const skA = generateSecretKey();
		const skB = generateSecretKey();
		const pubA = getPublicKey(skA);
		const pubB = getPublicKey(skB);
		const now = Math.floor(Date.now() / 1000);

		// B's key package uses plain default capabilities (NO 0x0006 extension capability).
		const kpBGenerated = await generateKeyPackage({
			credential: createCredential(pubB),
			cipherSuite,
			capabilities: defaultCapabilities(),
			lifetime: { notBefore: BigInt(now - 3600), notAfter: BigInt(now + 86400) }
		});
		const kpAGenerated = await generateKeyPackage({
			credential: createCredential(pubA),
			cipherSuite,
			capabilities: createCordnMetadataCapabilities(),
			lifetime: { notBefore: BigInt(now - 3600), notAfter: BigInt(now + 86400) }
		});

		let stateA = await createGroup({
			context,
			groupId: new TextEncoder().encode('proof-mls-group'),
			keyPackage: kpAGenerated.publicPackage,
			privateKeyPackage: kpAGenerated.privatePackage
		});
		const added = await addMembersToGroup({
			state: stateA,
			memberKeyPackages: [kpBGenerated.publicPackage]
		});
		stateA = added.newState;
		let stateB = await joinGroupFromWelcome({
			welcomeBase64: added.welcomeBase64,
			keyPackage: kpBGenerated.publicPackage,
			privateKeyPackage: kpBGenerated.privatePackage
		});

		const ownLeafB = getOwnLeafNode(stateB);
		expect(ownLeafB.capabilities.extensions.includes(0x0006)).toBe(false);
		expect(getConfirmedAccountPubkeys(stateA).has(pubB)).toBe(false);

		// B signs proof for its CURRENT leaf signature key and attaches via leafNodePatch.
		const proofB = await requestAccountIdentityProof(
			{
				signEvent: async (t) => finalizeEvent(t, skB)
			},
			pubB,
			ownLeafB.signaturePublicKey
		);
		const leafNodePatch = {
			extensions: buildProofLeafExtensions(proofB, ownLeafB.extensions),
			capabilities: ensureAppDataDictionaryCapability(ownLeafB.capabilities)
		};
		const su = await createSelfUpdateCommit({ state: stateB, leafNodePatch });
		stateB = su.newState;

		// A ingests B's commit through the real ingest ladder (capabilities validation included).
		const sealedCommit = await encryptGroupPayloadBase64({
			state: stateA,
			opaqueMessageBase64: su.commitMessageBase64
		});
		const groupA: GroupMessageIngestionTarget = {
			state: stateA,
			metadata: { name: 'proof-group' },
			lastCursor: 0,
			fetchCursor: 0,
			messages: [],
			syncIssues: []
		} as GroupMessageIngestionTarget;
		const commitIngest = await ingestChatGroupMessages({
			group: groupA,
			localStablePubkey: pubA,
			messages: [{ cursor: 1, createdAt: 1000, opaqueMessageBase64: sealedCommit.encryptedBase64 }]
		});
		expect(commitIngest.issues).toHaveLength(0);
		stateA = groupA.state;
		expect(stateA.groupContext.epoch).toBe(2n);

		// Confirmed set has B (and not unproved A), signaturePublicKey unchanged.
		const confirmed = getConfirmedAccountPubkeys(stateA);
		expect(confirmed.has(pubB)).toBe(true);
		expect(confirmed.has(pubA)).toBe(false);
		const bLeafAfter = getLeafForPubkey(stateA, pubB);
		expect(bLeafAfter.signaturePublicKey).toEqual(ownLeafB.signaturePublicKey);
		expect(
			verifyLeafAccountIdentityProof(pubB, bLeafAfter.signaturePublicKey, bLeafAfter.extensions)
		).toBe(true);

		// B sends an application message on its post-self-update private key path → A decrypts it.
		const app = await createApplicationMessageBase64({
			state: stateB,
			event: {
				pubkey: pubB,
				created_at: now,
				kind: ChatKinds.Text,
				tags: [],
				content: 'after proof update'
			},
			authenticatedData: encodeAuthenticatedSender(pubB)
		});
		stateB = app.newState;
		const sealedApp = await encryptGroupPayloadBase64({
			state: stateB,
			opaqueMessageBase64: app.opaqueMessageBase64
		});
		const appIngest = await ingestChatGroupMessages({
			group: groupA,
			localStablePubkey: pubA,
			messages: [{ cursor: 2, createdAt: 2000, opaqueMessageBase64: sealedApp.encryptedBase64 }]
		});
		expect(appIngest.received.map((m) => m.content)).toEqual(['after proof update']);

		// Later plain commit (metadata update by A, no leafNodePatch) preserves B's proof.
		const metaCommit = await updateGroupMetadataExtension({
			state: stateA,
			metadata: { name: 'renamed after proof' }
		});
		// B applies A's commit with ts-mls processMessage directly to check leaf carry-over.
		const decodedMeta = mlsMessageDecoder(base64ToBytes(metaCommit.commitMessageBase64), 0)!;
		const bAfterMeta = await processMessage({
			context,
			state: stateB,
			message: decodedMeta[0] as Parameters<typeof processMessage>[0]['message'],
			callback: () => 'accept'
		});
		expect(bAfterMeta.kind).toBe('newState');
		if (bAfterMeta.kind === 'newState') {
			expect(getConfirmedAccountPubkeys(bAfterMeta.newState).has(pubB)).toBe(true);
		}

		// A still has no proof (icons never block messaging) and B's proof still verifies in A's state.
		expect(getConfirmedAccountPubkeys(groupA.state).has(pubA)).toBe(false);
	});

	test('cachedOwnLeafProofPatch piggybacks on an ordinary Add commit without extra epochs and gives a joinable Welcome', async () => {
		clearAccountIdentityProofCachesForTests();
		const cipherSuite = await getCordnCipherSuite();
		const context = { cipherSuite, authService: unsafeTestingAuthenticationService };
		const skA = generateSecretKey();
		const skC = generateSecretKey();
		const pubA = getPublicKey(skA);
		const pubC = getPublicKey(skC);
		const now = Math.floor(Date.now() / 1000);
		const mkKp = (pub: string) =>
			generateKeyPackage({
				credential: createCredential(pub),
				cipherSuite,
				capabilities: createCordnMetadataCapabilities(),
				lifetime: { notBefore: BigInt(now - 3600), notAfter: BigInt(now + 86400) }
			});
		const [kpA, kpC] = await Promise.all([mkKp(pubA), mkKp(pubC)]);

		let stateA = await createGroup({
			context,
			groupId: new TextEncoder().encode('proof-piggyback-group'),
			keyPackage: kpA.publicPackage,
			privateKeyPackage: kpA.privatePackage
		});
		// Uncached proof -> patch is undefined (never asks a signer here).
		expect(cachedOwnLeafProofPatch(stateA, pubA)).toBeUndefined();

		const ownLeafA = getOwnLeafNode(stateA);
		const proofA = await requestAccountIdentityProof(
			{ signEvent: async (t) => finalizeEvent(t, skA) },
			pubA,
			ownLeafA.signaturePublicKey
		);
		cacheOwnProof(pubA, ownLeafA.signaturePublicKey, proofA);
		const patch = cachedOwnLeafProofPatch(stateA, pubA);
		expect(patch).toBeDefined();
		expect(patch!.capabilities.extensions).toContain(0x0006);

		const epochBefore = stateA.groupContext.epoch;
		const added = await addMembersToGroup({
			state: stateA,
			memberKeyPackages: [kpC.publicPackage],
			leafNodePatch: patch
		});
		stateA = added.newState;
		expect(stateA.groupContext.epoch).toBe(epochBefore + 1n);
		expect(getConfirmedAccountPubkeys(stateA).has(pubA)).toBe(true);
		expect(cachedOwnLeafProofPatch(stateA, pubA)).toBeUndefined(); // already proved

		const stateC = await joinGroupFromWelcome({
			welcomeBase64: added.welcomeBase64,
			keyPackage: kpC.publicPackage,
			privateKeyPackage: kpC.privatePackage
		});
		expect(getConfirmedAccountPubkeys(stateC).has(pubA)).toBe(true);

		const app = await createApplicationMessageBase64({
			state: stateC,
			event: {
				pubkey: pubC,
				created_at: now,
				kind: ChatKinds.Text,
				tags: [],
				content: 'hi from C'
			},
			authenticatedData: encodeAuthenticatedSender(pubC)
		});
		const decoded = mlsMessageDecoder(base64ToBytes(app.opaqueMessageBase64), 0)!;
		const opened = await processMessage({
			context,
			state: stateA,
			message: decoded[0] as Parameters<typeof processMessage>[0]['message'],
			callback: () => 'accept'
		});
		expect(opened.kind).toBe('applicationMessage');
		if (opened.kind === 'applicationMessage') {
			expect(JSON.parse(new TextDecoder().decode(opened.message)).content).toBe('hi from C');
		}
	});
});

function getLeafForPubkey(state: ClientState, pubkey: string) {
	for (const node of state.ratchetTree) {
		if (node?.nodeType !== 1) continue;
		if (!('identity' in node.leaf.credential)) continue;
		if (new TextDecoder().decode(node.leaf.credential.identity) === pubkey) return node.leaf;
	}
	throw new Error('leaf not found');
}
