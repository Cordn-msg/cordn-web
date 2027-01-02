/**
 * Full multi-device dev report: tip pointers, transition history, servers used,
 * publish/pull bookkeeping, activity log, on-demand probe results and recent
 * crash entries. Field-by-field allowlist — never private keys (`ephemeralPrivateKey`,
 * `dekPrivateKey`) or raw tip Nostr `event` payloads from probes.
 */

import type { MultiDeviceOwnerConfig } from '$lib/services/multiDevice.svelte';
import type { MultiDeviceActivityEntry } from '$lib/services/multiDeviceActivity.svelte';
import type { RelayTipProbe, BlobProbe } from '$lib/services/multiDeviceDev.svelte';
import { sanitizeDiagnosticDetail, projectDiagnosticCrashes } from '$lib/services/groupDiagnostics';
import type { DiagnosticCrashInput, DiagnosticCrashReport } from '$lib/services/groupDiagnostics';

export interface MultiDeviceDiagnosticsInput {
	generatedAt: string;
	app: { semver?: string | null; version?: string | null; native: boolean };
	config: MultiDeviceOwnerConfig;
	activity: MultiDeviceActivityEntry[];
	relayRows: RelayTipProbe[] | null;
	blobRows: BlobProbe[] | null;
	crashes?: DiagnosticCrashInput[];
}

type TipPointerView = { gid: string; address: string };

export interface MultiDeviceDiagnosticsReport {
	schema: 'cordn-md-diagnostics-v1';
	generatedAt: string;
	app: { semver: string | null; version: string | null; platform: 'native' | 'web' };
	identity: {
		ownerPubkeyPrefix: string;
		ephemeralPubkey: string;
		dTag: string;
	};
	servers: { tipRelays: string[]; blossomHosts: string[] };
	tip: {
		eventId: string | null;
		createdAt: number | null;
		metaAddress: string | null;
		groups: TipPointerView[];
	} | null;
	pendingPublish: { resealGroups: string[] | 'all'; resealMeta: boolean } | null;
	unresolvedDocumentPulls: Array<{
		gid: string;
		address: string;
		attempts: number;
		lastAttemptAt: number;
	}>;
	publishedGroupEpochs: Record<string, string>;
	tombstones: {
		pending: Array<{ gid: string; epoch: number }>;
		carried: Array<{ gid: string; epoch: number }>;
	};
	history: Array<{
		at: number;
		eventId: string;
		source: 'read' | 'write';
		metaChanged: boolean;
		metaAddress: string | null;
		counts: Record<string, number> | null;
		added: TipPointerView[];
		removed: TipPointerView[];
		changed: TipPointerView[];
	}>;
	activity: Array<{ at: number; level: string; text: string }>;
	probes: {
		relays: Array<{
			relay: string;
			eventId: string | null;
			createdAt: number | null;
			reason: string | null;
		}> | null;
		blossom: Array<{
			server: string;
			address: string;
			kind: string;
			gid: string | null;
			present: boolean;
			status: number;
			size: number | null;
			reason: string | null;
		}> | null;
	};
	recentCrashes: DiagnosticCrashReport[];
}

function pointerView(p: { gid: string; address: string }): TipPointerView {
	return { gid: p.gid, address: p.address };
}

function cleanReason(value: string | undefined): string | null {
	if (!value) return null;
	return sanitizeDiagnosticDetail(value, 300) || null;
}

function isoOrDash(ms: number | null): string {
	if (ms === null || !Number.isFinite(ms)) return '-';
	try {
		return new Date(ms).toISOString();
	} catch {
		return String(ms);
	}
}

export function buildMultiDeviceDiagnostics(
	input: MultiDeviceDiagnosticsInput
): MultiDeviceDiagnosticsReport {
	const c = input.config;
	const unresolved = Object.entries(c.unresolvedDocumentPulls ?? {}).map(([gid, pull]) => ({
		gid,
		address: pull.address,
		attempts: pull.attempts,
		lastAttemptAt: pull.lastAttemptAt
	}));
	const publishedEpochs: Record<string, string> = {};
	for (const [gid, epoch] of Object.entries(c.publishedGroupEpochs ?? {})) {
		if (typeof epoch === 'string') publishedEpochs[gid] = epoch;
	}

	return {
		schema: 'cordn-md-diagnostics-v1',
		generatedAt: input.generatedAt || new Date().toISOString(),
		app: {
			semver: input.app.semver ?? null,
			version: input.app.version ?? null,
			platform: input.app.native ? 'native' : 'web'
		},
		identity: {
			ownerPubkeyPrefix: c.ownerPubkey.slice(0, 8),
			ephemeralPubkey: c.ephemeralPubkey,
			dTag: c.dTag
		},
		servers: {
			tipRelays: (c.relays ?? []).slice(),
			blossomHosts: (c.blossomServers ?? []).slice()
		},
		tip: c.lastSeenTip
			? {
					eventId: c.lastSeenTipEventId ?? null,
					createdAt: c.lastSeenTipCreatedAt ?? null,
					metaAddress: c.lastSeenTip.metaAddress ?? null,
					groups: (c.lastSeenTip.groups ?? []).map(pointerView)
				}
			: null,
		pendingPublish: c.pendingPublish
			? {
					resealGroups:
						c.pendingPublish.resealGroups === 'all'
							? 'all'
							: (c.pendingPublish.resealGroups ?? []).slice(),
					resealMeta: c.pendingPublish.resealMeta === true
				}
			: null,
		unresolvedDocumentPulls: unresolved,
		publishedGroupEpochs: publishedEpochs,
		tombstones: {
			pending: (c.pendingTombstones ?? []).map((t) => ({ gid: t.gid, epoch: t.epoch })),
			carried: (c.carriedTombstones ?? []).map((t) => ({ gid: t.gid, epoch: t.epoch }))
		},
		history: (c.tipHistory ?? []).map((h) => ({
			at: h.at,
			eventId: h.eventId,
			source: h.source,
			metaChanged: h.metaChanged === true,
			metaAddress: h.metaAddress ?? null,
			counts: h.counts
				? Object.fromEntries(
						Object.entries(h.counts).filter(
							(entry): entry is [string, number] =>
								typeof entry[1] === 'number' && Number.isFinite(entry[1])
						)
					)
				: null,
			added: (h.added ?? []).map(pointerView),
			removed: (h.removed ?? []).map(pointerView),
			changed: (h.changed ?? []).map(pointerView)
		})),
		activity: input.activity.map((entry) => ({
			at: entry.at,
			level: entry.level,
			text: sanitizeDiagnosticDetail(entry.text, 500)
		})),
		probes: {
			// Probe events carry the full Nostr event (sealed content) — project fields only.
			relays: input.relayRows
				? input.relayRows.map((r) => ({
						relay: r.relay,
						eventId: r.eventId,
						createdAt: r.createdAt,
						reason: cleanReason(r.reason)
					}))
				: null,
			blossom: input.blobRows
				? input.blobRows.map((b) => ({
						server: b.server,
						address: b.address,
						kind: b.kind,
						gid: b.gid ?? null,
						present: b.present,
						status: b.status,
						size: b.size,
						reason: cleanReason(b.reason)
					}))
				: null
		},
		recentCrashes: projectDiagnosticCrashes(input.crashes ?? [], 20)
	};
}

function countsText(counts: Record<string, number> | null): string {
	if (!counts) return '-';
	const parts = Object.entries(counts)
		.filter(([, v]) => v !== 0)
		.map(([k, v]) => `${k}=${v}`);
	return parts.length ? parts.join(',') : 'none';
}

/** Paste-ready text rendering ONLY from an already-redacted report. */
export function formatMultiDeviceDiagnosticsText(report: MultiDeviceDiagnosticsReport): string {
	const lines: string[] = [
		`cordn multi-device diagnostics v1 · ${report.generatedAt}`,
		`app: semver=${report.app.semver ?? '-'} build=${report.app.version ?? '-'} platform=${report.app.platform}`,
		`identity: ownerPrefix=${report.identity.ownerPubkeyPrefix} ephemeralPubkey=${report.identity.ephemeralPubkey} dTag=${report.identity.dTag}`,
		`tip relays (${report.servers.tipRelays.length}):`,
		...(report.servers.tipRelays.length ? report.servers.tipRelays.map((r) => `  ${r}`) : ['  -']),
		`blossom hosts (${report.servers.blossomHosts.length}):`,
		...(report.servers.blossomHosts.length
			? report.servers.blossomHosts.map((s) => `  ${s}`)
			: ['  -'])
	];
	if (report.tip) {
		lines.push(
			`local tip: eventId=${report.tip.eventId ?? '-'} createdAt=${isoOrDash(report.tip.createdAt)} metaAddress=${report.tip.metaAddress ?? '-'} groups=${report.tip.groups.length}`
		);
		for (const g of report.tip.groups) lines.push(`  ${g.gid} ${g.address}`);
	} else {
		lines.push('local tip: none');
	}
	lines.push(
		`pending publish: ${report.pendingPublish ? `resealMeta=${report.pendingPublish.resealMeta} resealGroups=${report.pendingPublish.resealGroups === 'all' ? 'all' : report.pendingPublish.resealGroups.join(',')}` : 'none'}`,
		`unresolved pulls (${report.unresolvedDocumentPulls.length}):`
	);
	for (const u of report.unresolvedDocumentPulls) {
		lines.push(
			`  ${u.gid} address=${u.address} attempts=${u.attempts} lastAttempt=${isoOrDash(u.lastAttemptAt)}`
		);
	}
	lines.push(`published epochs (${Object.keys(report.publishedGroupEpochs).length}):`);
	for (const [gid, epoch] of Object.entries(report.publishedGroupEpochs)) {
		lines.push(`  ${gid} epoch=${epoch}`);
	}
	lines.push(
		`tombstones: pending=${report.tombstones.pending.length} carried=${report.tombstones.carried.length}`,
		`history (${report.history.length}):`
	);
	for (const h of report.history) {
		lines.push(
			`  ${isoOrDash(h.at)} ${h.source === 'read' ? 'ingest' : 'publish'} eventId=${h.eventId} metaChanged=${h.metaChanged} counts=${countsText(h.counts)}${h.metaAddress ? ` meta=${h.metaAddress}` : ''}`
		);
		for (const g of h.added) lines.push(`    + ${g.gid} ${g.address}`);
		for (const g of h.changed) lines.push(`    ~ ${g.gid} ${g.address}`);
		for (const g of h.removed) lines.push(`    - ${g.gid} ${g.address}`);
	}
	lines.push(`activity (${report.activity.length}):`);
	for (const a of report.activity) {
		lines.push(`  ${isoOrDash(a.at)} ${a.level.toUpperCase()} ${a.text}`);
	}
	lines.push('probes:');
	if (!report.probes.relays) lines.push('  relays: not run');
	else {
		lines.push('  relays:');
		for (const r of report.probes.relays) {
			lines.push(
				`    ${r.relay} eventId=${r.eventId ?? 'missing'} createdAt=${isoOrDash(r.createdAt)}${r.reason ? ` reason=${r.reason}` : ''}`
			);
		}
	}
	if (!report.probes.blossom) lines.push('  blossom: not run');
	else {
		lines.push('  blossom:');
		for (const b of report.probes.blossom) {
			lines.push(
				`    ${b.server} ${b.kind} gid=${b.gid ?? '-'} address=${b.address} present=${b.present} status=${b.status} size=${b.size ?? '-'}${b.reason ? ` reason=${b.reason}` : ''}`
			);
		}
	}
	lines.push(`recent crashes (${report.recentCrashes.length}):`);
	for (const c of report.recentCrashes) {
		lines.push(
			`  ${isoOrDash(c.at)} ${c.kind} ${c.message}${c.path ? ` path=${c.path}` : ''}${c.stack ? `\n    at ${c.stack}` : ''}`
		);
	}
	return lines.join('\n');
}
