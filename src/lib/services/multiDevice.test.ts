import { describe, expect, test, vi } from 'vitest';

/**
 * Pure-core tests for multiDevice.ts. The MLS encode/decode seam is mocked so
 * `clientState` round-trips as a deterministic base64 of a tiny fake object,
 * and `groupEpoch` reads back the `epoch` the mock stamps. The NIP-44 seal is
 * a plain inverted-cipher stub (confidentiality-only, so any invertible
 * transform is a faithful stand-in for the protocol tests here).
 */

const { encodeMock, decoderMock } = vi.hoisted(() => ({
	encodeMock: vi.fn(),
	decoderMock: vi.fn()
}));

vi.mock('ts-mls', async () => {
	const actual = await vi.importActual<typeof import('ts-mls')>('ts-mls');
	return {
		...actual,
		// Override encode + clientStateDecoder only; real clientStateEncoder,
		// bytesToBase64, base64ToBytes flow through `...actual`.
		encode: encodeMock,
		clientStateDecoder: decoderMock
	};
});

import {
	MULTI_DEVICE_SCHEMA_VERSION,
	composeTombstoneUnion,
	decideGroupDocumentApply,
	decideForkResolution,
	isStaleAdoption,
	classifyChainDescent,
	forkRankAdoptsTheirs,
	stateFingerprint,
	noteStateFingerprint,
	diffLocalAhead,
	diffStaleGroupEpochs,
	isGroupDocumentPublishable,
	documentAddress,
	groupEpoch,
	isNewerTipEvent,
	nextTipCreatedAt,
	metaViewHash,
	planLastResortRepair,
	openDocument,
	publishGroupDocument,
	publishMetaDocument,
	pullDocument,
	nextPullRetryDelayMs,
	pullRetryDelayMs,
	reconcileMetaDocument,
	sealDocument,
	shouldReconcileGroupDocument,
	walkGroupChain,
	buildInventory,
	partitionGapByEpoch,
	planCarryForward,
	type BlobStore,
	type GroupDocument,
	type GroupSnapshot,
	type LastResortKeyPackageEntry,
	type MetaDocument,
	type Nip44Seal,
	type ReconcileTarget,
	type Tombstone,
	type TipGroupPointer,
	type TipPointer,
	DocumentUnsealError,
	MultiDeviceError,
	CHAIN_RETENTION_MS,
	chainTrimStart
} from './multiDevice';
import { nip44 } from 'applesauce-core/helpers/encryption';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { clientStateDecoder } from 'ts-mls';

/** Fake encoder: stamp `{epoch, gid, v}` as UTF-8 bytes. Decoder inverts it and
 * fabricates the GroupContext hashes the epoch fingerprint reads (spec §10). */
function fakeStateBytes(epoch: number, gid: string, v = '0'): Uint8Array {
	return new TextEncoder().encode(JSON.stringify({ epoch, gid, v }));
}

// encode returns the bytes the test's fake state already provides.
encodeMock.mockImplementation((_encoder, state) => state.__bytes);
// decoder returns [state, offset] like ts-mls.
decoderMock.mockImplementation((bytes) => {
	const parsed = JSON.parse(new TextDecoder().decode(bytes));
	const digest = new TextEncoder().encode(`${parsed.gid}:${parsed.v ?? '0'}`);
	return [
		{
			groupContext: {
				epoch: BigInt(parsed.epoch),
				treeHash: digest,
				confirmedTranscriptHash: digest
			}
		},
		bytes.length
	];
});

/** Invertible cipher stand-in for the NIP-44 seal (confidentiality-only). */
function fakeSeal(): Nip44Seal {
	return {
		async encrypt(_pubkey, plaintext) {
			return `enc:${plaintext}`;
		},
		async decrypt(_pubkey, ciphertext) {
			if (!ciphertext.startsWith('enc:')) throw new Error('bad seal');
			return ciphertext.slice(4);
		}
	};
}

const OWNER = 'ab'.repeat(32);

function snapshot(epoch: number, gid: string, cursor = 5, lastCursor?: number): GroupSnapshot {
	return {
		gid,
		state: { __bytes: fakeStateBytes(epoch, gid) } as never,
		coordinatorKey: 'coord:' + gid,
		fetchCursor: cursor,
		lastCursor: lastCursor ?? cursor
	};
}

function groupDoc(epoch: number, gid: string, cursor = 5, prev?: string): GroupDocument {
	return {
		schemaVersion: MULTI_DEVICE_SCHEMA_VERSION,
		type: 'group',
		gid,
		coordinator: 'coord:' + gid,
		issuedAt: 0,
		prev,
		clientState: bytesToBase64Local(fakeStateBytes(epoch, gid)),
		cursor
	};
}

function metaDoc(opts: {
	removed?: Tombstone[];
	lastResortKeyPackage?: LastResortKeyPackageEntry;
}): MetaDocument {
	return { schemaVersion: MULTI_DEVICE_SCHEMA_VERSION, type: 'meta', issuedAt: 0, ...opts };
}

function tombstone(gid: string, epoch: number): Tombstone {
	return { gid, epoch };
}

/** An honest store: derives the address from the bytes it receives. */
function honestStore(blobs?: Map<string, Uint8Array>): BlobStore {
	const store = blobs ?? new Map<string, Uint8Array>();
	return {
		async publish(blob) {
			const sealed = new TextDecoder().decode(blob);
			const address = documentAddress(sealed);
			store.set(address, blob);
			return { address, url: `https://blossom.test/${address}` };
		},
		async fetch(url) {
			const address = url.split('/').pop()!;
			const blob = store.get(address);
			if (!blob) throw new Error('not found: ' + address);
			return blob;
		}
	};
}

describe('tip event ordering', () => {
	test('uses the NIP-01 created_at then event-id order', () => {
		const current = { id: 'b', created_at: 100 };
		expect(isNewerTipEvent({ id: 'a', created_at: 100 }, current)).toBe(true);
		expect(isNewerTipEvent({ id: 'c', created_at: 100 }, current)).toBe(false);
		expect(isNewerTipEvent({ id: 'z', created_at: 101 }, current)).toBe(true);
		expect(isNewerTipEvent({ id: 'a', created_at: 99 }, current)).toBe(false);
	});

	test('a behind clock still dates a write after every tip it built on', () => {
		expect(nextTipCreatedAt(100, 140, 125)).toBe(141);
		expect(nextTipCreatedAt(100, 0, 0)).toBe(100);
	});
});

describe('multiDevice core', () => {
	test('documentAddress is sha256 of the sealed UTF-8 payload', () => {
		const addr = documentAddress('enc:hello');
		expect(addr).toMatch(/^[0-9a-f]{64}$/);
		expect(documentAddress('enc:hello')).not.toBe(documentAddress('enc:world'));
	});

	test('seal/open round-trips a group document', async () => {
		const sealed = await sealDocument(groupDoc(3, 'g1'), fakeSeal(), OWNER);
		const reopened = await openDocument(sealed, fakeSeal(), OWNER);
		expect(reopened.schemaVersion).toBe(MULTI_DEVICE_SCHEMA_VERSION);
		expect(reopened.type).toBe('group');
		if (reopened.type === 'group') {
			expect(reopened.gid).toBe('g1');
			expect(reopened.cursor).toBe(5);
		}
	});

	test('openDocument rejects an unknown schema version', async () => {
		const sealed = await fakeSeal().encrypt(OWNER, '{"schemaVersion":99,"type":"group"}');
		await expect(openDocument(sealed, fakeSeal(), OWNER)).rejects.toThrow(
			/unsupported multi-device schema version/i
		);
	});

	test('openDocument rejects an unknown document type', async () => {
		const sealed = await fakeSeal().encrypt(
			OWNER,
			`{"schemaVersion":${MULTI_DEVICE_SCHEMA_VERSION},"type":"bogus"}`
		);
		await expect(openDocument(sealed, fakeSeal(), OWNER)).rejects.toThrow(/unknown document type/i);
	});

	test('publishGroupDocument seals + content-addresses + threads prev', async () => {
		const store = honestStore();
		const res = await publishGroupDocument({
			group: snapshot(1, 'g1'),
			seal: fakeSeal(),
			dekPubkey: OWNER,
			store,
			prev: 'prevaddr'
		});
		expect(res.address).toMatch(/^[0-9a-f]{64}$/);
		// Round-trips through the honest store and carries prev.
		const pulled = await pullDocument({
			address: res.address,
			store,
			addressToUrl: (a) => `https://blossom.test/${a}`,
			seal: fakeSeal(),
			dekPubkey: OWNER
		});
		if (pulled.type === 'group') expect(pulled.prev).toBe('prevaddr');
	});

	test('publishGroupDocument chains the epoch commit-point document under the live one (spec §10.3)', async () => {
		const blobs = new Map<string, Uint8Array>();
		const store = honestStore(blobs);
		const seal = fakeSeal();
		const result = await publishGroupDocument({
			group: snapshot(5, 'g1', 30),
			seal,
			dekPubkey: OWNER,
			store,
			prev: 'prevaddr',
			commitPoint: { clientState: bytesToBase64Local(fakeStateBytes(5, 'g1', 'cp')), cursor: 12 }
		});
		// The commit point went out as its own document, chained under the live one.
		expect(result.commitPointPublished).toBeDefined();
		expect(result.commitPointPublished!.address).not.toBe(result.address);
		expect(blobs.size).toBe(2);
		const live = await pullDocument({
			address: result.address,
			store,
			addressToUrl: (a) => `https://blossom.test/${a}`,
			seal,
			dekPubkey: OWNER
		});
		const point = await pullDocument({
			address: result.commitPointPublished!.address,
			store,
			addressToUrl: (a) => `https://blossom.test/${a}`,
			seal,
			dekPubkey: OWNER
		});
		if (live.type === 'group' && point.type === 'group') {
			expect(live.prev).toBe(result.commitPointPublished!.address);
			expect(point.prev).toBe('prevaddr');
			// The point carries the Commit's state and cursor — its stream position.
			expect(point.cursor).toBe(12);
			expect(point.clientState).toBe(bytesToBase64Local(fakeStateBytes(5, 'g1', 'cp')));
		}
		// Not yet past the commit point → the live document IS the commit point.
		const single = honestStore();
		const result2 = await publishGroupDocument({
			group: snapshot(5, 'g1', 12),
			seal,
			dekPubkey: OWNER,
			store: single,
			commitPoint: { clientState: bytesToBase64Local(fakeStateBytes(5, 'g1', 'cp')), cursor: 12 }
		});
		expect(result2.commitPointPublished).toBeUndefined();
	});

	test('publishGroupDocument covers own unechoed sends: cursor = max(fetchCursor, lastCursor)', async () => {
		// §4.1 consistent snapshot at ratchet granularity: own sends fold into
		// clientState at send time but advance only lastCursor, so publishing
		// fetchCursor alone would understate the ratchet position.
		const store = honestStore();
		const res = await publishGroupDocument({
			group: snapshot(1, 'g1', 100, 130),
			seal: fakeSeal(),
			dekPubkey: OWNER,
			store
		});
		const pulled = await pullDocument({
			address: res.address,
			store,
			addressToUrl: (a) => `https://blossom.test/${a}`,
			seal: fakeSeal(),
			dekPubkey: OWNER
		});
		if (pulled.type !== 'group') throw new Error('expected a group document');
		expect(pulled.cursor).toBe(130);
	});

	test('publishGroupDocument carries coordinatorRelays hints; omits when absent or empty (spec §4.1)', async () => {
		// Locator hints are the writer's own relay configuration for the
		// coordinator; "no hint" is expressed by omission, never [].
		const store = honestStore();
		const pull = async (address: string) => {
			const pulled = await pullDocument({
				address,
				store,
				addressToUrl: (a) => `https://blossom.test/${a}`,
				seal: fakeSeal(),
				dekPubkey: OWNER
			});
			if (pulled.type !== 'group') throw new Error('expected a group document');
			return pulled;
		};
		const hints = ['wss://relay.example.com', 'wss://backup.example.com'];

		const withHints = await publishGroupDocument({
			group: { ...snapshot(1, 'g1'), coordinatorRelays: hints },
			seal: fakeSeal(),
			dekPubkey: OWNER,
			store
		});
		expect((await pull(withHints.address)).coordinatorRelays).toEqual(hints);

		for (const relays of [undefined, []] as (string[] | undefined)[]) {
			const without = await publishGroupDocument({
				group: { ...snapshot(1, 'g1'), coordinatorRelays: relays },
				seal: fakeSeal(),
				dekPubkey: OWNER,
				store
			});
			expect((await pull(without.address)).coordinatorRelays).toBeUndefined();
		}
	});

	test('publishGroupDocument rejects a store that lies about the address', async () => {
		const store: BlobStore = {
			async publish() {
				return { address: '0'.repeat(64), url: 'https://x' };
			},
			async fetch() {
				return new Uint8Array();
			}
		};
		await expect(
			publishGroupDocument({
				group: snapshot(1, 'g1'),
				seal: fakeSeal(),
				dekPubkey: OWNER,
				store
			})
		).rejects.toThrow(/does not match sha256/i);
	});

	test('publishMetaDocument carries removed + lastResortKeyPackage', async () => {
		const store = honestStore();
		const res = await publishMetaDocument({
			seal: fakeSeal(),
			dekPubkey: OWNER,
			store,
			removed: [tombstone('g', 3)],
			lastResortKeyPackage: {
				keyPackage: 'kp',
				privateKeyPackage: 'pkp',
				coordinators: ['c1', 'c2']
			}
		});
		const pulled = await pullDocument({
			address: res.address,
			store,
			addressToUrl: (a) => `https://blossom.test/${a}`,
			seal: fakeSeal(),
			dekPubkey: OWNER
		});
		expect(pulled.type).toBe('meta');
		if (pulled.type === 'meta') {
			expect(pulled.removed).toContainEqual(tombstone('g', 3));
			expect(pulled.lastResortKeyPackage?.keyPackage).toBe('kp');
			// Coordinator association round-trips (spec §11.5 extension) so linked
			// devices restore the kp's per-coordinator publish state.
			expect(pulled.lastResortKeyPackage?.coordinators).toEqual(['c1', 'c2']);
		}
	});

	test('pullDocument rejects a blob whose hash != advertised address', async () => {
		const realSealed = await sealDocument(groupDoc(1, 'g1'), fakeSeal(), OWNER);
		const store: BlobStore = {
			async publish() {
				return { address: '', url: '' };
			},
			async fetch() {
				return new TextEncoder().encode(realSealed);
			}
		};
		await expect(
			pullDocument({
				address: '0'.repeat(64),
				store,
				addressToUrl: (a) => `https://blossom.test/${a}`,
				seal: fakeSeal(),
				dekPubkey: OWNER
			})
		).rejects.toThrow(/address mismatch/i);
	});

	test('groupEpoch reads the epoch from a group document clientState', () => {
		expect(groupEpoch(groupDoc(4, 'g1'))).toBe(4n);
	});
});

// ---------------------------------------------------------------------------
// Reconciliation
// ---------------------------------------------------------------------------

/**
 * Build a `ReconcileTarget` over an in-memory `gid → epoch` map. Mirrors the
 * service semantics: seed when absent, fast-forward on strictly-newer, skip
 * otherwise; drop on a tombstone whose epoch ≥ local, ignore stale/unknown.
 * Tracks the last-resort key package in-memory (idempotent by value).
 */
function makeTarget(
	local: Map<string, bigint>,
	opts?: { lastResort?: LastResortKeyPackageEntry }
): ReconcileTarget {
	let heldLastResort = opts?.lastResort;
	return {
		localEpoch(gid) {
			return local.get(gid);
		},
		async applyGroupDocument(doc) {
			const localE = local.get(doc.gid);
			const incoming = groupEpoch(doc);
			let outcome: 'seeded' | 'fast-forwarded' | 'skipped';
			if (localE === undefined) outcome = 'seeded';
			else if (incoming !== undefined && incoming > localE) outcome = 'fast-forwarded';
			else outcome = 'skipped';
			if (outcome !== 'skipped' && incoming !== undefined) local.set(doc.gid, incoming);
			return outcome;
		},
		async applyTombstone(t) {
			const localE = local.get(t.gid);
			if (localE === undefined) return 'ignored';
			if (BigInt(t.epoch) < localE) return 'ignored'; // stale
			local.delete(t.gid);
			return 'dropped';
		},
		async loadLastResortKeyPackage(entry) {
			if (heldLastResort?.keyPackage === entry.keyPackage) return false; // already held
			heldLastResort = entry;
			return true;
		}
	};
}

describe('group reconciliation via ReconcileTarget.applyGroupDocument (spec §8)', () => {
	test('seeds missing, fast-forwards newer, skips equal-or-older', async () => {
		const local = new Map<string, bigint>([
			['present-old', 1n],
			['present-equal', 5n],
			['present-newer', 9n]
		]);
		const target = makeTarget(local);
		// missing=2 → seed; present-old=3>1 → ff; present-equal=5=5 → skip; present-newer=7<9 → skip.
		expect(await target.applyGroupDocument(groupDoc(2, 'missing'))).toBe('seeded');
		expect(await target.applyGroupDocument(groupDoc(3, 'present-old'))).toBe('fast-forwarded');
		expect(await target.applyGroupDocument(groupDoc(5, 'present-equal'))).toBe('skipped');
		expect(await target.applyGroupDocument(groupDoc(7, 'present-newer'))).toBe('skipped');
	});

	test('a strictly-older document is skipped, never downgrading local epoch (§8)', async () => {
		const local = new Map<string, bigint>([['g', 5n]]);
		const outcome = await makeTarget(local).applyGroupDocument(groupDoc(2, 'g'));
		expect(outcome).toBe('skipped');
		expect(local.get('g')).toBe(5n); // unchanged
	});
});

describe('decideGroupDocumentApply (spec §8 forward-only + spec §10 detection)', () => {
	const FP = '5:aa:bb';

	test('seed when absent, fast-forward strictly newer, skip older or undecodable', () => {
		expect(decideGroupDocumentApply({ incomingEpoch: 2n, localEpoch: undefined })).toBe('seeded');
		expect(decideGroupDocumentApply({ incomingEpoch: 6n, localEpoch: 5n })).toBe('fast-forwarded');
		expect(decideGroupDocumentApply({ incomingEpoch: 4n, localEpoch: 5n })).toBe('skipped');
		// Undecodable is advisory garbage — never installs, never adopts.
		expect(decideGroupDocumentApply({ incomingEpoch: undefined, localEpoch: undefined })).toBe(
			'skipped'
		);
	});

	test('equal epoch + same fingerprint is converged, never an owed push', () => {
		expect(
			decideGroupDocumentApply({
				incomingEpoch: 5n,
				localEpoch: 5n,
				incomingFingerprint: FP,
				localFingerprint: FP
			})
		).toBe('converged');
	});

	test('equal epoch + different fingerprints is the §10 fork signal', () => {
		expect(
			decideGroupDocumentApply({
				incomingEpoch: 5n,
				localEpoch: 5n,
				incomingFingerprint: '5:aa:cc',
				localFingerprint: FP
			})
		).toBe('fork');
		// A pre-fingerprint document cannot be compared — treated as a fork and
		// resolved by the deterministic tier order, never adopted blind.
		expect(decideGroupDocumentApply({ incomingEpoch: 5n, localEpoch: 5n })).toBe('fork');
	});
});

describe('isStaleAdoption (the adoption gate under the lock, spec §8/§10)', () => {
	test('fast-forward needs strictly newer; a fork adoption takes equal-or-newer', () => {
		// Normal fast-forward: only strictly newer adopts.
		expect(isStaleAdoption(6n, 5n, false)).toBe(false);
		expect(isStaleAdoption(5n, 5n, false)).toBe(true);
		expect(isStaleAdoption(4n, 5n, false)).toBe(true);
		// §10 fork adoption: equal (the exception) AND newer (the chain-jump case).
		expect(isStaleAdoption(5n, 5n, true)).toBe(false);
		expect(isStaleAdoption(7n, 5n, true)).toBe(false);
		expect(isStaleAdoption(4n, 5n, true)).toBe(true);
	});
});

describe('stateFingerprint (spec §10 detection)', () => {
	test('constant within an epoch; different branches differ', () => {
		const state = (epoch: number, gid: string, v: string) =>
			clientStateDecoder(fakeStateBytes(epoch, gid, v), 0)![0];
		// Same branch: re-published copies of one state share the fingerprint.
		expect(stateFingerprint(state(5, 'g1', 'a'))).toBe(stateFingerprint(state(5, 'g1', 'a')));
		// Two Commits from one base epoch (different v) differ — the fork signal.
		expect(stateFingerprint(state(5, 'g1', 'a'))).not.toBe(stateFingerprint(state(5, 'g1', 'b')));
	});

	test('noteStateFingerprint reuses the held map when the epoch fingerprint is unchanged', () => {
		const at = (epoch: number, v: string) =>
			clientStateDecoder(fakeStateBytes(epoch, 'g1', v), 0)![0];
		const held = noteStateFingerprint(undefined, at(5, 'a'));
		expect(noteStateFingerprint(held, at(5, 'a'))).toBe(held);
		const moved = noteStateFingerprint(held, at(6, 'b'));
		expect(moved).not.toBe(held);
		expect(moved['6']).toBe(stateFingerprint(at(6, 'b')));
	});
});

describe('decideForkResolution (spec §10 resolution: evidence over rank)', () => {
	const INCOMING = '5:aa:cc';
	const LOCAL = '5:aa:bb';

	test('the coordinator-order mark decides and the rank is never consulted', async () => {
		const rank = vi.fn(() => true);
		expect(
			await decideForkResolution({
				forkEpoch: '5',
				incomingFingerprint: INCOMING,
				branch: { kind: 'live', sinceEpoch: '5' },
				rank
			})
		).toEqual({ adopt: false, by: 'coordinator-order' });
		expect(
			await decideForkResolution({
				forkEpoch: '5',
				incomingFingerprint: INCOMING,
				branch: { kind: 'dead', sinceEpoch: '5' },
				rank
			})
		).toEqual({ adopt: true, by: 'coordinator-order' });
		expect(rank).not.toHaveBeenCalled();
	});

	test('the third-party verdict decides where no mark exists', async () => {
		const rank = vi.fn(() => true);
		expect(
			await decideForkResolution({
				forkEpoch: '5',
				incomingFingerprint: INCOMING,
				verdict: true,
				rank
			})
		).toEqual({ adopt: true, by: 'third-party' });
		expect(rank).not.toHaveBeenCalled();
	});

	test('a recorded decision stands against the rank; the rank alone decides otherwise', async () => {
		// The recorded winner is OURS — a replayed loser that outranks it still loses.
		expect(
			await decideForkResolution({
				forkEpoch: '5',
				incomingFingerprint: INCOMING,
				recorded: { epoch: '5', fingerprint: LOCAL, by: 'third-party' },
				localFingerprint: LOCAL,
				rank: () => true
			})
		).toEqual({ adopt: false, by: 'third-party' });
		// The recorded winner is the incoming — adopted despite a rank that says otherwise.
		expect(
			await decideForkResolution({
				forkEpoch: '5',
				incomingFingerprint: INCOMING,
				recorded: { epoch: '5', fingerprint: INCOMING, by: 'rank' },
				rank: () => false
			})
		).toEqual({ adopt: true, by: 'rank' });
		// A record for ANOTHER fork epoch binds nothing — that fork's rank decides.
		expect(
			await decideForkResolution({
				forkEpoch: '5',
				incomingFingerprint: INCOMING,
				recorded: { epoch: '4', fingerprint: LOCAL, by: 'third-party' },
				rank: () => true
			})
		).toEqual({ adopt: true, by: 'rank' });
	});

	test('a recorded fingerprint stored at the wrong epoch is ignored and rank decides', async () => {
		// Pre-fix builds stored the resolving state's current-epoch fingerprint (1e = 30)
		// under the fork epoch key (8): it must never bind as a keep-ours vote.
		const rank = vi.fn(() => true);
		expect(
			await decideForkResolution({
				forkEpoch: '8',
				incomingFingerprint: '8:theirs',
				localFingerprint: '8:ours',
				recorded: { epoch: '8', fingerprint: '1e:old-current-fp', by: 'third-party' },
				rank
			})
		).toEqual({ adopt: true, by: 'rank' });
		expect(rank).toHaveBeenCalledTimes(1);
	});

	test('a branch mark only speaks for its own sinceEpoch, not a different forkEpoch', async () => {
		const rank = vi.fn(() => true);
		expect(
			await decideForkResolution({
				forkEpoch: '8',
				incomingFingerprint: INCOMING,
				branch: { kind: 'live', sinceEpoch: '137' },
				rank
			})
		).toEqual({ adopt: true, by: 'rank' });
		expect(rank).toHaveBeenCalledTimes(1);
	});

	test('a recorded fork-epoch winner matches later documents via fork-epoch fingerprints or falls back safely', async () => {
		// Incoming branch fingerprint at fork epoch 8 still equals recorded winner even
		// when the incoming document itself has moved on to a later epoch (caller passes
		// the chain-derived fork-epoch fingerprint, not the doc's epoch-30 fingerprint).
		expect(
			await decideForkResolution({
				forkEpoch: '8',
				incomingFingerprint: '8:winner',
				localFingerprint: '8:ours',
				recorded: { epoch: '8', fingerprint: '8:winner', by: 'third-party' },
				rank: () => false
			})
		).toEqual({ adopt: true, by: 'third-party' });

		// Fork-epoch fingerprint of the incoming branch unavailable on a trimmed
		// chain: our branch is still the recorded winner iff recorded fp is ours.
		expect(
			await decideForkResolution({
				forkEpoch: '8',
				localFingerprint: '8:ours',
				recorded: { epoch: '8', fingerprint: '8:ours', by: 'rank' },
				rank: () => true
			})
		).toEqual({ adopt: false, by: 'rank' });

		// Neither fork-epoch fingerprint known → commutative rank decides, never a
		// blind keep-ours loop from a mismatched current-epoch fingerprint.
		const rank = vi.fn(() => true);
		expect(
			await decideForkResolution({
				forkEpoch: '8',
				recorded: { epoch: '8', fingerprint: '30:old-current-fp', by: 'third-party' },
				rank
			})
		).toEqual({ adopt: true, by: 'rank' });
		expect(rank).toHaveBeenCalledTimes(1);
	});
});

describe('classifyChainDescent (spec §8 descent check)', () => {
	const held = { '3': 'fp3', '4': 'fp4' };

	test('through our current state = advance; through an earlier held state = fork; else unknown', () => {
		// The chain passes through our state at our epoch (local 4): plain advance.
		expect(
			classifyChainDescent(
				[
					{ epoch: 5n, fingerprint: 'fp5' },
					{ epoch: 4n, fingerprint: 'fp4' }
				],
				held,
				4n
			)
		).toBe('descends');
		// The chain meets a state we held at epoch 3 and jumps over our epoch 4:
		// a fork that has moved on — the returned epoch is the racing Commits'
		// produced epoch (base + 1), the decision/rank key, not the shared base.
		expect(
			classifyChainDescent(
				[
					{ epoch: 6n, fingerprint: 'fp6' },
					{ epoch: 5n, fingerprint: 'fp5' },
					{ epoch: 3n, fingerprint: 'fp3' }
				],
				held,
				4n
			)
		).toEqual({ kind: 'forkedAt', epoch: 4n });
		// No shared epoch found (unreadable / not available to check): forward-only.
		expect(classifyChainDescent([{ epoch: 6n, fingerprint: 'fp6' }], held, 4n)).toBe('unknown');
		expect(classifyChainDescent([{ epoch: 3n, fingerprint: 'not-fp3' }], held, 4n)).toBe('unknown');
	});
});

describe('forkRankAdoptsTheirs (spec §10.3: commit-point rank)', () => {
	test('with commit-point docs the LOWER Commit cursor wins — coordinator order', () => {
		// Ours landed at cursor 5, theirs at 9 — ours committed first. Their live
		// documents rank the other way (the writer synced more) and must not matter.
		const ours = {
			commit: { cursor: 5, address: '0'.repeat(64) },
			live: { cursor: 20, address: 'z'.repeat(64) }
		};
		const theirs = {
			commit: { cursor: 9, address: 'z'.repeat(64) },
			live: { cursor: 30, address: 'z'.repeat(64) }
		};
		expect(forkRankAdoptsTheirs(ours, theirs)).toBe(false);
		expect(forkRankAdoptsTheirs(theirs, ours)).toBe(true);
	});

	test('commit tie → greater address; no commit docs → the live-document rank', () => {
		const a = { commit: { cursor: 5, address: '0'.repeat(64) } };
		const b = { commit: { cursor: 5, address: 'f'.repeat(64) } };
		expect(forkRankAdoptsTheirs(a, b)).toBe(true);
		expect(forkRankAdoptsTheirs(b, a)).toBe(false);
		// Where a side has no document at the fork epoch the live documents decide:
		// HIGHER cursor wins (the pre-commit-point shared floor), then address.
		const ours = { live: { cursor: 10, address: 'z'.repeat(64) } };
		const theirs = { live: { cursor: 11, address: '0'.repeat(64) } };
		expect(forkRankAdoptsTheirs(ours, theirs)).toBe(true);
		expect(forkRankAdoptsTheirs(theirs, ours)).toBe(false);
		const low = { live: { cursor: 10, address: '0'.repeat(64) } };
		const high = { live: { cursor: 10, address: 'f'.repeat(64) } };
		expect(forkRankAdoptsTheirs(low, high)).toBe(true);
		// Unrankable sides (no live document identity) default to adopting the
		// incoming — the liveness floor both reference implementations share.
		expect(forkRankAdoptsTheirs({}, theirs)).toBe(true);
		expect(forkRankAdoptsTheirs(theirs, {})).toBe(true);
	});
});

describe('fetch liveness (spec §8: a failed fetch is never reconciled)', () => {
	const ADDRESS = 'a'.repeat(64);
	const NOW = 1_000_000;

	test('pullRetryDelayMs backs off 5s → 15s → 45s → 135s → 5min cap', () => {
		expect(pullRetryDelayMs(1)).toBe(5_000);
		expect(pullRetryDelayMs(2)).toBe(15_000);
		expect(pullRetryDelayMs(3)).toBe(45_000);
		expect(pullRetryDelayMs(4)).toBe(135_000);
		expect(pullRetryDelayMs(10)).toBe(300_000);
	});

	test('nextPullRetryDelayMs arms for the SOONEST due pull, not the latest', () => {
		const now = 1_000_000;
		const overdue = { address: 'a', attempts: 1, lastAttemptAt: now - 5_000 };
		const later = { address: 'b', attempts: 4, lastAttemptAt: now };
		expect(nextPullRetryDelayMs([overdue, later], now)).toBe(0); // overdue fires now
		expect(nextPullRetryDelayMs([later, overdue], now)).toBe(0); // order-independent
		expect(nextPullRetryDelayMs([later], now)).toBe(135_000);
	});

	test('a changed tip address always fetches; unchanged is a no-op only when healthy', () => {
		expect(
			shouldReconcileGroupDocument({
				lastSeenAddress: 'b'.repeat(64),
				tipAddress: ADDRESS,
				now: NOW
			})
		).toBe(true);
		expect(
			shouldReconcileGroupDocument({ lastSeenAddress: ADDRESS, tipAddress: ADDRESS, now: NOW })
		).toBe(false);
	});

	test('a failed pull retries the SAME address past backoff (the incident regression)', () => {
		const unresolved = { address: ADDRESS, attempts: 1, lastAttemptAt: NOW - 4_999 };
		// Not yet due → skip this attempt…
		expect(
			shouldReconcileGroupDocument({
				lastSeenAddress: ADDRESS,
				tipAddress: ADDRESS,
				unresolved,
				now: NOW
			})
		).toBe(false);
		// …due → retry despite the unchanged tip address.
		expect(
			shouldReconcileGroupDocument({
				lastSeenAddress: ADDRESS,
				tipAddress: ADDRESS,
				unresolved,
				now: NOW + 1
			})
		).toBe(true);
	});

	test('a tip that moved past the failed address fetches immediately', () => {
		expect(
			shouldReconcileGroupDocument({
				lastSeenAddress: ADDRESS,
				tipAddress: 'b'.repeat(64),
				unresolved: { address: ADDRESS, attempts: 3, lastAttemptAt: NOW },
				now: NOW
			})
		).toBe(true);
	});
});

describe('reconcileMetaDocument (spec §8 case 4, §11.5)', () => {
	test('a tombstone drops the local group on reconcile', async () => {
		const local = new Map<string, bigint>([['g', 3n]]);
		const res = await reconcileMetaDocument(
			makeTarget(local),
			metaDoc({ removed: [tombstone('g', 3)] })
		);
		expect(res.dropped).toContainEqual(tombstone('g', 3));
		expect(res.ignored).toHaveLength(0);
		expect(local.has('g')).toBe(false);
	});

	test('a stale tombstone (epoch below local) is ignored (§8 anti-downgrade)', async () => {
		const local = new Map<string, bigint>([['g', 5n]]);
		const res = await reconcileMetaDocument(
			makeTarget(local),
			metaDoc({ removed: [tombstone('g', 3)] })
		);
		expect(res.dropped).toHaveLength(0);
		expect(res.ignored).toContainEqual(tombstone('g', 3));
		expect(local.get('g')).toBe(5n); // retained
	});

	test('a tombstone for an unknown group is ignored', async () => {
		const local = new Map<string, bigint>([]);
		const res = await reconcileMetaDocument(
			makeTarget(local),
			metaDoc({ removed: [tombstone('unknown', 9)] })
		);
		expect(res.dropped).toHaveLength(0);
		expect(res.ignored).toContainEqual(tombstone('unknown', 9));
	});

	test('absence from removed is not removal (spec §8)', async () => {
		const local = new Map<string, bigint>([['g', 3n]]);
		const res = await reconcileMetaDocument(makeTarget(local), metaDoc({ removed: [] }));
		expect(res.dropped).toHaveLength(0);
		expect(local.get('g')).toBe(3n); // retained
	});

	test('loads the last-resort key package, idempotent on re-expose (§11.5)', async () => {
		const local = new Map<string, bigint>();
		const target = makeTarget(local);
		const entry: LastResortKeyPackageEntry = { keyPackage: 'kp1', privateKeyPackage: 'pkp1' };
		const r1 = await reconcileMetaDocument(target, metaDoc({ lastResortKeyPackage: entry }));
		expect(r1.keyPackageLoaded).toBe(true);
		const r2 = await reconcileMetaDocument(target, metaDoc({ lastResortKeyPackage: entry }));
		expect(r2.keyPackageLoaded).toBe(false); // already held
	});
});

describe('composeTombstoneUnion (spec §10.5)', () => {
	test('merges own pending + adopted, dedupes by gid keeping highest epoch', () => {
		const union = composeTombstoneUnion(
			[tombstone('a', 2), tombstone('b', 5)],
			[tombstone('a', 4), tombstone('c', 1)],
			[]
		);
		expect(union.sort((x, y) => (x.gid < y.gid ? -1 : 1))).toEqual([
			tombstone('a', 4),
			tombstone('b', 5),
			tombstone('c', 1)
		]);
	});

	test('XOR: a gid present locally is alive, its tombstone is dropped (§10 resurrection)', () => {
		const union = composeTombstoneUnion([tombstone('alive', 3)], [], ['alive']);
		expect(union).toEqual([]);
	});

	test('empty inputs yield an empty union', () => {
		expect(composeTombstoneUnion([], [], [])).toEqual([]);
	});
});

describe('walkGroupChain (spec §8.5)', () => {
	async function buildChain(epochs: { epoch: number; cursor: number }[], gid = 'g1') {
		const seal = fakeSeal();
		const store = honestStore();
		let prev: string | undefined;
		let tip = '';
		// Oldest-first; each doc links to the prior via `prev` (spec §4.1).
		for (const { epoch, cursor } of epochs) {
			const sealed = await sealDocument(groupDoc(epoch, gid, cursor, prev), seal, OWNER);
			const address = documentAddress(sealed);
			await store.publish(new TextEncoder().encode(sealed));
			prev = address;
			tip = address;
		}
		return { seal, store, tip };
	}

	test('walks prev chain, one gen-0 step per newer epoch, sorted ascending by cursor', async () => {
		const { seal, store, tip } = await buildChain([
			{ epoch: 1, cursor: 10 },
			{ epoch: 2, cursor: 20 },
			{ epoch: 3, cursor: 30 }
		]);
		const chain = await walkGroupChain({
			tipAddress: tip,
			groupId: 'g1',
			localEpoch: 0n,
			store,
			addressToUrl: (a) => `https://x/${a}`,
			seal,
			dekPubkey: OWNER
		});
		expect(chain.map((s) => Number(s.epoch))).toEqual([1, 2, 3]);
		expect(chain.map((s) => s.cursor)).toEqual([10, 20, 30]);
		expect(chain[2]!.address).toBe(tip); // tip is the newest step
	});

	test('stops once it reaches localEpoch (excludes local-and-older)', async () => {
		const { seal, store, tip } = await buildChain([
			{ epoch: 1, cursor: 10 },
			{ epoch: 2, cursor: 20 },
			{ epoch: 3, cursor: 30 }
		]);
		const chain = await walkGroupChain({
			tipAddress: tip,
			groupId: 'g1',
			localEpoch: 2n, // local at epoch 2 → only epoch 3 is strictly newer
			store,
			addressToUrl: (a) => `https://x/${a}`,
			seal,
			dekPubkey: OWNER
		});
		expect(chain.map((s) => Number(s.epoch))).toEqual([3]);
	});

	test('keeps the oldest (smallest cursor = gen-0) doc per epoch', async () => {
		// epoch 2 published twice: cursor 20 (gen-0) then cursor 25 (advanced
		// ratchet). A newer same-epoch doc cannot decrypt that epoch's earlier
		// messages (MLS forward secrecy), so the walk keeps cursor 20.
		const seal = fakeSeal();
		const store = honestStore();
		const put = async (doc: GroupDocument) => {
			const sealed = await sealDocument(doc, seal, OWNER);
			await store.publish(new TextEncoder().encode(sealed));
			return documentAddress(sealed);
		};
		const a1 = await put(groupDoc(1, 'g1', 10));
		const a2a = await put(groupDoc(2, 'g1', 20, a1));
		const a2b = await put(groupDoc(2, 'g1', 25, a2a));
		const tip = await put(groupDoc(3, 'g1', 30, a2b));

		const chain = await walkGroupChain({
			tipAddress: tip,
			groupId: 'g1',
			localEpoch: 0n,
			store,
			addressToUrl: (a) => `https://x/${a}`,
			seal,
			dekPubkey: OWNER
		});
		const epoch2 = chain.filter((s) => Number(s.epoch) === 2);
		expect(epoch2).toHaveLength(1);
		expect(epoch2[0]!.cursor).toBe(20);
	});

	test('stops at a meta doc or a different group (per-gid chain)', async () => {
		const { seal, store, tip } = await buildChain([{ epoch: 1, cursor: 10 }], 'g1');
		const chain = await walkGroupChain({
			tipAddress: tip,
			groupId: 'g-other', // different gid → the tip doc is not this group's
			localEpoch: 0n,
			store,
			addressToUrl: (a) => `https://x/${a}`,
			seal,
			dekPubkey: OWNER
		});
		expect(chain).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// Chained catch-up gap partitioning (spec §8.5)
// ---------------------------------------------------------------------------

/** The catch-up replay pairs `states[i]` with `ranges[i]`: range i covers
 * `(boundaries[i], boundaries[i+1]]` and decrypts with that epoch's gen-0
 * ClientState. The caller's boundaries end at the tip document's cursor (no
 * +Infinity sentinel), so the tip state is never used for replay; these tests
 * also exercise the generic +Infinity form to pin the half-open semantics. */
function gapMsg(cursor: number): { cursor: number; opaqueMessageBase64: string } {
	return { cursor, opaqueMessageBase64: `m${cursor}` };
}

describe('partitionGapByEpoch (spec §8.5 replay boundaries)', () => {
	test('partitions the gap by chain cursor, every message in exactly one range', () => {
		// decryptFrontier=100; chain epochs at cursors 150, 200 → 3 states (local + 2).
		const boundaries = [100, 150, 200, Number.POSITIVE_INFINITY];
		const gap = [gapMsg(110), gapMsg(150), gapMsg(175), gapMsg(200), gapMsg(250)];
		const ranges = partitionGapByEpoch(gap, boundaries);
		expect(ranges).toHaveLength(3); // boundaries.length - 1 === states.length
		expect(ranges[0]!.messages.map((m) => m.cursor)).toEqual([110, 150]); // (100,150]
		expect(ranges[1]!.messages.map((m) => m.cursor)).toEqual([175, 200]); // (150,200]
		expect(ranges[2]!.messages.map((m) => m.cursor)).toEqual([250]); // (200,∞]
		// No message is dropped or duplicated across ranges.
		const all = ranges.flatMap((r) => r.messages.map((m) => m.cursor));
		expect(all).toEqual([110, 150, 175, 200, 250]);
	});

	test('half-open (lo, hi]: cursor == lo excluded, cursor == hi included', () => {
		// cursor 100 == decryptFrontier: already processed, must NOT replay.
		// cursor 150 == first chain boundary: belongs to the epoch that just ended,
		// so it lands in range 0 (the local epoch's tail), not range 1.
		const boundaries = [100, 150, Number.POSITIVE_INFINITY];
		const ranges = partitionGapByEpoch([gapMsg(100), gapMsg(150)], boundaries);
		expect(ranges[0]!.messages.map((m) => m.cursor)).toEqual([150]);
		expect(ranges[1]!.messages.map((m) => m.cursor)).toEqual([]);
	});

	test("the +Infinity sentinel captures the tip epoch's tail", () => {
		const boundaries = [0, Number.POSITIVE_INFINITY];
		const ranges = partitionGapByEpoch([gapMsg(1), gapMsg(999_999)], boundaries);
		expect(ranges).toHaveLength(1);
		expect(ranges[0]!.hi).toBe(Number.POSITIVE_INFINITY);
		expect(ranges[0]!.messages.map((m) => m.cursor)).toEqual([1, 999_999]);
	});

	test('returns a (possibly empty) range per epoch so the caller can index states[]', () => {
		// An epoch with no messages in its window still gets a range — the caller
		// skips empty ranges but relies on `ranges[i]` pairing with `states[i]`.
		const boundaries = [0, 10, 20, Number.POSITIVE_INFINITY];
		const ranges = partitionGapByEpoch([gapMsg(25)], boundaries);
		expect(ranges.map((r) => r.messages.length)).toEqual([0, 0, 1]);
	});

	test('empty gap yields empty ranges (one per epoch, no messages)', () => {
		const ranges = partitionGapByEpoch([], [5, 10, Number.POSITIVE_INFINITY]);
		expect(ranges).toHaveLength(2);
		expect(ranges.every((r) => r.messages.length === 0)).toBe(true);
	});

	test('caller bounds the replay at the tip cursor: the tail is left to live delivery', () => {
		// Regression for the shared-leaf ratchet-divergence incident:
		// catchUpGroupFromChain builds [decryptFrontier, ...chainCursors] with NO
		// +Infinity sentinel (spec §8.5 partition invariant). Messages past the
		// tip document's cursor belong to live delivery, which both stores AND
		// ratchets them; replay-merging them first would trip live ingestion's
		// cursor dedup and silently skip ratcheting them — leaving the ratchet
		// behind under a current-looking cursor ("Desired gen in the past" on
		// every subsequent send seen by siblings).
		const boundaries = [100, 150, 200]; // decryptFrontier=100; tip chain cursor=200
		const gap = [gapMsg(110), gapMsg(150), gapMsg(175), gapMsg(200), gapMsg(250)];
		const ranges = partitionGapByEpoch(gap, boundaries);
		expect(ranges).toHaveLength(2);
		const replayed = ranges.flatMap((r) => r.messages.map((m) => m.cursor));
		expect(replayed).toEqual([110, 150, 175, 200]); // 250 excluded: live delivery owns it
	});
});

// ts-mls's real bytesToBase64 is preserved by the mock, but tests here construct
// state bytes directly — import lazily to avoid circular import ordering issues.
function bytesToBase64Local(bytes: Uint8Array): string {
	// ponytail: standard base64, matches ts-mls's bytesToBase64 for these inputs.
	let bin = '';
	for (const b of bytes) bin += String.fromCharCode(b);
	return btoa(bin);
}

describe('NIP-44 large-payload seal (nostr-tools override guard)', () => {
	// Regression guard for the `pnpm.overrides.nostr-tools` pin in package.json.
	// The multi-device seal reaches NIP-44 through applesauce-core's re-export
	// (`PrivateKeySigner` does `import { nip44 } from "applesauce-core/helpers/encryption"`,
	// which is `export { nip44 } from "nostr-tools"`). Applesauce pins
	// nostr-tools ~2.19 transitively — whose NIP-44 caps plaintext at 65535 bytes —
	// so a large MLS group-state document blew up as
	// `re-publish failed: invalid plaintext size: must be between 1 and 65535 bytes`.
	// The override forces the whole tree onto 2.23.9 (extended 6-byte length prefix,
	// 4 GB ceiling). If it is removed, this re-export re-binds to ~2.19 and throws.
	test('applesauce-core nip44 re-export encrypts + round-trips a >64 KB plaintext', async () => {
		const sk = generateSecretKey();
		const conversationKey = nip44.v2.utils.getConversationKey(sk, getPublicKey(sk));
		// 70 KB — comfortably past the old 65535-byte ceiling.
		const plaintext = 'x'.repeat(70_000);
		const payload = nip44.v2.encrypt(plaintext, conversationKey);
		expect(payload).not.toBe(plaintext);
		expect(nip44.v2.decrypt(payload, conversationKey)).toBe(plaintext);
	});
});

// ---------------------------------------------------------------------------
// Tip inventory (spec §4.3 XOR, §6)
// ---------------------------------------------------------------------------

function tipGroup(gid: string, address: string): TipGroupPointer {
	return { gid, address };
}

function tipOf(groups: TipGroupPointer[], metaAddress?: string): TipPointer {
	return { groups, metaAddress, servers: ['https://x'] };
}

describe('buildInventory (spec §4.3: live XOR tombstoned, never both at a tip)', () => {
	test('overlays re-sealed addresses onto fetched tip slots', () => {
		const pointer = tipOf([tipGroup('g1', 'old-addr')]);
		const inv = buildInventory(pointer, [tipGroup('g1', 'new-addr')], new Set());
		expect(inv).toEqual([tipGroup('g1', 'new-addr')]);
	});

	test('adds a re-sealed gid absent from the fetched tip (new group / stale peer)', () => {
		const pointer = tipOf([tipGroup('g1', 'a1')]);
		const inv = buildInventory(pointer, [tipGroup('g2', 'a2')], new Set());
		expect(inv).toEqual([tipGroup('g1', 'a1'), tipGroup('g2', 'a2')]);
	});

	test('drops a tombstoned gid from the fetched tip (§4.3)', () => {
		const pointer = tipOf([tipGroup('g1', 'a1'), tipGroup('g2', 'a2')]);
		const inv = buildInventory(pointer, [], new Set(['g1']));
		expect(inv).toEqual([tipGroup('g2', 'a2')]);
	});

	test('drops a tombstoned gid even when it was just re-sealed (§4.3 wins)', () => {
		// A soft-deleted gid that also appears in the re-seal set (e.g. a stale
		// peer tip carried it live) must still leave the inventory — §4.3 is the
		// single source of truth enforced once here.
		const pointer = tipOf([tipGroup('g1', 'old')]);
		const inv = buildInventory(pointer, [tipGroup('g1', 'fresh')], new Set(['g1']));
		expect(inv).toEqual([]);
	});

	test('empty inputs yield an empty inventory', () => {
		expect(buildInventory(tipOf([]), [], new Set())).toEqual([]);
	});
});

/**
 * Regression guard for the tombstone carry-forward fix in `publish` (§10.5).
 * The publish path computes `removed = compose(pending, carried, live)`, then
 * persists `removed` back as the new `carried`. The invariant that makes that
 * correct is idempotency: re-feeding the published union as `carried` (with no
 * new pending) reproduces the same union. If this fails, a meta-only republish
 * would silently drop tombstones fleet-wide — the original bug.
 */
describe('tombstone carry-forward idempotency (§10.5 durability)', () => {
	test('a published tombstone survives a subsequent meta-only republish', () => {
		// Publish 1: own soft-delete of G at epoch 5, nothing live.
		const published = composeTombstoneUnion([tombstone('g', 5)], [], []);
		expect(published).toContainEqual(tombstone('g', 5));
		// Publish 2: no new pending, the published union is now `carried`. G is still
		// not live, so the tombstone must carry forward unchanged.
		const republished = composeTombstoneUnion([], published, []);
		expect(republished).toContainEqual(tombstone('g', 5));
	});

	test('an adopted peer tombstone is dropped once the gid is present locally', () => {
		// Resurrection: a sibling Commit re-raises G's epoch, G is live again → the
		// XOR prunes the carried tombstone at the next publish (§8/§10).
		const carried = [tombstone('g', 5)];
		const republished = composeTombstoneUnion([], carried, ['g']);
		expect(republished).toEqual([]);
	});

	test('a higher-epoch rejoin tombstone supersedes a carried one', () => {
		const carried = [tombstone('g', 5)];
		// Same gid soft-deleted again at a higher epoch — highest wins (§8).
		const republished = composeTombstoneUnion([tombstone('g', 9)], carried, []);
		expect(republished).toEqual([tombstone('g', 9)]);
	});
});

// ---------------------------------------------------------------------------
// Publish carry-forward + reap bookkeeping (spec §10.5 + §12)
// ---------------------------------------------------------------------------

describe('planCarryForward (spec §10.5 durability + §12 reap)', () => {
	test('carries the published union forward and clears pending', () => {
		// Publish 1: own soft-delete of g1 (pending), nothing carried, nothing live.
		const next = planCarryForward({
			pendingTombstones: [tombstone('g1', 5)],
			carriedTombstones: [],
			liveGids: [],
			oldMetaAddress: 'meta-old',
			newMetaAddress: 'meta-new',
			pendingReap: []
		});
		expect(next.carriedTombstones).toEqual([tombstone('g1', 5)]);
		expect(next.pendingTombstones).toEqual([]);
	});

	test('queues the superseded meta for reap when the meta address changed', () => {
		const next = planCarryForward({
			pendingTombstones: [],
			carriedTombstones: [],
			liveGids: [],
			oldMetaAddress: 'meta-old',
			newMetaAddress: 'meta-new',
			pendingReap: []
		});
		expect(next.pendingReap).toEqual(['meta-old']);
	});

	test('does not queue reap when the meta address is unchanged', () => {
		// A meta re-seal that lands at the same address (e.g. identical content)
		// reaps nothing — there is no superseded blob to delete.
		const next = planCarryForward({
			pendingTombstones: [],
			carriedTombstones: [],
			liveGids: [],
			oldMetaAddress: 'meta-same',
			newMetaAddress: 'meta-same',
			pendingReap: []
		});
		expect(next.pendingReap).toEqual([]);
	});

	test('accumulates reap entries across publishes', () => {
		const next = planCarryForward({
			pendingTombstones: [],
			carriedTombstones: [],
			liveGids: [],
			oldMetaAddress: 'meta-2',
			newMetaAddress: 'meta-3',
			pendingReap: ['meta-1']
		});
		expect(next.pendingReap).toEqual(['meta-1', 'meta-2']);
	});

	test('resurrection prunes a carried tombstone when the gid is live again', () => {
		// A sibling-Commit re-raise makes g1 live → the XOR drops its carried
		// tombstone from the next carry-forward (§8/§10).
		const next = planCarryForward({
			pendingTombstones: [],
			carriedTombstones: [tombstone('g1', 5)],
			liveGids: ['g1'],
			oldMetaAddress: 'meta-old',
			newMetaAddress: 'meta-new',
			pendingReap: []
		});
		expect(next.carriedTombstones).toEqual([]);
	});

	test('no old meta address → nothing queued for reap', () => {
		// First-ever meta publish (no superseded address) reaps nothing.
		const next = planCarryForward({
			pendingTombstones: [],
			carriedTombstones: [],
			liveGids: [],
			oldMetaAddress: undefined,
			newMetaAddress: 'meta-first',
			pendingReap: []
		});
		expect(next.pendingReap).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// Read-path divergence diff (spec §8 + §10.5 "local ahead of tip")
// ---------------------------------------------------------------------------

describe('diffLocalAhead (spec §8/§10.5: groups the tip lacks + higher local epochs)', () => {
	test('a local gid absent from the tip is ahead (missing-from-tip)', () => {
		// The reverse-link case: D_full links to D_empty's empty tip; every local
		// group is missing from the tip and must be pushed.
		const ahead = diffLocalAhead({
			localGids: ['g1', 'g2', 'g3'],
			tipGids: [],
			epochsAheadGids: []
		});
		expect(ahead).toEqual(['g1', 'g2', 'g3']);
	});

	test('a gid whose fetched document is strictly older than local is ahead', () => {
		// The missed-self-echo case: a peer tip re-delivered a doc we already
		// surpassed; the §8 'skipped' outcome is the local-ahead signal. Equal-state
		// re-seals are 'converged' and never enter this input.
		const ahead = diffLocalAhead({
			localGids: ['g1'],
			tipGids: ['g1'],
			epochsAheadGids: ['g1']
		});
		expect(ahead).toEqual(['g1']);
	});

	test('missing-from-tip and epochs-ahead union, deduped + sorted', () => {
		const ahead = diffLocalAhead({
			localGids: ['g3', 'g1'], // g1, g3 local
			tipGids: ['g2'], // only g2 in tip → g1, g3 missing
			epochsAheadGids: ['g1', 'g4'] // g1 (dup with missing), g4 ahead
		});
		expect(ahead).toEqual(['g1', 'g3', 'g4']);
	});

	test('every local gid in tip at a matching epoch → empty (loop-safety / convergence)', () => {
		// After the device pushes its missing groups, the next read finds no
		// divergence and schedules nothing — this is what makes the read-path push
		// loop-safe rather than a publish storm.
		const ahead = diffLocalAhead({
			localGids: ['g1', 'g2'],
			tipGids: ['g1', 'g2'],
			epochsAheadGids: []
		});
		expect(ahead).toEqual([]);
	});

	test('a gid tombstoned-stale on the tip lands in missing-from-tip (§8 resurrection)', () => {
		// Local holds g at epoch 9; the tip's meta tombstones g at epoch 5 (stale).
		// g is NOT in the tip's group list, so set-diff flags it ahead → republish
		// re-adds it, which is the §8/§4.3 resurrection. Correct by construction.
		const ahead = diffLocalAhead({
			localGids: ['g'],
			tipGids: [], // g is tombstoned in meta, absent from the group list
			epochsAheadGids: []
		});
		expect(ahead).toEqual(['g']);
	});

	test('empty inputs yield an empty diff', () => {
		expect(diffLocalAhead({ localGids: [], tipGids: [], epochsAheadGids: [] })).toEqual([]);
	});
});

describe('metaViewHash (spec §4.2 content signal for meta-ahead diff)', () => {
	function entry(
		keyPackage = 'kp',
		privateKeyPackage = 'pkp',
		coordinators = ['c1']
	): LastResortKeyPackageEntry {
		return { keyPackage, privateKeyPackage, coordinators };
	}

	test('deterministic: same content → same hash', () => {
		const a = metaViewHash({ lastResortKeyPackage: entry(), removed: [tombstone('g', 3)] });
		const b = metaViewHash({ lastResortKeyPackage: entry(), removed: [tombstone('g', 3)] });
		expect(a).toBe(b);
		expect(a).toMatch(/^[0-9a-f]{64}$/);
	});

	test('a different lastResort keyPackage changes the hash (rotation detected)', () => {
		const a = metaViewHash({ lastResortKeyPackage: entry('kp1') });
		const b = metaViewHash({ lastResortKeyPackage: entry('kp2') });
		expect(a).not.toBe(b);
	});

	test('a different privateKeyPackage changes the hash (the field is published)', () => {
		// Excluding privateKeyPackage would miss a rotation that re-keys the leaf;
		// it's part of the published meta doc so it's part of the content signal.
		const a = metaViewHash({ lastResortKeyPackage: entry('kp', 'pkp1') });
		const b = metaViewHash({ lastResortKeyPackage: entry('kp', 'pkp2') });
		expect(a).not.toBe(b);
	});

	test('a different removed set changes the hash', () => {
		const a = metaViewHash({ removed: [tombstone('g', 3)] });
		const b = metaViewHash({ removed: [tombstone('g', 5)] });
		expect(a).not.toBe(b);
	});

	test('canonical: removed in any order hashes equal', () => {
		const a = metaViewHash({ removed: [tombstone('a', 1), tombstone('b', 2)] });
		const b = metaViewHash({ removed: [tombstone('b', 2), tombstone('a', 1)] });
		expect(a).toBe(b);
	});

	test('canonical: coordinators in any order hash equal', () => {
		const a = metaViewHash({ lastResortKeyPackage: entry('kp', 'pkp', ['c1', 'c2']) });
		const b = metaViewHash({ lastResortKeyPackage: entry('kp', 'pkp', ['c2', 'c1']) });
		expect(a).toBe(b);
	});

	test('undefined lastResort vs an entry differ; empty vs undefined removed match', () => {
		const noKp = metaViewHash({});
		const withKp = metaViewHash({ lastResortKeyPackage: entry() });
		expect(noKp).not.toBe(withKp);
		// `removed` defaults to [] when undefined, so omitting it matches an explicit empty.
		expect(metaViewHash({})).toBe(metaViewHash({ removed: [] }));
	});
});

describe('planLastResortRepair (spec §11.5 resolution order)', () => {
	test('no pick, or an unreachable coordinator → conservative none', () => {
		expect(
			planLastResortRepair({
				pickRef: undefined,
				coordinatorLastResortRef: 'a',
				reachable: true,
				heldLocally: false,
				implicated: true
			})
		).toEqual({ kind: 'none' });
		expect(
			planLastResortRepair({
				pickRef: 'a',
				coordinatorLastResortRef: 'b',
				reachable: false,
				heldLocally: false,
				implicated: true
			})
		).toEqual({ kind: 'none' });
	});

	test('coordinator serves the pick → none (steady state)', () => {
		expect(
			planLastResortRepair({
				pickRef: 'a',
				coordinatorLastResortRef: 'a',
				reachable: true,
				heldLocally: true,
				implicated: false
			})
		).toEqual({ kind: 'none' });
	});

	test('coordinator serves a locally-held entry → re-adopt it, zero publish', () => {
		expect(
			planLastResortRepair({
				pickRef: 'a',
				coordinatorLastResortRef: 'b',
				reachable: true,
				heldLocally: true,
				implicated: false
			})
		).toEqual({ kind: 'remark', keyPackageRef: 'b' });
	});

	test('coordinator serves a foreign entry → publish the pick (quota eviction replaces it)', () => {
		expect(
			planLastResortRepair({
				pickRef: 'a',
				coordinatorLastResortRef: 'b',
				reachable: true,
				heldLocally: false,
				implicated: false
			})
		).toEqual({ kind: 'publish', keyPackageRef: 'a' });
	});

	test('coordinator empty: publish only when the pick claims it, else skip', () => {
		expect(
			planLastResortRepair({
				pickRef: 'a',
				coordinatorLastResortRef: undefined,
				reachable: true,
				heldLocally: false,
				implicated: true
			})
		).toEqual({ kind: 'publish', keyPackageRef: 'a' });
		expect(
			planLastResortRepair({
				pickRef: 'a',
				coordinatorLastResortRef: undefined,
				reachable: true,
				heldLocally: false,
				implicated: false
			})
		).toEqual({ kind: 'skip' });
	});
});

describe('isGroupDocumentPublishable (never seal a behind state)', () => {
	test('a healthy group is publishable', () => {
		expect(isGroupDocumentPublishable({})).toBe(true);
	});

	test('missed-update evidence blocks the reseal', () => {
		expect(
			isGroupDocumentPublishable({
				staleMark: { cursor: 338, unopenableCount: 933 }
			})
		).toBe(false);
		expect(isGroupDocumentPublishable({ firstUnopenedCursor: 338 })).toBe(false);
	});

	test('an unapplied sibling Commit blocks the reseal', () => {
		expect(
			isGroupDocumentPublishable({
				skippedSiblingCommit: { epoch: '9', cursor: 206 }
			})
		).toBe(false);
	});

	test('a group on the line (lineCursor) with leftover historical unopenable marks is publishable', () => {
		// Exact live shape from group 48ea: epoch-138 current state, lineCursor
		// current, stale firstUnopenedCursor/staleMark from cursor 2354.
		expect(
			isGroupDocumentPublishable({
				staleMark: { cursor: 2354, unopenableCount: 54 },
				firstUnopenedCursor: 2354,
				lineCursor: 2643
			})
		).toBe(true);
	});

	test('a dead branch blocks reseal even if a stale lineCursor is present', () => {
		expect(
			isGroupDocumentPublishable({
				lineCursor: 2643,
				branch: { kind: 'dead', sinceEpoch: '137' }
			})
		).toBe(false);
	});
});

describe('diffStaleGroupEpochs (spec §10.5 owed-push record: strictly-ahead local epochs)', () => {
	test('local strictly ahead of the recorded epoch flags the gid', () => {
		// The stranded case: a rename advanced local to epoch 6 but the publish
		// was deferred/failed/killed — the record still says 5.
		const stale = diffStaleGroupEpochs({
			localEpochs: [
				{ gid: 'g1', epoch: '6' },
				{ gid: 'g2', epoch: '3' }
			],
			publishedEpochs: { g1: '5', g2: '3' }
		});
		expect(stale).toEqual(['g1']);
	});

	test('equal, below, and unrecorded epochs stay quiet', () => {
		// Equal: converged (sealed or adopted at this epoch). Below: a replayed
		// Welcome regression or old-backup restore must NOT trigger a republish
		// of stale state. Unrecorded: unknown = quiet (no migration; a
		// pre-upgrade strand is no worse than today).
		const stale = diffStaleGroupEpochs({
			localEpochs: [
				{ gid: 'equal', epoch: '5' },
				{ gid: 'below', epoch: '4' },
				{ gid: 'fresh', epoch: '9' }
			],
			publishedEpochs: { equal: '5', below: '6' }
		});
		expect(stale).toEqual([]);
	});

	test('absent record map is quiet; epochs compare numerically, not lexically', () => {
		// '10' < '9' lexically — BigInt comparison must rank ten above nine, or
		// every double-digit epoch would mis-signal.
		expect(
			diffStaleGroupEpochs({ localEpochs: [{ gid: 'g', epoch: '10' }], publishedEpochs: undefined })
		).toEqual([]);
		expect(
			diffStaleGroupEpochs({
				localEpochs: [{ gid: 'g', epoch: '10' }],
				publishedEpochs: { g: '9' }
			})
		).toEqual(['g']);
	});
});

describe('metaViewHash (claim-aware since replace-on-adopt)', () => {
	test('a different coordinators set changes the hash (retraction/addition detected)', () => {
		// Claims are current-state and converge to the document's set (§4.2
		// replace-on-adopt), so hashing them cannot ping-pong — while excluding
		// them would blind the owed-publish diff to a crashed retraction (the
		// old scenario-H exclusion predates replace-on-adopt).
		const mine = { keyPackage: 'kp', privateKeyPackage: 'priv', coordinators: ['c1'] };
		const retracted = { keyPackage: 'kp', privateKeyPackage: 'priv', coordinators: [] };
		const added = { keyPackage: 'kp', privateKeyPackage: 'priv', coordinators: ['c1', 'c2'] };
		expect(metaViewHash({ lastResortKeyPackage: mine as never })).not.toBe(
			metaViewHash({ lastResortKeyPackage: retracted as never })
		);
		expect(metaViewHash({ lastResortKeyPackage: mine as never })).not.toBe(
			metaViewHash({ lastResortKeyPackage: added as never })
		);
		// the private material still hashes: a rotation must still register
		expect(metaViewHash({ lastResortKeyPackage: mine as never })).not.toBe(
			metaViewHash({
				lastResortKeyPackage: { ...mine, privateKeyPackage: 'rotated' } as never
			})
		);
	});

	test('absent coordinators (legacy doc) differs from an explicit empty set', () => {
		const legacy = { keyPackage: 'kp', privateKeyPackage: 'priv' };
		const empty = { ...legacy, coordinators: [] };
		expect(metaViewHash({ lastResortKeyPackage: legacy as never })).not.toBe(
			metaViewHash({ lastResortKeyPackage: empty as never })
		);
	});
});

describe('DocumentUnsealError (fork-MR scenario G: unopenable documents)', () => {
	const failingSeal = {
		decrypt: async () => {
			throw new Error('invalid tag');
		},
		encrypt: async () => ''
	} as never;

	test('a document that will not unseal raises DocumentUnsealError (not a fetch failure)', async () => {
		await expect(openDocument('sealed-garbage', failingSeal, 'dek')).rejects.toBeInstanceOf(
			DocumentUnsealError
		);
	});

	test('unsealable content shapes (non-JSON, wrong type) raise it too', async () => {
		for (const plaintext of ['not json', '{"type":"alien"}', '{"type":"group"}']) {
			const seal = {
				decrypt: async () => plaintext,
				encrypt: async () => ''
			} as never;
			await expect(openDocument('x', seal, 'dek')).rejects.toBeInstanceOf(DocumentUnsealError);
		}
	});

	test('it refines MultiDeviceError, so existing callers keep their semantics', () => {
		expect(new DocumentUnsealError('x')).toBeInstanceOf(MultiDeviceError);
	});
});

describe('chainTrimStart (spec §12, 30-day group chain history)', () => {
	const now = 100 * CHAIN_RETENTION_MS;
	const cutoff = now - CHAIN_RETENTION_MS;
	const link = (
		address: string,
		issuedAt: number,
		epoch = 1n,
		cursor = 0
	): {
		address: string;
		issuedAt: number;
		epoch: bigint;
		cursor: number;
	} => ({ address, issuedAt, epoch, cursor });

	test('keeps the head and fresh links, cuts only the old contiguous end', () => {
		const links = [
			link('head', now, 3n),
			link('fresh', cutoff + 1, 2n),
			link('old-1', cutoff - 1, 1n),
			link('old-2', cutoff - 100, 0n)
		];
		expect(chainTrimStart(links, cutoff)).toBe(2);
	});

	test('keeps the newest commit point of the head epoch even when old', () => {
		const links = [
			link('head', now, 2n, 10),
			link('commit-point', cutoff - 500, 2n, 5),
			link('older-epoch', cutoff - 600, 1n, 4)
		];
		expect(chainTrimStart(links, cutoff)).toBe(2);
	});

	test('a clock-skewed newer link stops the cut above it', () => {
		const links = [
			link('head', now, 3n),
			link('old-above', cutoff - 100, 2n),
			link('newer-clock', cutoff + 1000, 1n),
			link('oldest', cutoff - 200, 0n)
		];
		expect(chainTrimStart(links, cutoff)).toBe(3);
	});

	test('an undated link is kept with everything above it', () => {
		const links = [link('head', now, 3n), link('undated', 0, 2n), link('oldest', cutoff - 200, 1n)];
		expect(chainTrimStart(links, cutoff)).toBe(2);
	});

	test('nothing to trim or no links', () => {
		expect(chainTrimStart([], cutoff)).toBe(0);
		expect(chainTrimStart([link('head', now), link('fresh', cutoff)], cutoff)).toBe(2);
	});
});
