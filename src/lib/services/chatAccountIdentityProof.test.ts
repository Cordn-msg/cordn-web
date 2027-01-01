import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { bytesToHex } from '@noble/hashes/utils.js';
import { nodeTypes, type ClientState, type LeafNodeExtension } from 'ts-mls';
import {
	accountProofTags,
	buildProofLeafExtensions,
	cacheOwnProof,
	ACCOUNT_PROOF_BYTE_LENGTH,
	clearAccountIdentityProofCachesForTests,
	decodeAccountProof,
	encodeAccountProof,
	getCachedOwnProof,
	getConfirmedAccountPubkeys,
	getUnconfirmedAccountPubkeys,
	ownUnprovedLeaf,
	requestAccountIdentityProof,
	verifyAccountIdentityProofBytes,
	verifyLeafAccountIdentityProof
} from '$lib/services/chatAccountIdentityProof';
import {
	decodeAppDataDictionary,
	encodeAppDataDictionaryExtension
} from '$lib/services/chatMlsUtils';

const secretKey = Uint8Array.from({ length: 32 }, (_, i) => (i === 31 ? 1 : 0));
const otherSecretKey = Uint8Array.from({ length: 32 }, (_, i) => (i === 31 ? 2 : 0));
const accountHex = getPublicKey(secretKey);
const otherHex = getPublicKey(otherSecretKey);
const mlsSigKey = new Uint8Array(32).fill(7);

function signerFor(sk: Uint8Array) {
	return {
		signEvent: async (template: {
			kind: number;
			created_at: number;
			tags: string[][];
			content: string;
		}) => finalizeEvent(template, sk)
	};
}

function hexOf(bytes: Uint8Array): string {
	return bytesToHex(bytes);
}

async function validProof(createdAt = 1_800_000_000): Promise<Uint8Array> {
	return requestAccountIdentityProof(signerFor(secretKey), accountHex, mlsSigKey, createdAt);
}

beforeEach(() => clearAccountIdentityProofCachesForTests());
afterEach(() => {
	try {
		localStorage.clear();
	} catch {
		// no localStorage in node environment
	}
});

describe('account identity proof binary codec', () => {
	test('encodes and decodes 104 bytes (pubkey || uint64be created_at || sig)', async () => {
		const proof = await validProof(1_700_000_123);
		expect(proof.length).toBe(ACCOUNT_PROOF_BYTE_LENGTH);
		const decoded = decodeAccountProof(proof);
		expect(decoded).not.toBeNull();
		expect(decoded!.accountHex).toBe(accountHex);
		expect(decoded!.createdAt).toBe(1_700_000_123);
		expect(decoded!.signature.length).toBe(64);
	});

	test('rejects wrong length and out-of-range created_at', () => {
		const good = encodeAccountProof(accountHex, 1, new Uint8Array(64));
		expect(decodeAccountProof(good.slice(0, 103))).toBeNull();
		expect(decodeAccountProof(new Uint8Array(105))).toBeNull();
		expect(
			decodeAccountProof(encodeAccountProof(accountHex, 1, new Uint8Array(64)))
		).not.toBeNull();
		const zeroTime = new Uint8Array(good);
		zeroTime.fill(0, 32, 40);
		expect(decodeAccountProof(zeroTime)).toBeNull();
		const maxPlusOne = new Uint8Array(good);
		new DataView(maxPlusOne.buffer).setBigUint64(32, 9_007_199_254_740_992n, false);
		expect(decodeAccountProof(maxPlusOne)).toBeNull();
		expect(() => encodeAccountProof(accountHex, 0, new Uint8Array(64))).toThrow();
		expect(() => encodeAccountProof(accountHex, 2 ** 53, new Uint8Array(64))).toThrow();
	});
});

describe('leaf dictionary encoding', () => {
	test('matches the 116-byte AppDataDictionary layout with sorted components', async () => {
		const proof = await validProof();
		const extensions = buildProofLeafExtensions(proof, []);
		expect(extensions).toHaveLength(1);
		expect(extensions[0].extensionType).toBe(0x0006);
		const data = (extensions[0] as { extensionData: Uint8Array }).extensionData;
		expect(data.length).toBe(116);
		expect(hexOf(data.slice(0, 12))).toBe('407200010302800980094068');
		expect(hexOf(data.slice(12))).toBe(hexOf(proof));

		const entries = decodeAppDataDictionary(data)!;
		expect([...entries.keys()]).toEqual([0x0001, 0x8009]);
		expect(entries.get(0x8009)).toEqual(proof);
	});

	test('preserves unknown dictionary components and merges app_components', async () => {
		const proof = await validProof();
		const first = buildProofLeafExtensions(proof, [
			{
				extensionType: 0xbeef,
				extensionData: new Uint8Array([1])
			} as unknown as LeafNodeExtension
		]);
		const second = buildProofLeafExtensions(new Uint8Array(proof).fill(9, 0, 64), first);
		const dict = decodeAppDataDictionary(
			(second.find((e) => e.extensionType === 0x0006) as { extensionData: Uint8Array })
				.extensionData
		)!;
		expect(dict.get(0x8009)).toEqual(new Uint8Array(proof).fill(9, 0, 64));
		expect(second.some((e) => e.extensionType === 0xbeef)).toBe(true);
	});

	test('verification accepts only our exact content string and matching leaf key/identity', async () => {
		const proof = await validProof();
		const leafExtensions = buildProofLeafExtensions(proof, []);
		expect(verifyLeafAccountIdentityProof(accountHex, mlsSigKey, leafExtensions)).toBe(true);
		expect(
			verifyLeafAccountIdentityProof(accountHex.toUpperCase(), mlsSigKey, leafExtensions)
		).toBe(true);

		// Strict single-wording verifier (own proofs / key packages) does not accept Marmot content.
		const legacyTemplate = {
			kind: 450,
			created_at: 1_800_000_000,
			tags: accountProofTags(mlsSigKey),
			content: 'Authorize this MLS leaf key for my Marmot account'
		};
		const legacyEvent = finalizeEvent(legacyTemplate, secretKey);
		const legacyProof = encodeAccountProof(
			accountHex,
			legacyEvent.created_at,
			hexOfToBytes(legacyEvent.sig)
		);
		expect(
			verifyLeafAccountIdentityProof(
				accountHex,
				mlsSigKey,
				buildProofLeafExtensions(legacyProof, [])
			)
		).toBe(false);

		// Wrong account, wrong MLS signature key, wrong proof length.
		expect(verifyLeafAccountIdentityProof(otherHex, mlsSigKey, leafExtensions)).toBe(false);
		expect(
			verifyLeafAccountIdentityProof(accountHex, new Uint8Array(32).fill(8), leafExtensions)
		).toBe(false);
		for (const badLen of [103, 105]) {
			const badExt = [
				encodeAppDataDictionaryExtension(new Map([[0x8009, new Uint8Array(badLen)]]))
			];
			expect(verifyLeafAccountIdentityProof(accountHex, mlsSigKey, badExt)).toBe(false);
		}

		// Tampered signature bytes inside otherwise well-formed proof.
		const tampered = new Uint8Array(proof);
		tampered[50] ^= 1;
		expect(verifyAccountIdentityProofBytes(accountHex, mlsSigKey, tampered)).toBe(false);
	});
});

function hexOfToBytes(hex: string): Uint8Array {
	const out = new Uint8Array(hex.length / 2);
	for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	return out;
}

describe('signer validation and local proof cache', () => {
	test('rejects a signer that changes created_at, tags, content or pubkey or returns bad id/sig', async () => {
		const at = 1_800_000_100;
		const cases: Array<() => Record<string, unknown>> = [
			() => ({ ...finalizeEvent(baseT(), secretKey), created_at: at + 1 }),
			() => {
				const ev = finalizeEvent(baseT(), secretKey);
				return { ...ev, tags: [...ev.tags, ['extra']] };
			},
			() => ({ ...finalizeEvent(baseT(), secretKey), content: 'different' }),
			() => finalizeEvent(baseT(), otherSecretKey),
			() => ({ ...finalizeEvent(baseT(), secretKey), id: '00'.repeat(32) }),
			() => ({ ...finalizeEvent(baseT(), secretKey), sig: '11'.repeat(64) })
		];
		function baseT() {
			return {
				kind: 450,
				created_at: at,
				tags: accountProofTags(mlsSigKey),
				content: 'Authorize this MLS leaf key for my account'
			};
		}
		for (const makeEvent of cases) {
			await expect(
				requestAccountIdentityProof(
					{ signEvent: () => Promise.resolve(makeEvent() as never) },
					accountHex,
					mlsSigKey,
					at
				)
			).rejects.toThrow();
		}
	});

	test('caches valid proofs per signature key and rejects cache poisoning', async () => {
		const proof = await validProof();
		expect(getCachedOwnProof(accountHex, mlsSigKey)).toBeNull();
		cacheOwnProof(accountHex, mlsSigKey, proof);
		expect(getCachedOwnProof(accountHex, mlsSigKey)).toEqual(proof);

		cacheOwnProof(accountHex, mlsSigKey, new Uint8Array(104));
		expect(getCachedOwnProof(accountHex, mlsSigKey)).toBeNull();
	});
});

describe('getConfirmedAccountPubkeys', () => {
	function stateWithLeaves(
		leaves: Array<{ pubkey: string; sigKey: Uint8Array; extensions: LeafNodeExtension[] }>
	): ClientState {
		const ratchetTree: unknown[] = [];
		for (const l of leaves) {
			ratchetTree.push(undefined, {
				nodeType: nodeTypes.leaf,
				leaf: {
					credential: { credentialType: 1, identity: new TextEncoder().encode(l.pubkey) },
					signaturePublicKey: l.sigKey,
					extensions: l.extensions
				}
			});
		}
		return { ratchetTree } as unknown as ClientState;
	}

	test('confirms only accounts where every leaf verifies; never throws on malformed leaves', async () => {
		const proof = await validProof();
		const goodExt = buildProofLeafExtensions(proof, []);
		const state = stateWithLeaves([
			{ pubkey: accountHex, sigKey: mlsSigKey, extensions: goodExt },
			{ pubkey: otherHex, sigKey: new Uint8Array(32).fill(9), extensions: [] }
		]);
		const confirmed = getConfirmedAccountPubkeys(state);
		expect(confirmed.has(accountHex)).toBe(true);
		expect(confirmed.has(otherHex)).toBe(false);
		// Same tree reference reuses the memoized set.
		expect(getConfirmedAccountPubkeys(state)).toBe(confirmed);

		// Multi-leaf account: one unproved leaf disqualifies the badge.
		const twoLeaf = stateWithLeaves([
			{ pubkey: accountHex, sigKey: mlsSigKey, extensions: goodExt },
			{ pubkey: accountHex, sigKey: new Uint8Array(32).fill(4), extensions: [] }
		]);
		expect(getConfirmedAccountPubkeys(twoLeaf).has(accountHex)).toBe(false);
	});

	test('unconfirmed set is the current-tree inverse: flags partly proved accounts, never former ones', async () => {
		const proof = await validProof();
		const goodExt = buildProofLeafExtensions(proof, []);
		const state = stateWithLeaves([
			{ pubkey: accountHex, sigKey: mlsSigKey, extensions: goodExt },
			{ pubkey: accountHex, sigKey: new Uint8Array(32).fill(4), extensions: [] },
			{ pubkey: otherHex, sigKey: new Uint8Array(32).fill(9), extensions: [] }
		]);
		const unconfirmed = getUnconfirmedAccountPubkeys(state);
		expect(unconfirmed.has(accountHex)).toBe(true); // one unproved leaf is enough
		expect(unconfirmed.has(otherHex)).toBe(true);
		expect(getConfirmedAccountPubkeys(state).size).toBe(0);
		expect(getUnconfirmedAccountPubkeys(state)).toBe(unconfirmed); // cached per tree

		// After removal from the tree, the account is in neither set.
		const afterRemoval = stateWithLeaves([
			{ pubkey: otherHex, sigKey: new Uint8Array(32).fill(9), extensions: [] }
		]);
		expect(getUnconfirmedAccountPubkeys(afterRemoval).has(accountHex)).toBe(false);
		expect(getConfirmedAccountPubkeys(afterRemoval).has(accountHex)).toBe(false);
		expect(getUnconfirmedAccountPubkeys(afterRemoval).has(otherHex)).toBe(true);
	});
});

describe('member tree proof wording convergence', () => {
	function stateWithLeaves(
		leaves: Array<{ pubkey: string; sigKey: Uint8Array; extensions: LeafNodeExtension[] }>
	): ClientState {
		const ratchetTree: unknown[] = [];
		for (const l of leaves) {
			ratchetTree.push(undefined, {
				nodeType: nodeTypes.leaf,
				leaf: {
					credential: { credentialType: 1, identity: new TextEncoder().encode(l.pubkey) },
					signaturePublicKey: l.sigKey,
					extensions: l.extensions
				}
			});
		}
		return { ratchetTree } as unknown as ClientState;
	}

	async function signedLeafProof(
		legacy: boolean,
		key: Uint8Array = mlsSigKey,
		dTagOverride?: string
	): Promise<Uint8Array> {
		const ev = finalizeEvent(
			{
				kind: 450,
				created_at: 1_764_000_000,
				tags: [
					...(legacy
						? [['d', dTagOverride ?? 'marmot.account-identity-proof.v2']]
						: dTagOverride !== undefined
							? [['d', dTagOverride]]
							: []),
					...accountProofTags(key)
				],
				content: legacy
					? 'Authorize this MLS leaf key for my Marmot account'
					: 'Authorize this MLS leaf key for my account'
			},
			secretKey
		);
		return encodeAccountProof(accountHex, ev.created_at, hexOfToBytes(ev.sig));
	}

	test('member confirmation accepts current or full Marmot legacy wording, never mixed forms', async () => {
		const current = buildProofLeafExtensions(await signedLeafProof(false), []);
		const legacyProof = await signedLeafProof(true);
		const legacy = buildProofLeafExtensions(legacyProof, []);

		// Strict current-wording helpers stay strict (own upkeep still converges to current).
		expect(verifyAccountIdentityProofBytes(accountHex, mlsSigKey, legacyProof)).toBe(false);
		expect(verifyLeafAccountIdentityProof(accountHex, mlsSigKey, legacy)).toBe(false);

		const state = stateWithLeaves([
			{ pubkey: accountHex, sigKey: mlsSigKey, extensions: legacy },
			{ pubkey: otherHex, sigKey: new Uint8Array(32).fill(3), extensions: current }
		]);
		expect(getConfirmedAccountPubkeys(state).has(accountHex)).toBe(true);
		expect(getUnconfirmedAccountPubkeys(state).has(accountHex)).toBe(false);
		expect(verifyAccountIdentityProofBytes(accountHex, mlsSigKey, legacyProof)).toBe(false);

		// Mixed forms Staircase does not sign are not accepted either.
		const mixedProofs = [
			await signedLeafProof(false, mlsSigKey, 'marmot.account-identity-proof.v2'), // d tag + current content (pre-release)
			await signedLeafProof(true, mlsSigKey, 'other') // wrong d tag
		];
		for (const mixed of mixedProofs) {
			const mixedState = stateWithLeaves([
				{ pubkey: accountHex, sigKey: mlsSigKey, extensions: buildProofLeafExtensions(mixed, []) }
			]);
			expect(getConfirmedAccountPubkeys(mixedState).has(accountHex)).toBe(false);
			expect(getUnconfirmedAccountPubkeys(mixedState).has(accountHex)).toBe(true);
		}

		// Legacy content without the d tag is also not the legacy wording.
		const noDTagMarmot = finalizeEvent(
			{
				kind: 450,
				created_at: 1_764_000_000,
				tags: accountProofTags(mlsSigKey),
				content: 'Authorize this MLS leaf key for my Marmot account'
			},
			secretKey
		);
		const noDTagExt = buildProofLeafExtensions(
			encodeAccountProof(accountHex, noDTagMarmot.created_at, hexOfToBytes(noDTagMarmot.sig)),
			[]
		);
		expect(
			getUnconfirmedAccountPubkeys(
				stateWithLeaves([{ pubkey: accountHex, sigKey: mlsSigKey, extensions: noDTagExt }])
			).has(accountHex)
		).toBe(true);
	});

	test('all leaves must be proved: current + legacy passes, legacy + unproved leaf warns', async () => {
		const legacy = buildProofLeafExtensions(await signedLeafProof(true), []);
		const secondKey = new Uint8Array(32).fill(4);
		const secondLegacy = buildProofLeafExtensions(await signedLeafProof(true, secondKey), []);
		const bothGood = stateWithLeaves([
			{
				pubkey: accountHex,
				sigKey: mlsSigKey,
				extensions: buildProofLeafExtensions(await signedLeafProof(false), [])
			},
			{ pubkey: accountHex, sigKey: secondKey, extensions: secondLegacy }
		]);
		expect(getConfirmedAccountPubkeys(bothGood).has(accountHex)).toBe(true);

		const partlyProved = stateWithLeaves([
			{ pubkey: accountHex, sigKey: mlsSigKey, extensions: legacy },
			{ pubkey: accountHex, sigKey: secondKey, extensions: [] }
		]);
		expect(getConfirmedAccountPubkeys(partlyProved).has(accountHex)).toBe(false);
		expect(getUnconfirmedAccountPubkeys(partlyProved).has(accountHex)).toBe(true);
	});
});

describe('ownUnprovedLeaf', () => {
	test('returns own leaf only while its proof is missing, and never for other accounts', async () => {
		const proof = await validProof();
		const baseLeaf = {
			credential: { credentialType: 1, identity: new TextEncoder().encode(accountHex) },
			signaturePublicKey: mlsSigKey,
			capabilities: { extensions: [] },
			extensions: [] as LeafNodeExtension[]
		};
		const withLeaf = (leaf: unknown) =>
			({
				privatePath: { leafIndex: 0 },
				ratchetTree: [{ nodeType: nodeTypes.leaf, leaf }, undefined]
			}) as unknown as ClientState;

		expect(ownUnprovedLeaf(withLeaf(baseLeaf), accountHex)?.signaturePublicKey).toEqual(mlsSigKey);
		expect(
			ownUnprovedLeaf(
				withLeaf({ ...baseLeaf, extensions: buildProofLeafExtensions(proof, []) }),
				accountHex
			)
		).toBeNull();
		expect(
			ownUnprovedLeaf(
				withLeaf({
					...baseLeaf,
					credential: { credentialType: 1, identity: new TextEncoder().encode(otherHex) }
				}),
				accountHex
			)
		).toBeNull();
		expect(ownUnprovedLeaf({} as ClientState, accountHex)).toBeNull();
	});
});
