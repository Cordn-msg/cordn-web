import { describe, expect, test } from 'vitest';

import type { StoredChatGroup } from '$lib/services/chatGroups.svelte';
import type { StoredChatOutboxRecord } from '$lib/storage/chatStorage';
import {
	buildGroupSyncDiagnostics,
	formatGroupSyncDiagnosticsText,
	sanitizeDiagnosticDetail,
	type GroupDiagnosticsInput
} from '$lib/services/groupDiagnostics';

const GROUP_ID = '0123456789abcdef'.repeat(4); // 64 hex chars, prefix 01234567
const OTHER_GROUP_ID = 'fedcba9876543210'.repeat(4);
const SELF_PUBKEY = 'b'.repeat(64);
const MEMBER_PUBKEY = 'd'.repeat(64);
const COORD_PUBKEY = 'c'.repeat(64);

const PLAINTEXT_CANARY = 'CANARY-PLAINTEXT-message-body-9f8e7d';
const GROUP_NAME_CANARY = 'CANARY-GROUP-NAME-private-label';
const GROUP_DESC_CANARY = 'CANARY-GROUP-DESCRIPTION-private-notes';
const IMAGE_URL_CANARY = 'https://images.invalid/CANARY-IMAGE-URL.png';
const STATE_B64_CANARY = 'CANARYSTATEBASE64' + 'A'.repeat(300);
const OUTBOX_CONTENT_CANARY = 'CANARY-OUTBOX-CONTENT-plaintext-draft';
const OTHER_OUTBOX_CANARY = 'CANARY-OTHER-GROUP-OUTBOX-plaintext';
const TAG_CANARY = 'CANARY-TAG-reply-secret';
const KEY_B64_CANARY = 'CANARY-PAYLOAD-KEY-material-base64';
const CLIENT_STATE_CANARY = 'CANARY-COMMIT-CLIENT-STATE-serialized-mls';
const KP_REF_CANARY = 'CANARY-KEY-PACKAGE-REF-ref';
const CRASH_STACK_CANARY = 'CANARY-STACK-INNER-FRAME';
const CRASH_QUERY_CANARY = 'CANARY-QUERY-TOKEN';

function makeInput(): GroupDiagnosticsInput {
	const group = {
		id: GROUP_ID,
		ownerPubkey: SELF_PUBKEY,
		coordinatorKey: COORD_PUBKEY,
		createdAt: 1_700_000_000_000,
		stateBase64: STATE_B64_CANARY,
		lastCursor: 12,
		fetchCursor: 10,
		messages: [
			{ id: 'm1', cursor: 11, content: PLAINTEXT_CANARY, text: PLAINTEXT_CANARY }
		] as unknown as StoredChatGroup['messages'],
		syncIssues: [],
		snapshots: [
			{
				groupId: GROUP_ID,
				status: 'healthy',
				epoch: '4',
				cursor: 10,
				createdAt: 1_699_999_000_000,
				stateBase64: STATE_B64_CANARY
			}
		],
		status: 'active',
		joinEpoch: 3n,
		metadata: {
			name: GROUP_NAME_CANARY,
			description: GROUP_DESC_CANARY,
			imageUrl: IMAGE_URL_CANARY,
			adminPubkeys: [SELF_PUBKEY, MEMBER_PUBKEY]
		},
		joinedWithKeyPackageRef: KP_REF_CANARY,
		appliedDocument: { address: `30616:${COORD_PUBKEY}:doc`, cursor: 9, fingerprint: 'fp123' },
		commitPoint: { epoch: '4', cursor: 10, clientState: CLIENT_STATE_CANARY, published: true },
		formerPayloadKeys: { '3': KEY_B64_CANARY },
		staleMark: { cursor: 10, unopenableCount: 2 },
		lineCursor: 7,
		firstUnopenedCursor: 8,
		skippedSiblingCommit: { epoch: '4', cursor: 9 },
		branch: { kind: 'live', sinceEpoch: '4' }
	} as StoredChatGroup;

	const outbox = [
		{
			seq: 101,
			groupId: GROUP_ID,
			ownerPubkey: SELF_PUBKEY,
			content: OUTBOX_CONTENT_CANARY,
			tags: [['e', TAG_CANARY]],
			replyTo: { id: TAG_CANARY, content: OUTBOX_CONTENT_CANARY },
			createdAt: 1_700_000_010_000,
			state: 'failed',
			attempts: 3,
			lastAttemptAt: 1_700_000_020_000,
			lastError: 'post failed payload: PAYLOAD_EXCERPT_CANARY',
			emojiBlocked: false
		},
		{
			seq: 102,
			groupId: OTHER_GROUP_ID,
			ownerPubkey: SELF_PUBKEY,
			content: OTHER_OUTBOX_CANARY,
			tags: [],
			createdAt: 1_700_000_011_000,
			state: 'queued',
			attempts: 0
		}
	] as unknown as StoredChatOutboxRecord[];

	return {
		generatedAt: '2027-01-02T12:00:00.000Z',
		app: { semver: '0.9.0', version: 'abc123sha', native: false, online: true },
		group,
		currentEpoch: 4n,
		memberCount: 2,
		unopened: { cursor: 8, verdict: 'behind' },
		coordinator: {
			label: 'Public Relay Coordinator',
			relays: ['wss://relay-one.example.com', 'wss://relay-two.example.com'],
			health: {
				status: 'degraded',
				lastError: 'timeout after 20s\nError: stack frame',
				lastFailureAt: 1_700_000_005_000
			}
		},
		syncIssues: [
			{
				cursor: 11,
				createdAt: 1_700_000_001_000,
				detail: 'Sealed payload decrypt failed',
				recovered: false
			},
			{
				cursor: 10,
				createdAt: 1_700_000_002_000,
				detail: `detail-start-${'long detail text '.repeat(14)}-detail-end`,
				recovered: true
			}
		],
		unrecoveredDropCount: 1,
		outbox,
		crashes: [
			{ t: 1, kind: 'error', message: 'oldest dropped' },
			...Array.from({ length: 4 }, (_, i) => ({
				t: 1_700_000_010_000 + i,
				kind: 'error',
				message: `middle ${i}`
			})),
			{
				t: 1_700_000_030_000,
				kind: 'rejection',
				message: 'Unhandled crash boom',
				stack: `Error: Unhandled crash boom\n  at https://app.example.com/assets/chunk.js:10:20\n  at /app/chunk.js:20:10\n  at /app/chunk.js:30:10\n  at ${CRASH_STACK_CANARY}`,
				version: 'abc123sha-full-build-hash',
				url: `https://cordn.example/chat/${GROUP_ID}/info?token=${CRASH_QUERY_CANARY}#frag`
			}
		],
		session: {
			multiDeviceActive: true,
			repairRequested: false,
			recovery: 'failure',
			catchUp: {
				checked: 20,
				recovered: 1,
				snapshots: 2,
				failedSnapshots: 0,
				fromCursor: 5
			}
		}
	};
}

const ALL_CANARIES = [
	PLAINTEXT_CANARY,
	GROUP_NAME_CANARY,
	GROUP_DESC_CANARY,
	IMAGE_URL_CANARY,
	STATE_B64_CANARY.slice(0, 30),
	OUTBOX_CONTENT_CANARY,
	OTHER_OUTBOX_CANARY,
	TAG_CANARY,
	KEY_B64_CANARY,
	CLIENT_STATE_CANARY,
	KP_REF_CANARY,
	MEMBER_PUBKEY,
	CRASH_STACK_CANARY,
	CRASH_QUERY_CANARY,
	'PAYLOAD_EXCERPT_CANARY'
];

describe('buildGroupSyncDiagnostics privacy allowlist', () => {
	test('excludes planted plaintext, names, keys, MLS state, outbox bodies and member pubkeys from both JSON and text', () => {
		const report = buildGroupSyncDiagnostics(makeInput());
		const json = JSON.stringify(report);
		const text = formatGroupSyncDiagnosticsText(report);

		for (const canary of ALL_CANARIES) {
			expect(json).not.toContain(canary);
			expect(text).not.toContain(canary);
		}
		// Full 64-hex group id and self pubkey never appear (only 8-hex prefixes).
		expect(json).not.toContain(GROUP_ID);
		expect(json).not.toContain(SELF_PUBKEY);
		expect(text).not.toContain(GROUP_ID);
		expect(text).not.toContain(SELF_PUBKEY);
	});

	test('keeps public coordinator pubkey and relays in full, 8-hex group/owner prefixes, and full sanitized issue detail', () => {
		const report = buildGroupSyncDiagnostics(makeInput());

		expect(report.group.idPrefix).toBe(GROUP_ID.slice(0, 8));
		expect(report.group.ownerPubkeyPrefix).toBe(SELF_PUBKEY.slice(0, 8));
		expect(report.coordinator.key).toBe(COORD_PUBKEY);
		expect(report.coordinator.relays).toEqual([
			'wss://relay-one.example.com',
			'wss://relay-two.example.com'
		]);
		expect(report.coordinator.lastError).toBe('timeout after 20s');

		// Long issue detail is not truncated to the UI's 200 chars, but capped by sanitizer at 300.
		expect(report.syncIssues.items[1].detail.length).toBeGreaterThan(200);
		expect(report.syncIssues.items[1].detail.length).toBeLessThanOrEqual(300);
		expect(report.syncIssues.items[1].recovered).toBe(true);

		// Counts and metadata survive even where values are withheld.
		expect(report.group.loadedWindowMessages).toBe(1);
		expect(report.group.memberCount).toBe(2);
		expect(report.group.formerEpochKeyCount).toBe(1);
		expect(report.group.joinEpoch).toBe('3');
		expect(report.group.currentEpoch).toBe('4');
		expect(report.group.commitPoint).toEqual({ epoch: '4', cursor: 10, published: true });
		expect(formatGroupSyncDiagnosticsText(report)).toContain(`group ${GROUP_ID.slice(0, 8)}:`);
		expect(formatGroupSyncDiagnosticsText(report)).toContain(COORD_PUBKEY);
	});

	test('crash entries keep only the last 5 and strip URL query/hash plus long hex route params', () => {
		const report = buildGroupSyncDiagnostics(makeInput());

		expect(report.recentCrashes).toHaveLength(5);
		expect(report.recentCrashes[0].message).toBe('middle 0');
		const lastCrash = report.recentCrashes[report.recentCrashes.length - 1];
		expect(lastCrash).toMatchObject({
			kind: 'rejection',
			message: 'Unhandled crash boom',
			path: `/chat/${GROUP_ID.slice(0, 8)}/info`
		});
		expect(lastCrash.stack).not.toContain('app.example.com');
		expect(lastCrash.stack).toContain('chunk.js:10:20');
	});

	test('outbox mapping includes only the target group and metadata-only fields', () => {
		const report = buildGroupSyncDiagnostics(makeInput());

		expect(report.outbox.pendingCount).toBe(1);
		expect(report.outbox.items).toEqual([
			{
				seq: 101,
				kind: null,
				createdAt: 1_700_000_010_000,
				state: 'failed',
				attempts: 3,
				lastAttemptAt: 1_700_000_020_000,
				lastError: 'post failed',
				emojiBlocked: false
			}
		]);
		expect(Object.keys(report.outbox.items[0]).sort()).toEqual(
			[
				'seq',
				'kind',
				'createdAt',
				'state',
				'attempts',
				'lastAttemptAt',
				'lastError',
				'emojiBlocked'
			].sort()
		);
	});

	test('never serializes bigint and survives hostile or missing fields without throwing', () => {
		const input = makeInput();
		input.group.joinEpoch = 12345678901234567890n;
		input.currentEpoch = 98765432109876543210n;
		input.group.staleMark = undefined;
		input.crashes = [{ t: NaN, message: undefined, stack: undefined, url: 'not a url %%' }];

		const report = buildGroupSyncDiagnostics(input);
		expect(() => JSON.stringify(report)).not.toThrow();
		expect(report.group.joinEpoch).toBe('12345678901234567890');
		expect(report.group.currentEpoch).toBe('98765432109876543210');
		expect(report.recentCrashes[0].message).toBe('unknown error');
	});
});

describe('sanitizeDiagnosticDetail', () => {
	test('takes the first line only, dropping subsequent stack lines', () => {
		expect(sanitizeDiagnosticDetail('first line kept\nError: at secretFrame.ts:10:2')).toBe(
			'first line kept'
		);
	});

	test('cuts at JSON input: and payload: markers, including when marker leads the string', () => {
		expect(sanitizeDiagnosticDetail('Bad MLS commit JSON input: {"payload":"xyz"}')).toBe(
			'Bad MLS commit'
		);
		expect(sanitizeDiagnosticDetail('Request failed payload: msg_64=abc123')).toBe(
			'Request failed'
		);
		expect(sanitizeDiagnosticDetail('JSON input: {"msg":"secret"}')).toBe('[payload omitted]');
	});

	test('replaces >=120 character base64/hex-like runs with [data omitted]', () => {
		const blob = 'A'.repeat(119) + 'B';
		expect(sanitizeDiagnosticDetail(`before ${blob} after`)).toBe('before [data omitted] after');
		// 119 chars stays untouched.
		expect(sanitizeDiagnosticDetail(`x ${'C'.repeat(119)}`)).toBe(`x ${'C'.repeat(119)}`);
	});

	test('caps output length at max (default 300)', () => {
		const longText = 'word '.repeat(120);
		const cleaned = sanitizeDiagnosticDetail(longText);
		expect(cleaned.length).toBe(300);
		expect(cleaned.endsWith('…')).toBe(true);
		expect(sanitizeDiagnosticDetail(longText, 50).length).toBe(50);
	});

	test('handles non-string, null, undefined and hostile toString safely', () => {
		expect(sanitizeDiagnosticDetail(undefined)).toBe('');
		expect(sanitizeDiagnosticDetail(null)).toBe('');
		expect(sanitizeDiagnosticDetail('')).toBe('');
		expect(sanitizeDiagnosticDetail(42)).toBe('42');
		expect(
			sanitizeDiagnosticDetail({
				toString() {
					throw new Error('bad toString');
				}
			})
		).toBe('');
	});
});
