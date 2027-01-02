/**
 * Allowlisted, privacy-redacted group sync diagnostics for bug reports.
 *
 * Both Copy (plain text) and Export (JSON) read the same report built here:
 * field-by-field construction (never spread source records), 8-hex prefixes for
 * group/self identifiers, and no message text, group names, member pubkey lists,
 * MLS state bytes or epoch/payload keys. Pure functions stay free of runtime
 * service imports so they run in Node tests; the async collector dynamic-imports
 * live stores only when a user clicks a button.
 */

import type { StoredChatGroup } from '$lib/services/chatGroups.svelte';
import type { StoredChatSyncIssue } from '$lib/services/chatGroupMessages.svelte';
import type { StoredChatOutboxRecord } from '$lib/storage/chatStorage';

const MAX_DETAIL_CHARS = 300;
const SHORT_ID_CHARS = 8;

export interface GroupCatchUpSummary {
	checked: number;
	recovered: number;
	snapshots: number;
	failedSnapshots: number;
	fromCursor: number;
}

export interface GroupRepairSummary {
	repaired: boolean;
	viaDocument?: boolean;
	removed: boolean;
	checked: number;
	recovered: number;
	oldEpoch: string;
	newEpoch: string;
}

export interface GroupDiagnosticsSessionInput {
	catchUp?: GroupCatchUpSummary | null;
	repair?: GroupRepairSummary | null;
	recovery?: 'success' | 'failure' | null;
	repairRequested?: boolean;
	multiDeviceActive?: boolean;
}

export interface GroupDiagnosticsInput {
	generatedAt: string;
	app: {
		semver?: string | null;
		version?: string | null;
		native: boolean;
		online?: boolean | null;
	};
	group: StoredChatGroup;
	currentEpoch?: bigint | string | number | null;
	memberCount?: number;
	unopened: { cursor?: number | null; verdict?: string | null };
	coordinator: {
		label?: string | null;
		relays: string[];
		health?: { status: string; lastError?: string; lastFailureAt?: number } | null;
	};
	syncIssues: StoredChatSyncIssue[];
	unrecoveredDropCount: number;
	outbox: StoredChatOutboxRecord[];
	crashes?: DiagnosticCrashInput[];
	session?: GroupDiagnosticsSessionInput;
}

export interface GroupSyncDiagnosticsReport {
	schema: 'cordn-sync-diagnostics-v1';
	generatedAt: string;
	app: {
		semver: string | null;
		version: string | null;
		platform: 'native' | 'web';
		online: boolean | null;
	};
	group: {
		idPrefix: string;
		ownerPubkeyPrefix: string | null;
		createdAt: number;
		status: string;
		removed: boolean;
		poisoned: boolean;
		joinEpoch: string | null;
		currentEpoch: string | null;
		lastCursor: number;
		fetchCursor: number;
		removedAtCursor: number | null;
		poisonedAtCursor: number | null;
		lineCursor: number | null;
		firstUnopenedCursor: number | null;
		healedCursor: number | null;
		staleMark: { cursor: number; unopenableCount: number } | null;
		skippedSiblingCommit: { epoch: string; cursor: number } | null;
		branch: { kind: string; sinceEpoch: string } | null;
		appliedDocument: { cursor: number; fingerprint: string | null } | null;
		commitPoint: { epoch: string; cursor: number; published: boolean | null } | null;
		forkDecision: { epoch: string; by: string } | null;
		formerEpochKeyCount: number;
		snapshotCount: number;
		hasHealthySnapshot: boolean;
		loadedWindowMessages: number;
		memberCount: number | null;
	};
	unopened: { cursor: number | null; verdict: string | null };
	coordinator: {
		key: string;
		label: string | null;
		health: string;
		lastError: string | null;
		lastFailureAt: number | null;
		relays: string[];
	};
	syncIssues: {
		count: number;
		unrecoveredDrops: number;
		items: Array<{
			cursor: number;
			createdAt: number;
			recovered: boolean;
			detail: string;
		}>;
	};
	outbox: {
		pendingCount: number;
		items: Array<{
			seq: number;
			kind: number | null;
			createdAt: number;
			state: string;
			attempts: number;
			lastAttemptAt: number | null;
			lastError: string | null;
			emojiBlocked: boolean;
		}>;
	};
	multiDevice: { active: boolean };
	session: {
		catchUp: GroupCatchUpSummary | null;
		repair: {
			repaired: boolean;
			viaDocument: boolean | null;
			removed: boolean;
			checked: number;
			recovered: number;
			oldEpoch: string;
			newEpoch: string;
		} | null;
		recovery: 'success' | 'failure' | null;
		repairRequested: boolean;
	};
	recentCrashes: DiagnosticCrashReport[];
}

export interface DiagnosticCrashReport {
	at: number;
	kind: string;
	message: string;
	stack: string | null;
	version: string | null;
	path: string | null;
}

/**
 * First line only (drops stack traces), strips serialization payload excerpts
 * (`JSON input:` / `payload:`), redacts long base64/hex blobs and caps length.
 * Never throws on non-string or hostile toString values.
 */
export function sanitizeDiagnosticDetail(input: unknown, max = MAX_DETAIL_CHARS): string {
	if (input === undefined || input === null) return '';
	let text: string;
	try {
		text = typeof input === 'string' ? input : String(input);
	} catch {
		return '';
	}
	if (!text) return '';
	text = (text.split(/\r?\n/, 1)[0] ?? '').trim();
	let cutAt = -1;
	for (const marker of ['JSON input:', 'payload:']) {
		const idx = text.indexOf(marker);
		if (idx >= 0 && (cutAt === -1 || idx < cutAt)) cutAt = idx;
	}
	if (cutAt >= 0) text = cutAt > 0 ? text.slice(0, cutAt).trim() : '[payload omitted]';
	text = text.replace(/[A-Za-z0-9+/=_-]{120,}/g, '[data omitted]').trim();
	if (max > 0 && text.length > max) {
		return text.slice(0, Math.max(0, max - 1)) + '…';
	}
	return text;
}

function cleanOrNull(value: unknown): string | null {
	const cleaned = sanitizeDiagnosticDetail(value);
	return cleaned || null;
}

function finiteOrNull(value: number | undefined | null): number | null {
	return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function bigintOrNull(value: bigint | string | number | undefined | null): string | null {
	if (value === undefined || value === null) return null;
	try {
		return value.toString();
	} catch {
		return null;
	}
}

function numField(value: number): number {
	return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** Pure allowlist projection: the only place fields from records enter a report. */
export function buildGroupSyncDiagnostics(
	input: GroupDiagnosticsInput
): GroupSyncDiagnosticsReport {
	const { group } = input;
	const catchUp = input.session?.catchUp;
	const repair = input.session?.repair;
	const outboxItems = (input.outbox ?? [])
		.filter((entry) => entry && entry.groupId === group.id)
		.map((entry) => ({
			seq: numField(entry.seq),
			kind: finiteOrNull(entry.kind),
			createdAt: numField(entry.createdAt),
			state: entry.state,
			attempts: numField(entry.attempts),
			lastAttemptAt: finiteOrNull(entry.lastAttemptAt),
			lastError: cleanOrNull(entry.lastError),
			emojiBlocked: entry.emojiBlocked ?? false
		}));

	return {
		schema: 'cordn-sync-diagnostics-v1',
		generatedAt: input.generatedAt || new Date().toISOString(),
		app: {
			semver: input.app.semver ?? null,
			version: input.app.version ?? null,
			platform: input.app.native ? 'native' : 'web',
			online: input.app.online ?? null
		},
		group: {
			idPrefix: group.id.slice(0, SHORT_ID_CHARS),
			ownerPubkeyPrefix: group.ownerPubkey ? group.ownerPubkey.slice(0, SHORT_ID_CHARS) : null,
			createdAt: numField(group.createdAt),
			status: group.status ?? 'active',
			removed: group.status === 'removed',
			poisoned: group.status === 'poisoned',
			joinEpoch: bigintOrNull(group.joinEpoch),
			currentEpoch: bigintOrNull(input.currentEpoch),
			lastCursor: numField(group.lastCursor),
			fetchCursor: numField(group.fetchCursor),
			removedAtCursor: finiteOrNull(group.removedAtCursor),
			poisonedAtCursor: finiteOrNull(group.poisonedAtCursor),
			lineCursor: finiteOrNull(group.lineCursor),
			firstUnopenedCursor: finiteOrNull(group.firstUnopenedCursor),
			healedCursor: finiteOrNull(group.healedCursor),
			staleMark: group.staleMark
				? {
						cursor: numField(group.staleMark.cursor),
						unopenableCount: numField(group.staleMark.unopenableCount)
					}
				: null,
			skippedSiblingCommit: group.skippedSiblingCommit
				? {
						epoch: group.skippedSiblingCommit.epoch,
						cursor: numField(group.skippedSiblingCommit.cursor)
					}
				: null,
			branch: group.branch
				? { kind: group.branch.kind, sinceEpoch: group.branch.sinceEpoch }
				: null,
			appliedDocument: group.appliedDocument
				? {
						cursor: numField(group.appliedDocument.cursor),
						fingerprint: group.appliedDocument.fingerprint ?? null
					}
				: null,
			commitPoint: group.commitPoint
				? {
						epoch: group.commitPoint.epoch,
						cursor: numField(group.commitPoint.cursor),
						published: group.commitPoint.published ?? null
					}
				: null,
			forkDecision: group.forkDecision
				? { epoch: group.forkDecision.epoch, by: group.forkDecision.by }
				: null,
			formerEpochKeyCount: group.formerPayloadKeys
				? Object.keys(group.formerPayloadKeys).length
				: 0,
			snapshotCount: Array.isArray(group.snapshots) ? group.snapshots.length : 0,
			hasHealthySnapshot: Array.isArray(group.snapshots)
				? group.snapshots.some((snapshot) => snapshot?.status === 'healthy')
				: false,
			loadedWindowMessages: Array.isArray(group.messages) ? group.messages.length : 0,
			memberCount: finiteOrNull(input.memberCount)
		},
		unopened: {
			cursor: finiteOrNull(input.unopened.cursor),
			verdict: input.unopened.verdict ?? null
		},
		coordinator: {
			key: group.coordinatorKey,
			label: input.coordinator.label
				? sanitizeDiagnosticDetail(input.coordinator.label, 120) || null
				: null,
			health: input.coordinator.health?.status ?? 'unknown',
			lastError: cleanOrNull(input.coordinator.health?.lastError),
			lastFailureAt: finiteOrNull(input.coordinator.health?.lastFailureAt),
			relays: (input.coordinator.relays ?? []).filter((r) => typeof r === 'string').slice(0, 20)
		},
		syncIssues: {
			count: input.syncIssues.length,
			unrecoveredDrops: numField(input.unrecoveredDropCount),
			items: input.syncIssues.map((issue) => ({
				cursor: numField(issue.cursor),
				createdAt: numField(issue.createdAt),
				recovered: issue.recovered ?? false,
				detail: sanitizeDiagnosticDetail(issue.detail)
			}))
		},
		outbox: { pendingCount: outboxItems.length, items: outboxItems },
		multiDevice: { active: input.session?.multiDeviceActive ?? false },
		session: {
			catchUp: catchUp
				? {
						checked: numField(catchUp.checked),
						recovered: numField(catchUp.recovered),
						snapshots: numField(catchUp.snapshots),
						failedSnapshots: numField(catchUp.failedSnapshots),
						fromCursor: numField(catchUp.fromCursor)
					}
				: null,
			repair: repair
				? {
						repaired: repair.repaired === true,
						viaDocument: repair.viaDocument ?? null,
						removed: repair.removed === true,
						checked: numField(repair.checked),
						recovered: numField(repair.recovered),
						oldEpoch: repair.oldEpoch,
						newEpoch: repair.newEpoch
					}
				: null,
			recovery: input.session?.recovery ?? null,
			repairRequested: input.session?.repairRequested ?? false
		},
		recentCrashes: projectDiagnosticCrashes(input.crashes ?? [])
	};
}

export interface DiagnosticCrashInput {
	t?: number;
	kind?: string;
	message?: string;
	stack?: string;
	version?: string;
	url?: string;
}

/** Reads the localStorage `cordn.diagnostics` ring buffer, tolerating corrupt JSON or non-array data. */
export function readDiagnosticCrashes(): DiagnosticCrashInput[] {
	try {
		if (typeof localStorage === 'undefined') return [];
		const parsed: unknown = JSON.parse(localStorage.getItem('cordn.diagnostics') ?? '[]');
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(
			(entry): entry is DiagnosticCrashInput => !!entry && typeof entry === 'object'
		);
	} catch {
		return [];
	}
}

/** Projects crash ring-buffer entries to pathname-only URLs and capped stacks. */
export function projectDiagnosticCrashes(
	crashes: DiagnosticCrashInput[],
	limit = 5
): DiagnosticCrashReport[] {
	return crashes.slice(-limit).map((entry) => {
		const frames = entry.stack
			? entry.stack
					.split('\n')
					.slice(1, 4)
					.map((line) => line.trim())
					.join(' | ')
					.replace(/https?:\/\/[^\s/]+/g, '')
			: '';
		let path: string | null = null;
		if (typeof entry.url === 'string' && entry.url) {
			try {
				// Path only (no query/hash); shorten 32+ char hex ids in route params too.
				path =
					(new URL(entry.url, 'https://cordn.invalid').pathname || '').replace(
						/[0-9a-fA-F]{32,}/g,
						(hex) => hex.slice(0, SHORT_ID_CHARS)
					) || null;
			} catch {
				path = null;
			}
		}
		return {
			at: finiteOrNull(entry.t) ?? 0,
			kind: cleanOrNull(entry.kind) ?? 'error',
			message: cleanOrNull(entry.message) ?? 'unknown error',
			stack: cleanOrNull(frames),
			version: typeof entry.version === 'string' ? entry.version.slice(0, 64) : null,
			path
		};
	});
}

function isoTime(ms: number): string {
	try {
		const date = new Date(ms);
		return Number.isFinite(date.getTime()) ? date.toISOString() : `invalid-time(${ms})`;
	} catch {
		return `invalid-time(${ms})`;
	}
}

function dash(value: unknown): string {
	if (value === undefined || value === null || value === '') return '-';
	return String(value);
}

/** Compact, paste-ready plain text rendered ONLY from an already-redacted report. */
export function formatGroupSyncDiagnosticsText(report: GroupSyncDiagnosticsReport): string {
	const g = report.group;
	const lines: string[] = [
		`cordn sync diagnostics v1 · ${report.generatedAt}`,
		`app: semver=${dash(report.app.semver)} build=${dash(report.app.version)} platform=${report.app.platform} online=${dash(report.app.online)}`,
		`group ${g.idPrefix}: status=${g.status} removed=${g.removed} poisoned=${g.poisoned} epoch=${dash(g.currentEpoch)} joinEpoch=${dash(g.joinEpoch)} cursor=${g.fetchCursor}/${g.lastCursor}`,
		`  owner=${dash(g.ownerPubkeyPrefix)} created=${isoTime(g.createdAt)} loadedWindowMessages=${g.loadedWindowMessages} members=${dash(g.memberCount)} snapshots=${g.snapshotCount} (healthy=${g.hasHealthySnapshot}) formerEpochKeys=${g.formerEpochKeyCount} multiDevice=${report.multiDevice.active}`,
		`  unopened=${dash(report.unopened.cursor)} verdict=${dash(report.unopened.verdict)} firstUnopened=${dash(g.firstUnopenedCursor)} healed=${dash(g.healedCursor)} line=${dash(g.lineCursor)} removedAt=${dash(g.removedAtCursor)} poisonedAt=${dash(g.poisonedAtCursor)}`,
		`  staleMark=${g.staleMark ? `${g.staleMark.cursor}(${g.staleMark.unopenableCount})` : '-'} siblingSkip=${g.skippedSiblingCommit ? `${g.skippedSiblingCommit.cursor}@${g.skippedSiblingCommit.epoch}` : '-'} branch=${g.branch ? `${g.branch.kind}@${g.branch.sinceEpoch}` : '-'} appliedDocCursor=${dash(g.appliedDocument?.cursor)} commitPoint=${g.commitPoint ? `${g.commitPoint.cursor}@${g.commitPoint.epoch}(published=${dash(g.commitPoint.published)})` : '-'} fork=${g.forkDecision ? `${g.forkDecision.epoch}(${g.forkDecision.by})` : '-'}`,
		`coordinator ${report.coordinator.key}${report.coordinator.label ? ` (${report.coordinator.label})` : ''}: health=${report.coordinator.health} lastFailureAt=${report.coordinator.lastFailureAt !== null ? isoTime(report.coordinator.lastFailureAt) : '-'} lastError=${report.coordinator.lastError ?? '-'}`,
		`  relays: ${report.coordinator.relays.length ? report.coordinator.relays.join(', ') : '-'}`,
		`sync issues: count=${report.syncIssues.count} unrecoveredDrops=${report.syncIssues.unrecoveredDrops}`
	];
	for (const issue of report.syncIssues.items) {
		lines.push(
			`  #${issue.cursor} ${isoTime(issue.createdAt)}${issue.recovered ? ' [recovered]' : ''} ${issue.detail}`
		);
	}
	lines.push(`outbox: pending=${report.outbox.pendingCount}`);
	for (const item of report.outbox.items) {
		lines.push(
			`  seq=${item.seq} kind=${dash(item.kind)} state=${item.state} attempts=${item.attempts} at=${isoTime(item.createdAt)} emojiBlocked=${item.emojiBlocked} lastError=${item.lastError ?? '-'}`
		);
	}
	const s = report.session;
	lines.push(
		`session: multiDevice=${report.multiDevice.active} recovery=${dash(s.recovery)} repairRequested=${s.repairRequested}`,
		`  catchUp=${s.catchUp ? `checked=${s.catchUp.checked} recovered=${s.catchUp.recovered} snapshots=${s.catchUp.snapshots} failed=${s.catchUp.failedSnapshots} from=${s.catchUp.fromCursor}` : '-'} repair=${s.repair ? `repaired=${s.repair.repaired} viaDoc=${dash(s.repair.viaDocument)} removed=${s.repair.removed} checked=${s.repair.checked} recovered=${s.repair.recovered} epoch=${s.repair.oldEpoch}->${s.repair.newEpoch}` : '-'}`
	);
	lines.push(`recent crashes: count=${report.recentCrashes.length}`);
	for (const crash of report.recentCrashes) {
		lines.push(
			`  ${isoTime(crash.at)} ${crash.kind} ${crash.message}${crash.version ? ` (build=${crash.version.slice(0, 8)})` : ''}${crash.path ? ` path=${crash.path}` : ''}${crash.stack ? `\n    at ${crash.stack}` : ''}`
		);
	}
	return lines.join('\n');
}

/**
 * Gathers live local state for `groupId` and projects it through the allowlist
 * builder. Optional pieces (MLS decode, outbox storage, localStorage crashes)
 * are individually guarded so diagnostics still build when one subsystem fails.
 */
export async function collectGroupSyncDiagnostics(
	groupId: string,
	session: GroupDiagnosticsSessionInput = {}
): Promise<GroupSyncDiagnosticsReport> {
	const [chatGroups, groupMessages, coordinators, healthMod, storageMod, nativeShims] =
		await Promise.all([
			import('$lib/services/chatGroups.svelte'),
			import('$lib/services/chatGroupMessages.svelte'),
			import('$lib/services/chatCoordinators.svelte'),
			import('$lib/services/coordinatorHealth.svelte'),
			import('$lib/storage/chatStorage'),
			import('$lib/services/nativeShims')
		]);

	const group = chatGroups.getChatGroup(groupId);
	if (!group) throw new Error('Group not found on this device');

	let currentEpoch: bigint | string | number | null;
	try {
		currentEpoch = chatGroups.decodeStoredGroupState(group).groupContext.epoch.toString();
	} catch {
		currentEpoch = null;
	}

	let memberCount: number;
	try {
		memberCount = chatGroups.listChatGroupMembers(group.id).length;
	} catch {
		memberCount = 0;
	}

	const syncIssues = chatGroups.listChatGroupSyncIssues(group.id);
	const unrecoveredDropCount = syncIssues.filter((issue) =>
		groupMessages.isUnrecoveredDropIssue(issue)
	).length;

	const coordinatorRecord = coordinators.getChatCoordinator(group.coordinatorKey);
	const coordinatorHealth = healthMod.coordinatorHealthStore.byCoordinator.get(
		group.coordinatorKey.trim().toLowerCase()
	);

	let outbox: StoredChatOutboxRecord[];
	try {
		const storage = await storageMod.getChatStorage();
		outbox = await storage.listOutboxEntries(group.ownerPubkey);
	} catch {
		outbox = [];
	}

	const crashes = readDiagnosticCrashes();

	return buildGroupSyncDiagnostics({
		generatedAt: new Date().toISOString(),
		app: {
			semver: typeof __APP_SEMVER__ === 'string' ? __APP_SEMVER__ : null,
			version: typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : null,
			native: nativeShims.isNativePlatform(),
			online: typeof navigator !== 'undefined' ? navigator.onLine : null
		},
		group,
		currentEpoch,
		memberCount,
		unopened: chatGroups.getChatGroupUnopened(group.id),
		coordinator: {
			label: coordinators.getCoordinatorLabel(group.coordinatorKey),
			relays: coordinatorRecord?.relays ?? [],
			health: coordinatorHealth
				? {
						status: coordinatorHealth.status,
						lastError: coordinatorHealth.lastError,
						lastFailureAt: coordinatorHealth.lastFailureAt
					}
				: null
		},
		syncIssues,
		unrecoveredDropCount,
		outbox,
		crashes,
		session
	});
}
