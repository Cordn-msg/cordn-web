import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	decodeStoredGroupState: vi.fn((_group: unknown) => ({})),
	getChatGroup: vi.fn((id: string) => ({ id })),
	postOwnLeafAccountProofCommit: vi.fn(async (_groupId: string, _proof: Uint8Array) => 'posted'),
	requireActiveAccount: vi.fn(),
	cacheOwnProof: vi.fn(),
	getCachedOwnProof: vi.fn(),
	ownUnprovedLeaf: vi.fn(),
	requestAccountIdentityProof: vi.fn()
}));

vi.mock('$lib/services/chatGroups.svelte', () => ({
	decodeStoredGroupState: mocks.decodeStoredGroupState,
	getChatGroup: mocks.getChatGroup,
	postOwnLeafAccountProofCommit: mocks.postOwnLeafAccountProofCommit
}));
vi.mock('$lib/services/chatRuntime', () => ({
	requireActiveAccount: mocks.requireActiveAccount
}));
vi.mock('$lib/services/chatAccountIdentityProof', () => ({
	cacheOwnProof: mocks.cacheOwnProof,
	getCachedOwnProof: mocks.getCachedOwnProof,
	ownUnprovedLeaf: mocks.ownUnprovedLeaf,
	requestAccountIdentityProof: mocks.requestAccountIdentityProof
}));

import { queueOwnLeafProofOnOpen } from '$lib/services/chatAccountProofUpkeep';

const accountA = '11'.repeat(32);
let counter = 0;
const nextAccount = () => `${(++counter).toString(16).padStart(2, '0')}`.repeat(32);

describe('queueOwnLeafProofOnOpen', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.stubGlobal('document', { visibilityState: 'visible', activeElement: null });
		for (const mock of Object.values(mocks)) mock.mockReset();
		mocks.decodeStoredGroupState.mockReturnValue({});
		mocks.getChatGroup.mockImplementation((id: string) => ({ id }));
		mocks.postOwnLeafAccountProofCommit.mockResolvedValue('posted');
		mocks.requireActiveAccount.mockImplementation(() => ({
			pubkey: accountA,
			signer: { signEvent: vi.fn() }
		}));
		mocks.ownUnprovedLeaf.mockReturnValue({ signaturePublicKey: new Uint8Array(32).fill(7) });
		mocks.getCachedOwnProof.mockReturnValue(null);
		mocks.requestAccountIdentityProof.mockResolvedValue(new Uint8Array(104).fill(9));
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	test('waits while the user is writing, commits once idle, and stops its timer when empty', async () => {
		const account = nextAccount();
		mocks.requireActiveAccount.mockReturnValue({ pubkey: account, signer: {} });
		(document as unknown as { activeElement: unknown }).activeElement = { tagName: 'TEXTAREA' };

		queueOwnLeafProofOnOpen('g1', account);
		queueOwnLeafProofOnOpen('g1', account); // deduped
		mocks.ownUnprovedLeaf.mockReturnValue(null); // already proved -> not even queued
		queueOwnLeafProofOnOpen('g-proved', account);
		mocks.ownUnprovedLeaf.mockReturnValue({ signaturePublicKey: new Uint8Array(32) });

		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.postOwnLeafAccountProofCommit).not.toHaveBeenCalled();

		(document as unknown as { activeElement: unknown }).activeElement = { tagName: 'BODY' };
		await vi.advanceTimersByTimeAsync(10_000);

		expect(mocks.requestAccountIdentityProof).toHaveBeenCalledTimes(1);
		expect(mocks.postOwnLeafAccountProofCommit).toHaveBeenCalledTimes(1);
		expect(mocks.postOwnLeafAccountProofCommit.mock.calls[0]?.[0]).toBe('g1');
		expect(vi.getTimerCount()).toBe(0);
	});

	test('signer decline disables background signing only; cached proofs still commit', async () => {
		const account = nextAccount();
		mocks.requireActiveAccount.mockReturnValue({ pubkey: account, signer: {} });
		const cachedKey = new Uint8Array([3]);
		const otherKey = new Uint8Array([1]);
		const cachedProof = new Uint8Array(104).fill(3);
		mocks.getCachedOwnProof.mockImplementation((_acc: string, key: Uint8Array) =>
			key[0] === cachedKey[0] ? cachedProof : null
		);
		mocks.requestAccountIdentityProof.mockRejectedValue(new Error('declined'));
		mocks.ownUnprovedLeaf.mockImplementation((state: unknown) => ({
			signaturePublicKey: (state as { groupId?: string }).groupId === 'g3' ? cachedKey : otherKey
		}));
		mocks.decodeStoredGroupState.mockImplementation((group: unknown) => ({
			groupId: (group as { id: string }).id
		}));

		for (const id of ['g1', 'g2', 'g3']) queueOwnLeafProofOnOpen(id, account);
		await vi.advanceTimersByTimeAsync(60_000);

		expect(mocks.requestAccountIdentityProof).toHaveBeenCalledTimes(1);
		expect(mocks.postOwnLeafAccountProofCommit).toHaveBeenCalledTimes(1);
		expect(mocks.postOwnLeafAccountProofCommit).toHaveBeenCalledWith('g3', cachedProof);
		expect(vi.getTimerCount()).toBe(0);
	});

	test('skips removed/poisoned groups without prompting and retries skipped posts up to a small bound', async () => {
		const account = nextAccount();
		mocks.requireActiveAccount.mockReturnValue({ pubkey: account, signer: {} });
		mocks.getChatGroup.mockImplementation((id: string) => ({
			id,
			status: id === 'g-removed' ? 'removed' : id === 'g-poisoned' ? 'poisoned' : 'active'
		}));
		const cachedProof = new Uint8Array(104).fill(3);
		mocks.getCachedOwnProof.mockReturnValue(cachedProof);
		mocks.postOwnLeafAccountProofCommit.mockResolvedValue('skipped');

		queueOwnLeafProofOnOpen('g-removed', account);
		queueOwnLeafProofOnOpen('g-poisoned', account);
		queueOwnLeafProofOnOpen('g-skip', account);
		await vi.advanceTimersByTimeAsync(120_000);

		expect(mocks.requestAccountIdentityProof).not.toHaveBeenCalled();
		expect(mocks.postOwnLeafAccountProofCommit).toHaveBeenCalledTimes(3);
		expect(mocks.postOwnLeafAccountProofCommit).toHaveBeenCalledWith('g-skip', cachedProof);
		expect(vi.getTimerCount()).toBe(0);
	});

	test('switching accounts drops the previous account queue without touching timers later', async () => {
		const first = nextAccount();
		const second = nextAccount();
		mocks.requireActiveAccount.mockReturnValue({ pubkey: first, signer: {} });
		queueOwnLeafProofOnOpen('from-first', first);
		mocks.requireActiveAccount.mockReturnValue({ pubkey: second, signer: {} });
		queueOwnLeafProofOnOpen('from-second', second);

		await vi.advanceTimersByTimeAsync(20_000);

		const committed = mocks.postOwnLeafAccountProofCommit.mock.calls.map((c) => c[0]);
		expect(committed).toEqual(['from-second']);
		expect(vi.getTimerCount()).toBe(0);
	});
});
