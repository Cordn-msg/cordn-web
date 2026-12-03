import type { ChatGroupProfileHints } from './chatGroupDisplay';
import { matchesProfileSearch } from './profileSearch';

/** One row per key package: the same package can be published to several coordinators. */
export function dedupeKeyPackageRows<T extends { kp_ref: string }>(rows: readonly T[]): T[] {
	const seen = new Set<string>();
	return rows.filter((row) => {
		if (seen.has(row.kp_ref)) return false;
		seen.add(row.kp_ref);
		return true;
	});
}

/**
 * Key-package search: matches the pubkey/profile (via matchesProfileSearch)
 * plus the key-package reference and last-resort status. Thin adapter so the
 * directory and the invite dropdown share one core matcher with the member
 * multi-select.
 */
export function matchesKeyPackageSearch(input: {
	pubkey: string;
	keyPackageRef: string;
	isLastResort?: boolean;
	profileHints: ChatGroupProfileHints;
	search: string;
}) {
	return matchesProfileSearch({
		pubkey: input.pubkey,
		profileHints: input.profileHints,
		search: input.search,
		extraFields: [input.keyPackageRef, input.isLastResort ? 'last resort' : 'standard']
	});
}
