/**
 * Reconcile decision for the native group-metadata cache. The phone's own rows
 * (signature, sync time, icon presence) are the source of truth, so a wiped
 * table, an account switch, or a lost icon self-heals on the next sync pass.
 */

export const NATIVE_GROUP_META_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface NativeGroupMetaCacheEntry {
	gid: string;
	metaSig: string | null;
	metaSyncedAt: number;
	hasIcon: boolean;
}

export function shouldPushNativeGroupMeta(input: {
	cached: NativeGroupMetaCacheEntry | undefined;
	sig: string;
	hasIconSource: boolean;
	/** Remote URL icons are content re-probed after the TTL; emoji keys are exact. */
	ttlApplies: boolean;
	now?: number;
	ttlMs?: number;
}): boolean {
	const {
		cached,
		sig,
		hasIconSource,
		ttlApplies,
		now = Date.now(),
		ttlMs = NATIVE_GROUP_META_TTL_MS
	} = input;
	if (!cached) return true;
	if (cached.metaSig !== sig) return true;
	if (hasIconSource && !cached.hasIcon) return true;
	if (ttlApplies && now - cached.metaSyncedAt >= ttlMs) return true;
	return false;
}
