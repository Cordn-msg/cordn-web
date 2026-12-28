export interface CoordinatorDistributionRow {
	pubkey: string;
	groupCount: number;
	/** Exact fraction of all groups (0..1), never pre-rounded. */
	share: number;
	/** Groups on this coordinator that currently have sync issues. */
	syncIssueGroupCount: number;
	/** Active account's locally recorded published key packages targeting this coordinator. */
	keyPackageCount: number;
}

export interface CoordinatorDistributionStats {
	totalGroups: number;
	/** Coordinators hosting at least one group. */
	hostingCount: number;
	/** Known coordinators (never smaller than hostingCount). */
	knownCount: number;
	/** Known coordinators with at least one published key package from the active account. */
	coveredCount: number;
	/** Known coordinators where the active account has no published key package. */
	uncoveredCoordinatorKeys: string[];
	largestShare: number;
	/** Only coordinators with ≥1 group, sorted by groupCount desc then pubkey. */
	rows: CoordinatorDistributionRow[];
}

export function computeCoordinatorDistribution(input: {
	groups: Array<{ coordinatorKey: string; syncIssues: unknown[] }>;
	keyPackages: Array<{ ownerPubkey?: string; publishedCoordinatorKeys: string[] }>;
	knownCoordinatorKeys: string[];
	activeOwnerPubkey?: string;
}): CoordinatorDistributionStats {
	const { groups, knownCoordinatorKeys, activeOwnerPubkey } = input;
	const counts = new Map<string, { groupCount: number; syncIssueGroupCount: number }>();
	for (const group of groups) {
		const current = counts.get(group.coordinatorKey) ?? {
			groupCount: 0,
			syncIssueGroupCount: 0
		};
		current.groupCount += 1;
		if (group.syncIssues.length > 0) current.syncIssueGroupCount += 1;
		counts.set(group.coordinatorKey, current);
	}

	const kpTargets = new Set<string>();
	const kpCountByCoordinator = new Map<string, number>();
	for (const kp of input.keyPackages) {
		// Same owner filter as listChatKeyPackages(ownerPubkey).
		if (activeOwnerPubkey && kp.ownerPubkey !== activeOwnerPubkey) continue;
		for (const key of new Set(kp.publishedCoordinatorKeys)) {
			kpTargets.add(key);
			kpCountByCoordinator.set(key, (kpCountByCoordinator.get(key) ?? 0) + 1);
		}
	}

	const known = new Set<string>(knownCoordinatorKeys);
	for (const group of groups) known.add(group.coordinatorKey);
	const uncoveredCoordinatorKeys = [...known].filter((key) => !kpTargets.has(key));

	const totalGroups = groups.length;
	const rows: CoordinatorDistributionRow[] = [];
	for (const [pubkey, { groupCount, syncIssueGroupCount }] of counts) {
		if (groupCount <= 0) continue;
		rows.push({
			pubkey,
			groupCount,
			share: totalGroups > 0 ? groupCount / totalGroups : 0,
			syncIssueGroupCount,
			keyPackageCount: kpCountByCoordinator.get(pubkey) ?? 0
		});
	}
	rows.sort(
		(a, b) =>
			b.groupCount - a.groupCount || (a.pubkey < b.pubkey ? -1 : a.pubkey > b.pubkey ? 1 : 0)
	);

	return {
		totalGroups,
		hostingCount: rows.length,
		knownCount: known.size,
		coveredCount: known.size - uncoveredCoordinatorKeys.length,
		uncoveredCoordinatorKeys,
		largestShare: rows[0]?.share ?? 0,
		rows
	};
}

/** Integer percent label; tiny nonzero slices read `<1%` rather than `0%`. */
export function formatSharePct(share: number): string {
	const pct = Math.round(share * 100);
	return pct === 0 && share > 0 ? '<1%' : `${pct}%`;
}

export interface DonutSegment {
	pubkey: string;
	/** First value for stroke-dasharray; the remainder of the circumference is the gap. */
	length: number;
	/** stroke-dashoffset value (negative advances clockwise from the rotated start). */
	offset: number;
}

/**
 * Ring segment geometry for `<circle stroke-dasharray stroke-dashoffset>`.
 * Uses exact shares and advances by the full arc so gaps never skew positions.
 */
export function donutSegments(
	rows: Array<{ pubkey: string; share: number }>,
	circumference: number,
	gap = 2
): DonutSegment[] {
	const nonzero = rows.filter((row) => row.share > 0);
	const segments: DonutSegment[] = [];
	let cursor = 0;
	for (const row of nonzero) {
		const arc = row.share * circumference;
		// One slice gets a full closed ring; multiple slices cap the gap at half a
		// slice's arc so even <1% slices stay visible.
		const length = nonzero.length === 1 ? circumference : arc - Math.min(gap, arc * 0.5);
		segments.push({ pubkey: row.pubkey, length, offset: -cursor || 0 });
		cursor += arc;
	}
	return segments;
}
