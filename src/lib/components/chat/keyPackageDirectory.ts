import type { AvailableKeyPackageWithCoordinator } from '$lib/queries/chatKeyPackageQueries';
import { normalizePubKey } from '$lib/utils';

/**
 * One directory row per person, not per key package.
 *
 * A person surfaces multiple times in the raw directory for structural
 * reasons: the replicated last-resort package (one normal + N replicated
 * last-resort rows), and packages published to more than one coordinator.
 * Grouping by normalized pubkey fixes all of that in one derived step.
 */
export type PersonRow = {
	/** Normalized (lowercase hex) pubkey the row groups by — stable virtual-list id. */
	pubkey: string;
	/**
	 * The entry start chat / invite consumes: a normal package when the person
	 * has one (never burning the reusable last-resort), otherwise their
	 * newest package. Preferred by non-last-resort, then newest `at`.
	 */
	representative: AvailableKeyPackageWithCoordinator;
	/** The person's packages after deduping identical `kp_ref` values, in input order. */
	entries: AvailableKeyPackageWithCoordinator[];
	/** Unique package count — the same package surface via two coordinators counts once. */
	packageCount: number;
	/** Coordinator pubkeys serving any of the person's packages, in first-seen order. */
	coordinatorKeys: string[];
	/** True when every package the person has exposed is last-resort. */
	isLastResortOnly: boolean;
};

/**
 * Group directory entries per person (by `normalizePubKey(entry.pk)`).
 *
 * Pure and order-preserving: rows appear in first-appearance order, and on a
 * full representative tie the earlier input entry wins (the directory feeds
 * this an `at`-descended list, so ties keep the input order). Identical
 * `kp_ref` values are deduped within a person before counting, but their
 * coordinators still count towards `coordinatorKeys` — the person is
 * reachable through both even though the package is the same surface.
 */
export function mergeKeyPackagesPerPubkey(
	entries: AvailableKeyPackageWithCoordinator[]
): PersonRow[] {
	const rows = new Map<string, PersonRow>();
	for (const entry of entries) {
		const pubkey = normalizePubKey(entry.pk);
		let row = rows.get(pubkey);
		if (!row) {
			row = {
				pubkey,
				representative: entry,
				entries: [],
				packageCount: 0,
				coordinatorKeys: [],
				isLastResortOnly: false
			};
			rows.set(pubkey, row);
		}
		// Representative per the inviter ranking: a normal package beats the
		// reusable last-resort, then newest `at`. Strict comparisons keep the
		// input order on a full tie.
		if (
			(row.representative.last_resort && !entry.last_resort) ||
			(entry.last_resort === row.representative.last_resort && entry.at > row.representative.at)
		) {
			row.representative = entry;
		}
		if (!row.coordinatorKeys.includes(entry.coordinatorKey)) {
			row.coordinatorKeys.push(entry.coordinatorKey);
		}
		if (!row.entries.some((existing) => existing.kp_ref === entry.kp_ref)) {
			row.entries.push(entry);
		}
	}
	return [...rows.values()].map((row) => ({
		pubkey: row.pubkey,
		representative: row.representative,
		entries: row.entries,
		packageCount: row.entries.length,
		coordinatorKeys: row.coordinatorKeys,
		isLastResortOnly: row.entries.every((entry) => entry.last_resort)
	}));
}
