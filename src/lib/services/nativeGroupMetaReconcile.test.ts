import { expect, test } from 'vitest';
import {
	NATIVE_GROUP_META_TTL_MS,
	shouldPushNativeGroupMeta,
	type NativeGroupMetaCacheEntry
} from './nativeGroupMetaReconcile';

const SIG = 'title::emoji:🪢::{}';
const entry = (overrides: Partial<NativeGroupMetaCacheEntry> = {}): NativeGroupMetaCacheEntry => ({
	gid: 'g1',
	metaSig: SIG,
	metaSyncedAt: 1_000,
	hasIcon: true,
	...overrides
});

test('pushes a group the native cache does not know', () => {
	expect(
		shouldPushNativeGroupMeta({
			cached: undefined,
			sig: SIG,
			hasIconSource: true,
			ttlApplies: false
		})
	).toBe(true);
});

test('skips an unchanged emoji group regardless of age', () => {
	expect(
		shouldPushNativeGroupMeta({
			cached: entry(),
			sig: SIG,
			hasIconSource: true,
			ttlApplies: false,
			now: 1_000 + NATIVE_GROUP_META_TTL_MS * 10
		})
	).toBe(false);
});

test('pushes when the signature changed', () => {
	expect(
		shouldPushNativeGroupMeta({
			cached: entry(),
			sig: 'title2::emoji:🪢::{}',
			hasIconSource: true,
			ttlApplies: false
		})
	).toBe(true);
});

test('pushes when the native row lost its icon even if the signature matches', () => {
	expect(
		shouldPushNativeGroupMeta({
			cached: entry({ hasIcon: false }),
			sig: SIG,
			hasIconSource: true,
			ttlApplies: false
		})
	).toBe(true);
});

test('re-probes remote URL icons only after the TTL', () => {
	const now = 1_000 + NATIVE_GROUP_META_TTL_MS - 1;
	expect(
		shouldPushNativeGroupMeta({
			cached: entry(),
			sig: SIG,
			hasIconSource: true,
			ttlApplies: true,
			now
		})
	).toBe(false);
	expect(
		shouldPushNativeGroupMeta({
			cached: entry(),
			sig: SIG,
			hasIconSource: true,
			ttlApplies: true,
			now: 1_000 + NATIVE_GROUP_META_TTL_MS
		})
	).toBe(true);
});
