import { describe, expect, test } from 'vitest';

import type { MultiDeviceOwnerConfig } from '$lib/services/multiDevice.svelte';
import type { RelayTipProbe } from '$lib/services/multiDeviceDev.svelte';
import {
	buildMultiDeviceDiagnostics,
	formatMultiDeviceDiagnosticsText,
	type MultiDeviceDiagnosticsInput
} from '$lib/services/multiDeviceDiagnostics';

const EPH_PRIVATE_CANARY = '7'.repeat(64);
const DEK_PRIVATE_CANARY = '8'.repeat(64);
const EVENT_CONTENT_CANARY = 'CANARY-TIP-EVENT-SEALED-CONTENT-not-for-export';

function makeInput(): MultiDeviceDiagnosticsInput {
	const config = {
		ownerPubkey: 'a1b2c3d4' + 'e'.repeat(56),
		dTag: 'public-d-tag',
		ephemeralPrivateKey: EPH_PRIVATE_CANARY,
		ephemeralPubkey: '9'.repeat(64),
		dekPrivateKey: DEK_PRIVATE_CANARY,
		relays: ['wss://tip-one.example.com', 'wss://tip-two.example.com'],
		blossomServers: ['https://blossom-one.example.com/', 'https://blossom-two.example.com/'],
		lastSeenTip: {
			metaAddress: 'meta-sha-256-hash',
			groups: [{ gid: 'gid-one', address: 'addr-one-sha' }]
		},
		lastSeenTipEventId: 'f'.repeat(64),
		lastSeenTipCreatedAt: 1_700_000_000,
		pendingPublish: { resealGroups: ['gid-one'], resealMeta: true },
		unresolvedDocumentPulls: {
			'gid-two': { address: 'addr-two-sha', attempts: 4, lastAttemptAt: 1_700_000_010_000 }
		},
		publishedGroupEpochs: { 'gid-one': '12' },
		pendingTombstones: [{ gid: 'gid-three', epoch: 7 }],
		carriedTombstones: [{ gid: 'gid-four', epoch: 3 }],
		tipHistory: [
			{
				at: 1_700_000_001_000,
				eventId: 'e'.repeat(64),
				source: 'read',
				counts: {
					seeded: 2,
					forkResolved: 0,
					fastForwarded: 1,
					skipped: 0,
					dropped: 0,
					ignored: 0
				},
				added: [{ gid: 'gid-one', address: 'addr-one-sha' }],
				changed: [],
				removed: [],
				metaChanged: false
			}
		]
	} as MultiDeviceOwnerConfig;

	return {
		generatedAt: '2027-01-02T12:00:00.000Z',
		app: { semver: '0.9.0', version: 'buildsha', native: false },
		config,
		activity: [
			{ at: 1_700_000_002_000, level: 'info', text: 'Reconciled 2 groups cleanly' },
			{
				at: 1_700_000_003_000,
				level: 'warn',
				text: 'Tip fetch failed JSON input: SECRET-EXCERPT-BODY'
			}
		],
		relayRows: [
			{
				relay: 'wss://tip-one.example.com',
				eventId: 'f'.repeat(64),
				createdAt: 1_700_000_000,
				event: {
					id: 'f'.repeat(64),
					content: EVENT_CONTENT_CANARY
				} as unknown as RelayTipProbe['event']
			}
		],
		blobRows: [
			{
				server: 'https://blossom-one.example.com/',
				address: 'meta-sha-256-hash',
				kind: 'meta',
				present: false,
				status: 404,
				size: null,
				reason: 'HTTP 404'
			}
		]
	};
}

describe('buildMultiDeviceDiagnostics', () => {
	test('never includes ephemeral/dek private keys or probe event payloads, even in JSON or text', () => {
		const report = buildMultiDeviceDiagnostics(makeInput());
		const json = JSON.stringify(report);
		const text = formatMultiDeviceDiagnosticsText(report);

		for (const canary of [
			EPH_PRIVATE_CANARY,
			DEK_PRIVATE_CANARY,
			EVENT_CONTENT_CANARY,
			'SECRET-EXCERPT-BODY'
		]) {
			expect(json).not.toContain(canary);
			expect(text).not.toContain(canary);
		}
		expect(json).not.toContain('"ephemeralPrivateKey"');
		expect(json).not.toContain('"dekPrivateKey"');
		expect(Object.keys(report.probes.relays?.[0] ?? {})).not.toContain('event');
	});

	test('includes tip pointers, history, servers, pending work and full activity for debugging', () => {
		const report = buildMultiDeviceDiagnostics(makeInput());
		const json = JSON.stringify(report);
		const text = formatMultiDeviceDiagnosticsText(report);

		for (const expected of [
			'wss://tip-one.example.com',
			'https://blossom-two.example.com/',
			'meta-sha-256-hash',
			'addr-one-sha',
			'gid-two',
			'Reconciled 2 groups cleanly'
		]) {
			expect(json).toContain(expected);
			expect(text).toContain(expected);
		}
		expect(report.identity.ownerPubkeyPrefix).toBe('a1b2c3d4');
		expect(report.history[0].counts).toMatchObject({ seeded: 2, skipped: 0, fastForwarded: 1 });
		expect(report.tip?.groups).toEqual([{ gid: 'gid-one', address: 'addr-one-sha' }]);
	});

	test('handles null probes and empty history safely and serializes cleanly', () => {
		const input = makeInput();
		input.relayRows = null;
		input.blobRows = null;
		input.config.tipHistory = undefined;
		input.config.lastSeenTip = undefined;

		const report = buildMultiDeviceDiagnostics(input);
		expect(() => JSON.stringify(report)).not.toThrow();
		expect(report.tip).toBeNull();
		expect(report.probes.relays).toBeNull();
		expect(formatMultiDeviceDiagnosticsText(report)).toContain('local tip: none');
	});
});
