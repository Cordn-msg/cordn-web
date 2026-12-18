<script lang="ts">
	// Headless native-only component: keeps the native group-metadata cache (display title,
	// rendered icon bytes + resolved member display labels) in sync so the key-less background
	// worker and its hidden preview can post rich, name-carrying notifications (roadmap §4.4).
	// Profile data is reactive-only in this app, so the sync must live in a component (where
	// `useProfileHints` works), not in the service layer.
	import { isNativePlatform, syncGroupMeta } from '$lib/services/nativeBridge';
	import { listChatGroups, listChatGroupMembers } from '$lib/services/chatGroups.svelte';
	import { activeAccount } from '$lib/services/accountManager.svelte';
	import { useProfileHints } from '$lib/services/useProfileHints.svelte';
	import { metadataRelays } from '$lib/services/relay-pool';
	import { normalizePubKey } from '$lib/utils';
	import {
		loadSentGroupMeta,
		saveSentGroupMeta,
		SENT_GROUP_META_TTL_MS,
		type SentGroupMeta
	} from '$lib/services/nativeGroupMetaSent';
	import {
		getChatGroupDisplayTitle,
		getChatGroupNotificationIcon,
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

	// Bridge-call dedup: skip a group whose (title, icon source, member labels) hasn't
	// changed since the last push — across launches too, otherwise every cold start
	// re-rasterizes and re-pushes every group (see nativeGroupMetaSent).
	const lastSent = new Map<string, SentGroupMeta>();
	// Account the dedup map belongs to. The native row's cached title/icon/names are
	// cleared when the account changes (BackgroundStore.seedGroups) and wiped by
	// "log out and clean data", so the map must not suppress the re-send that refills them.
	let syncedOwner = '';
	// Only the account this component first sees may restore persisted signatures:
	// switching accounts reseeds the native table and drops the other account's rows,
	// so an earlier push proves nothing about what is cached.
	let restored = false;
	// Rasterization cache keyed by icon source (URL/data-URL) — avoids re-fetching image URLs
	// within a session; across launches the dedup map above skips the rasterization entirely.
	const iconBytesBySrc = new Map<string, string | null>();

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
		const owner = activePubkey ?? '';
		if (owner !== syncedOwner) {
			syncedOwner = owner;
			lastSent.clear();
			if (owner && !restored) {
				restored = true;
				for (const [gid, entry] of loadSentGroupMeta(owner)) lastSent.set(gid, entry);
			}
		}
		// Debounce: collapse a burst of profile re-emits into one sync pass.
		const t = setTimeout(() => void flush(), 400);
		return () => clearTimeout(t);
	});

	async function flush() {
		const owner = activePubkey ?? '';
		// Nothing to keep in sync off the native shell — and nothing to rasterize.
		if (!isNativePlatform()) return;
		let pushed = false;
		const pushes: Promise<void>[] = [];
		for (const g of groups) {
			const memberPubkeys = listChatGroupMembers(g.id)
				.map((m) => normalizePubKey(m.stablePubkey))
				.filter((p): p is string => Boolean(p));
			const title = getChatGroupDisplayTitle({
				group: g,
				activePubkey,
				profileHints,
				memberPubkeys
			});
			const src = getChatGroupNotificationIcon(g, {
				activePubkey,
				memberPubkeys,
				profileHints
			});
			// Resolved labels for the background preview's sender names: petname → profile,
			// with nothing for a member we know no name for (never an npub). Replaced
			// wholesale on every sync so departed members and cleared petnames drop out.
			const displayNames: Record<string, string> = {};
			for (const pubkey of memberPubkeys) {
				const label = profileDisplayLabel(profileHints[pubkey], pubkey);
				if (label) displayNames[pubkey] = label;
			}
			// Signature is built from the icon *source*, not its rasterized bytes, so an
			// unchanged group is skipped before any fetch/encode happens.
			const sig = `${title}::${src ?? ''}::${JSON.stringify(displayNames)}`;
			const sent = lastSent.get(g.id);
			if (sent && sent.sig === sig && Date.now() - sent.at < SENT_GROUP_META_TTL_MS) continue;
			let iconBytes: string | null = null;
			if (src) {
				iconBytes = iconBytesBySrc.get(src) ?? null;
				if (!iconBytesBySrc.has(src)) {
					iconBytes = await renderNotificationIconFromSrc(src);
					iconBytesBySrc.set(src, iconBytes);
				}
			}
			// Rasterizing the icon above can straddle an account switch: these labels and
			// title were resolved for [owner] and must never land on another account's row.
			if ((activePubkey ?? '') !== owner) return;
			pushes.push(
				syncGroupMeta(g.id, title, iconBytes, displayNames).then((ok) => {
					// Remember only a push the phone actually accepted, and only when the icon
					// rasterized: a failed send or icon would otherwise be skipped for the TTL.
					if (!ok || (src && !iconBytes)) return;
					// The await can straddle another account switch — never write into its map.
					if ((activePubkey ?? '') !== owner) return;
					lastSent.set(g.id, { sig, at: Date.now() });
					pushed = true;
				})
			);
		}
		await Promise.all(pushes);
		// Persist once per pass, pruned to the groups that still exist so the key stays small.
		// Re-check the owner: a switch during the pushes swapped [lastSent], and another
		// account's entries must never land under this account's key.
		if (pushed && (activePubkey ?? '') === owner) {
			const alive = new Set(groups.map((g) => g.id));
			for (const gid of [...lastSent.keys()]) if (!alive.has(gid)) lastSent.delete(gid);
			saveSentGroupMeta(owner, lastSent);
		}
	}
</script>
