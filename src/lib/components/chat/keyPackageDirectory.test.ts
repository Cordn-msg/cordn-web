import { describe, expect, it } from 'vitest';
import { mergeKeyPackagesPerPubkey } from './keyPackageDirectory';
import type { AvailableKeyPackageWithCoordinator } from '$lib/queries/chatKeyPackageQueries';

const PERSON = 'a1'.repeat(32);
const OTHER = 'b2'.repeat(32);
const COORD_A = 'c3'.repeat(32);
const COORD_B = 'd4'.repeat(32);

function entry(
	overrides: Partial<AvailableKeyPackageWithCoordinator> &
		Pick<AvailableKeyPackageWithCoordinator, 'pk' | 'kp_ref'>
): AvailableKeyPackageWithCoordinator {
	return {
		last_resort: false,
		at: 0,
		coordinatorKey: COORD_A,
		...overrides
	};
}

describe('mergeKeyPackagesPerPubkey', () => {
	it('returns no rows for an empty directory', () => {
		expect(mergeKeyPackagesPerPubkey([])).toEqual([]);
	});

	it('collapses a normal package and its replicated last-resort into one person row', () => {
		const rows = mergeKeyPackagesPerPubkey([
			entry({ pk: PERSON, kp_ref: 'lr-ref', last_resort: true, at: 30 }),
			entry({ pk: PERSON, kp_ref: 'normal-ref', at: 20 })
		]);
		expect(rows).toHaveLength(1);
		expect(rows[0].pubkey).toBe(PERSON);
		expect(rows[0].packageCount).toBe(2);
		expect(rows[0].representative.kp_ref).toBe('normal-ref');
		expect(rows[0].isLastResortOnly).toBe(false);
	});

	it('keeps one row with both coordinators when a person publishes on two coordinators', () => {
		const rows = mergeKeyPackagesPerPubkey([
			entry({ pk: PERSON, kp_ref: 'normal-ref', at: 20, coordinatorKey: COORD_A }),
			entry({ pk: PERSON, kp_ref: 'lr-ref', last_resort: true, at: 30, coordinatorKey: COORD_B })
		]);
		expect(rows).toHaveLength(1);
		expect(rows[0].packageCount).toBe(2);
		expect(rows[0].coordinatorKeys).toEqual([COORD_A, COORD_B]);
	});

	it('dedupes an identical kp_ref served by two coordinators, without hiding a coordinator', () => {
		const rows = mergeKeyPackagesPerPubkey([
			entry({ pk: PERSON, kp_ref: 'same-ref', at: 20, coordinatorKey: COORD_A }),
			entry({ pk: PERSON, kp_ref: 'same-ref', at: 20, coordinatorKey: COORD_B })
		]);
		expect(rows).toHaveLength(1);
		expect(rows[0].packageCount).toBe(1);
		expect(rows[0].coordinatorKeys).toEqual([COORD_A, COORD_B]);
	});

	it('prefers a normal package over a newer last-resort one', () => {
		const rows = mergeKeyPackagesPerPubkey([
			entry({ pk: PERSON, kp_ref: 'lr-ref', last_resort: true, at: 30 }),
			entry({ pk: PERSON, kp_ref: 'normal-ref', at: 20 })
		]);
		expect(rows[0].representative.kp_ref).toBe('normal-ref');
	});

	it('prefers the newest package among equals, and keeps input order on a full tie', () => {
		const newer = mergeKeyPackagesPerPubkey([
			entry({ pk: PERSON, kp_ref: 'older-ref', at: 10 }),
			entry({ pk: PERSON, kp_ref: 'newer-ref', at: 20 })
		]);
		expect(newer[0].representative.kp_ref).toBe('newer-ref');

		const tied = mergeKeyPackagesPerPubkey([
			entry({ pk: PERSON, kp_ref: 'first-ref', at: 20, coordinatorKey: COORD_A }),
			entry({ pk: PERSON, kp_ref: 'second-ref', at: 20, coordinatorKey: COORD_B })
		]);
		expect(tied[0].representative.kp_ref).toBe('first-ref');
	});

	it('flags a person whose packages are all last-resort and represents them with one', () => {
		const rows = mergeKeyPackagesPerPubkey([
			entry({ pk: PERSON, kp_ref: 'lr-a', last_resort: true, at: 30 }),
			entry({ pk: PERSON, kp_ref: 'lr-b', last_resort: true, at: 20 })
		]);
		expect(rows[0].isLastResortOnly).toBe(true);
		expect(rows[0].representative.last_resort).toBe(true);
		expect(rows[0].representative.kp_ref).toBe('lr-a');
	});

	it('still shows a person whose only hit on a coordinator is the replicated last-resort', () => {
		// What the directory produces when the coordinator filter is set to
		// COORD_B: the package-level filter keeps only that coordinator's
		// entries, grouping happens after — the person row survives, with the
		// last-resort as its (only) representative.
		const directory = [
			entry({ pk: PERSON, kp_ref: 'normal-ref', at: 20, coordinatorKey: COORD_A }),
			entry({ pk: PERSON, kp_ref: 'lr-ref', last_resort: true, at: 30, coordinatorKey: COORD_B })
		];
		const coordinatorFiltered = directory.filter((e) => e.coordinatorKey === COORD_B);
		const rows = mergeKeyPackagesPerPubkey(coordinatorFiltered);
		expect(rows).toHaveLength(1);
		expect(rows[0].representative.kp_ref).toBe('lr-ref');
		expect(rows[0].isLastResortOnly).toBe(true);
	});

	it('groups by normalized pubkey, so case variants of a person collapse into one row', () => {
		const rows = mergeKeyPackagesPerPubkey([
			entry({ pk: PERSON.toUpperCase(), kp_ref: 'normal-ref', at: 20 }),
			entry({ pk: PERSON, kp_ref: 'lr-ref', last_resort: true, at: 30 })
		]);
		expect(rows).toHaveLength(1);
		expect(rows[0].pubkey).toBe(PERSON);
		expect(rows[0].packageCount).toBe(2);
	});

	it('drops a person entirely when the pre-grouping filters remove their entries', () => {
		// Self-exclusion (and excludePubkeys) run per package before grouping:
		// removing a person's only packages removes their row.
		const scoped = [
			entry({ pk: PERSON, kp_ref: 'normal-ref', at: 20 }),
			entry({ pk: OTHER, kp_ref: 'other-ref', at: 10 })
		].filter((e) => e.pk !== OTHER);
		const rows = mergeKeyPackagesPerPubkey(scoped);
		expect(rows).toHaveLength(1);
		expect(rows[0].pubkey).toBe(PERSON);
	});

	it('keeps search package-level: a person shows once with only the matching package', () => {
		// Search matches per package (pk, kp_ref, last-resort status) before
		// grouping, so a one-package hit renders that person with that count.
		const searched = [
			entry({ pk: PERSON, kp_ref: 'find-me', at: 20 }),
			entry({ pk: PERSON, kp_ref: 'not-matched', at: 30 })
		].filter((e) => e.kp_ref !== 'not-matched');
		const rows = mergeKeyPackagesPerPubkey(searched);
		expect(rows).toHaveLength(1);
		expect(rows[0].packageCount).toBe(1);
		expect(rows[0].representative.kp_ref).toBe('find-me');
	});

	it('keeps separate people separate and rows in first-appearance order', () => {
		const rows = mergeKeyPackagesPerPubkey([
			entry({ pk: OTHER, kp_ref: 'other-ref', at: 40 }),
			entry({ pk: PERSON, kp_ref: 'person-ref', at: 20 }),
			entry({ pk: OTHER, kp_ref: 'other-lr', last_resort: true, at: 30 })
		]);
		expect(rows.map((row) => row.pubkey)).toEqual([OTHER, PERSON]);
		expect(rows[0].packageCount).toBe(2);
		expect(rows[1].packageCount).toBe(1);
	});
});
