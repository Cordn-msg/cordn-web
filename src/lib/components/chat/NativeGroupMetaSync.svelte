<script lang="ts">
	// Headless native-only component: keeps the native group-metadata cache (display title,
	// rendered icon bytes + resolved member display labels) in sync so the key-less background
	// worker and its hidden preview can post rich, name-carrying notifications (roadmap §4.4).
	// Profile data is reactive-only in this app, so the sync must live in a component (where
	// `useProfileHints` works), not in the service layer.
	import {
		getNativeGroupMetaState,
		isNativePlatform,
		syncGroupMeta
	} from '$lib/services/nativeBridge';
	import { listChatGroups, listChatGroupMembers } from '$lib/services/chatGroups.svelte';
	import { activeAccount } from '$lib/services/accountManager.svelte';
	import { useProfileHints } from '$lib/services/useProfileHints.svelte';
	import { metadataRelays } from '$lib/services/relay-pool';
	import { normalizePubKey } from '$lib/utils';
	import {
		NATIVE_GROUP_META_TTL_MS,
		shouldPushNativeGroupMeta,
		type NativeGroupMetaCacheEntry
	} from '$lib/services/nativeGroupMetaReconcile';
	import {
		getChatGroupDisplayTitle,
		getChatGroupNotificationIcon,
		getChatGroupNotificationIconSource,
		renderNotificationIconFromSrc
	} from '$lib/components/chat/chatGroupDisplay';
	import { getChatPetname } from '$lib/services/chatPetnames.svelte';
	import { profileDisplayLabel } from '$lib/utils/profileName';

	const groups = $derived(listChatGroups());
	const activePubkey = $derived($activeAccount?.pubkey);

	// One profile-hint subscription over the union of every group's members.
	const allMemberPubkeys = $derived.by(() => {
		const active = activePubkey ? normalizePubKey(activePubkey) : '';
		const set = new Set<string>();
		for (const g of groups) {
			for (const m of listChatGroupMembers(g.id)) {
				const p = normalizePubKey(m.stablePubkey);
				if (p && p !== active) set.add(p);
			}
		}
		return [...set];
	});

	const profileHints = useProfileHints(() => allMemberPubkeys, { relays: metadataRelays });

	// Native-owned dedup: the phone's rows hold each group's last pushed signature, sync
	// time and icon presence. They are read back once per account and updated in memory as
	// pushes confirm, so a wiped table, account switch or lost icon self-heals on the next
	// pass (and a failed push is retried instead of being remembered as sent).
	let nativeMetaOwner = '';
	let nativeMeta: Map<string, NativeGroupMetaCacheEntry> | null = null;
	let nativeMetaFetch: Promise<Map<string, NativeGroupMetaCacheEntry>> | null = null;

	function ensureNativeMeta(owner: string): Promise<Map<string, NativeGroupMetaCacheEntry>> {
		if (nativeMetaOwner !== owner) {
			nativeMetaOwner = owner;
			nativeMeta = null;
			nativeMetaFetch = null;
		}
		if (nativeMeta) return Promise.resolve(nativeMeta);
		nativeMetaFetch ??= (async () => {
			const state = await getNativeGroupMetaState();
			const map = new Map<string, NativeGroupMetaCacheEntry>();
			// Rows belong to the account recorded in native config; until seeding switches it,
			// another account's rows must not suppress this account's first push.
			if (state?.account && normalizePubKey(state.account) === normalizePubKey(owner)) {
				for (const entry of state.groups) map.set(entry.gid, entry);
			}
			if (nativeMetaOwner === owner) {
				nativeMeta = map;
				nativeMetaFetch = null;
			}
			return map;
		})();
		return nativeMetaFetch;
	}

	// Rasterization cache keyed by icon source (URL/data-URL) — avoids re-fetching image URLs
	// within a session; a failed render is not cached and retries on the next pass.
	const iconBytesBySrc = new Map<string, string>();

	/**
	 * Reactive dependency: a compact string that changes whenever ANY input the icon/title
	 * computation reads actually changes — group membership, metadata (icon/name/imageUrl), any
	 * member's loaded profile (picture/name/displayName/nip05), a petname, or the active identity.
	 *
	 * Reading these specific fields (not a coarse `void profileHints`) is what lets Svelte's
	 * fine-grained reactivity track deep mutations on the `$state` proxies — so a profile that
	 * loads AFTER the first pass, or a metadata edit, re-triggers the debounced flush. Replaces a
	 * timer backstop with the same reactivity the display layer already relies on.
	 */
	const metaSig = $derived.by(() => {
		let sig = (activePubkey ?? '') + '|';
		for (const g of groups) {
			sig +=
				g.id +
				':' +
				(g.metadata?.icon ?? '') +
				':' +
				(g.metadata?.name ?? '') +
				':' +
				(g.metadata?.imageUrl ?? '') +
				';';
			for (const m of listChatGroupMembers(g.id)) {
				const p = normalizePubKey(m.stablePubkey);
				const h = p ? profileHints[p] : undefined;
				sig +=
					(p ?? '') +
					',' +
					(h?.picture ?? '') +
					',' +
					(h?.name ?? '') +
					',' +
					(h?.displayName ?? '') +
					',' +
					(h?.nip05 ?? '') +
					',' +
					(getChatPetname(p) ?? '') +
					';';
			}
		}
		return sig;
	});

	$effect(() => {
		// Track the signature (a primitive string), so any deep mutation above re-runs this effect.
		void metaSig;
		// Debounce: collapse a burst of profile re-emits into one sync pass.
		const t = setTimeout(() => void flush(), 400);
		return () => clearTimeout(t);
	});

	async function flush() {
		const owner = activePubkey ?? '';
		// Nothing to keep in sync off the native shell — and nothing to rasterize.
		if (!isNativePlatform() || !owner) return;
		const cache = await ensureNativeMeta(owner);
		if ((activePubkey ?? '') !== owner) return;
		const pushes: Promise<void>[] = [];
		for (const g of groups) {
			if ((activePubkey ?? '') !== owner) return;
			const memberPubkeys = listChatGroupMembers(g.id)
				.map((m) => normalizePubKey(m.stablePubkey))
				.filter((p): p is string => Boolean(p));
			const ctx = { activePubkey, memberPubkeys, profileHints };
			const title = getChatGroupDisplayTitle({
				group: g,
				activePubkey,
				profileHints,
				memberPubkeys
			});
			const source = getChatGroupNotificationIconSource(g, ctx);
			// Resolved labels for the background preview's sender names: petname → profile,
			// with nothing for a member we know no name for (never an npub). Replaced
			// wholesale on every sync so departed members and cleared petnames drop out.
			const displayNames: Record<string, string> = {};
			for (const pubkey of memberPubkeys) {
				const label = profileDisplayLabel(profileHints[pubkey], pubkey);
				if (label) displayNames[pubkey] = label;
			}
			// Signature is built from the icon *source* token (emoji text or image URL), never
			// rasterized bytes, so an unchanged emoji group skips before any canvas render.
			const sig = `${title}::${source?.key ?? ''}::${JSON.stringify(displayNames)}`;
			const cached = cache.get(g.id);
			const ttlApplies = source?.kind === 'image' && /^https?:/i.test(source.url);
			const now = Date.now();
			if (
				!shouldPushNativeGroupMeta({
					cached,
					sig,
					hasIconSource: Boolean(source),
					ttlApplies,
					now
				})
			) {
				continue;
			}
			// Same signature but past the TTL: re-fetch the remote image instead of reusing
			// the cached bytes, so content changed behind the same URL can refresh.
			const refreshIcon = Boolean(
				cached &&
				cached.metaSig === sig &&
				ttlApplies &&
				now - cached.metaSyncedAt >= NATIVE_GROUP_META_TTL_MS
			);
			let iconBytes: string | null = null;
			if (source) {
				const src = getChatGroupNotificationIcon(g, ctx);
				if (src) {
					if (!refreshIcon && iconBytesBySrc.has(src)) {
						iconBytes = iconBytesBySrc.get(src) ?? null;
					} else {
						iconBytes = await renderNotificationIconFromSrc(src);
						if (iconBytes) iconBytesBySrc.set(src, iconBytes);
					}
				}
			}
			// Rasterizing the icon above can straddle an account switch: these labels and
			// title were resolved for [owner] and must never land on another account's row.
			if ((activePubkey ?? '') !== owner) return;
			// Never push an icon-less row over one that has an icon: a failed fetch/encode
			// retries on the next pass instead of blanking the notification avatar now.
			// A row with no icon yet still gets its title/labels (and stays retryable via
			// hasIcon=false in the cached entry).
			if (source && !iconBytes && cached?.hasIcon) continue;
			const pushedAt = Date.now();
			pushes.push(
				syncGroupMeta(g.id, title, iconBytes, displayNames, sig, pushedAt).then((ok) => {
					if (!ok) return;
					// The await can straddle another account switch — never write into its map.
					if ((activePubkey ?? '') !== owner || nativeMeta !== cache) return;
					cache.set(g.id, {
						gid: g.id,
						metaSig: sig,
						metaSyncedAt: pushedAt,
						hasIcon: Boolean(iconBytes)
					});
				})
			);
		}
		await Promise.all(pushes);
	}
</script>
