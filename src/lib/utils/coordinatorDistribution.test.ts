import { describe, expect, test } from 'vitest';
import {
	computeCoordinatorDistribution,
	donutSegments,
	formatSharePct
} from './coordinatorDistribution';

const ownerA = 'aa'.repeat(32);
const ownerB = 'bb'.repeat(32);
const keyA = 'a'.repeat(64);
const keyB = 'b'.repeat(64);
const keyC = 'c'.repeat(64);

describe('computeCoordinatorDistribution', () => {
	test('counts groups and shares per coordinator, sorted desc with pubkey tie-break', () => {
		const stats = computeCoordinatorDistribution({
			groups: [
				{ coordinatorKey: keyB, syncIssues: [] },
				{ coordinatorKey: keyA, syncIssues: [{}] },
				{ coordinatorKey: keyB, syncIssues: [] },
				{ coordinatorKey: keyA, syncIssues: [{}, {}] },
				{ coordinatorKey: keyC, syncIssues: [] }
			],
			keyPackages: [
				{ ownerPubkey: ownerA, publishedCoordinatorKeys: [keyA, keyB, keyC] },
				{ ownerPubkey: ownerA, publishedCoordinatorKeys: [keyB] },
				{ ownerPubkey: ownerB, publishedCoordinatorKeys: ['d'.repeat(64)] }
			],
			knownCoordinatorKeys: [keyA, keyB, keyC, 'd'.repeat(64)],
			activeOwnerPubkey: ownerA
		});

		expect(stats.totalGroups).toBe(5);
		expect(stats.hostingCount).toBe(3);
		expect(stats.knownCount).toBe(4);
		expect(stats.coveredCount).toBe(3); // ownerB's coordinator excluded
		expect(stats.uncoveredCoordinatorKeys).toEqual(['d'.repeat(64)]);
		expect(stats.largestShare).toBe(0.4);
		expect(stats.rows.map((row) => [row.pubkey, row.groupCount, row.share])).toEqual([
			[keyA, 2, 0.4],
			[keyB, 2, 0.4],
			[keyC, 1, 0.2]
		]);
		// Counts groups with issues, not raw issue entries, and only one per group.
		expect(stats.rows[0].syncIssueGroupCount).toBe(2);
		expect(stats.rows[1].syncIssueGroupCount).toBe(0);
		expect(stats.rows[0].keyPackageCount).toBe(1);
		expect(stats.rows[1].keyPackageCount).toBe(2);
	});

	test('handles no groups and never reports fewer known coordinators than hosting', () => {
		const empty = computeCoordinatorDistribution({
			groups: [],
			keyPackages: [],
			knownCoordinatorKeys: [keyA, keyA],
			activeOwnerPubkey: ownerA
		});
		expect(empty).toMatchObject({
			totalGroups: 0,
			hostingCount: 0,
			knownCount: 1,
			coveredCount: 0,
			uncoveredCoordinatorKeys: [keyA],
			largestShare: 0,
			rows: []
		});

		const unlisted = computeCoordinatorDistribution({
			groups: [{ coordinatorKey: keyA, syncIssues: [] }],
			keyPackages: [],
			knownCoordinatorKeys: []
		});
		expect(unlisted.knownCount).toBe(1);
		expect(unlisted.hostingCount).toBe(1);
		expect(unlisted.coveredCount).toBe(0);
		expect(unlisted.uncoveredCoordinatorKeys).toEqual([keyA]);
	});

	test('counts coverage across known coordinators including group-only ones', () => {
		const stats = computeCoordinatorDistribution({
			groups: [{ coordinatorKey: keyC, syncIssues: [] }],
			keyPackages: [{ ownerPubkey: ownerA, publishedCoordinatorKeys: [keyA] }],
			knownCoordinatorKeys: [keyA, keyB],
			activeOwnerPubkey: ownerA
		});
		expect(stats.knownCount).toBe(3);
		expect(stats.coveredCount).toBe(1);
		expect(stats.uncoveredCoordinatorKeys.sort()).toEqual([keyB, keyC]);
	});
});

describe('formatSharePct', () => {
	test('rounds whole shares and keeps tiny shares nonzero', () => {
		expect(formatSharePct(1)).toBe('100%');
		expect(formatSharePct(0.574)).toBe('57%');
		expect(formatSharePct(0.004)).toBe('<1%');
		expect(formatSharePct(0)).toBe('0%');
	});
});

describe('donutSegments', () => {
	const circumference = 2 * Math.PI * 44;

	test('places exact arcs clockwise with uniform gaps and visible tiny slices', () => {
		const segments = donutSegments(
			[
				{ pubkey: keyA, share: 0.6 },
				{ pubkey: keyB, share: 0.399 },
				{ pubkey: keyC, share: 0.001 }
			],
			circumference,
			2
		);
		expect(segments.map((s) => s.pubkey)).toEqual([keyA, keyB, keyC]);
		// Offsets advance by exact full arcs (0, 60%, 99.9% of circumference).
		expect(segments[0].offset).toBe(0);
		expect(segments[1].offset).toBeCloseTo(-0.6 * circumference, 6);
		expect(segments[2].offset).toBeCloseTo(-0.999 * circumference, 6);
		for (const seg of segments) expect(seg.length).toBeGreaterThan(0);
		expect(segments[2].length).toBeCloseTo(0.001 * circumference * 0.5, 6);
	});

	test('draws a full closed ring for a single slice and nothing for empty input', () => {
		const single = donutSegments([{ pubkey: keyA, share: 1 }], circumference, 2);
		expect(single).toHaveLength(1);
		expect(single[0].length).toBe(circumference);
		expect(single[0].offset).toBe(0);

		expect(donutSegments([], circumference)).toEqual([]);
		expect(donutSegments([{ pubkey: keyA, share: 0 }], circumference)).toEqual([]);
	});
});
