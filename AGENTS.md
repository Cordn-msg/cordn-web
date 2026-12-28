# AGENTS.md

## Project overview

[`cordn-web`](package.json) is a SvelteKit frontend for Cordn. It currently contains a landing page plus a browser chat UI under [`src/routes/chat`](src/routes/chat). The stack is Svelte 5, TypeScript, Tailwind CSS 4, and shadcn-svelte-style UI components under [`src/lib/components/ui`](src/lib/components/ui).

## Setup and development commands

- Install dependencies: `pnpm install`
- Start dev server: `pnpm dev`
- Build production app: `pnpm build`
- Preview production build: `pnpm preview`
- Type and Svelte checks: `pnpm check`
- Lint: `pnpm lint`
- Auto-fix formatting/lint issues: `pnpm lint:fix`
- Run unit tests: `pnpm test`
- Build + sync + boot the `cordn` AVD emulator, install the debug APK and launch the app: `pnpm android`
- Build debug APK: `pnpm android:apk`
- Build release APK (keystore-signed): `pnpm android:release`
- Always use the `android*` scripts for APKs, never raw `cap`/`gradlew` commands — the scripts run `pnpm build` and `cap sync` first so the bundled assets aren't stale. `android:apk` is debug-signed (local install only); `android:release` is the keystore-signed distributable.

## Development workflow

- Use `pnpm` for all package management and scripts.
- Main app routes live in [`src/routes`](src/routes).
- Shared UI primitives live in [`src/lib/components/ui`](src/lib/components/ui).
- Chat-specific UI lives in [`src/lib/components/chat`](src/lib/components/chat).
- User profile pages live under [`src/routes/p`](src/routes/p) and should stay focused on profile presentation plus local shared-group discovery.
- Chat persistence is centralized behind [`getChatStorage()`](src/lib/storage/chatStorage.ts:530) with IndexedDB as the primary backend and local-storage/memory fallbacks.
- Group records persist MLS state bytes, message history, sync issues, and the [`joinEpoch`](src/lib/storage/chatStorage.ts:20) through [`src/lib/storage/chatStorage.ts`](src/lib/storage/chatStorage.ts) rather than direct localStorage blobs.
- Key package persistence is handled through the same storage layer, with binary package material converted at the service boundary in [`src/lib/services/chatKeyPackages.svelte.ts`](src/lib/services/chatKeyPackages.svelte.ts:1).
- A join request this account sent is a group card in its loading state, not a notification: the sent store in [`src/lib/services/chatJoinRequests.svelte.ts`](src/lib/services/chatJoinRequests.svelte.ts:1) feeds [`PendingJoinListItem.svelte`](src/lib/components/chat/PendingJoinListItem.svelte:1) in the sidebar and chat home, the request's own coordinator is polled while it waits, and the Welcome that answers it is accepted on arrival ([`autoAcceptJoinRequestWelcomesAction()`](src/lib/services/chatUiActions.svelte.ts:1)) because the request was already the consent. Match that Welcome by the preview's `gid` — never by key package: a last-resort package carries invitations to any group, so a kp_ref match would accept a group the reader never asked to join.
- The key package config route in [`src/routes/chat/config/key-packages/+page.svelte`](src/routes/chat/config/key-packages/+page.svelte) should stay forgiving of stale coordinator removals and prefer locally derived group-usage details on key package cards instead of extra remote reads.
- Reachability maintenance ([`maintainReachability()`](src/lib/services/chatKeyPackages.svelte.ts)) auto-publishes the account's last-resort key package to every known coordinator (opt-out: `cordn.autoPublishKeyPackages`, toggle on the key-packages config page) and writes the chat-home callout's `reachabilityStore` truth: only verified-uncovered coordinators trigger the callout (unreachable ones never do), a foreign last-resort is never taken over automatically, and the mint is single-flight (`getOrMintLastResort`) so parallel passes can never mint twice. When any coordinator serves a last-resort this device does not hold, the pass treats the identity as fleet-owned and mints nowhere — the migration banner's link/restore flow owns adoption.
- Prefer small, focused Svelte components and keep route files thin.
- Android hardware Back is hierarchy-driven, not history-driven: [`initBackButtonHandler()`](src/lib/services/nativeBridge.ts) hides the keyboard, closes the drawer/overlays, then goes up one level via [`chatUpHref()`](src/lib/utils/chatUpHref.ts) — the same map the in-app back arrow uses — and at `/chat` arms a double-Back hint before `minimizeApp()`. Never reintroduce `canGoBack`/`history.back()` for Back: history depth varies by entry point (tap, search, notification, deep link, share).
- Keep private-key UX minimal: when adjusting [`AccountLoginDialog.svelte`](src/lib/components/AccountLoginDialog.svelte), prefer simple local reveal/hide behavior over additional backup flows.
- Group message ingestion is centralized in [`applyIncomingChatGroupMessages()`](src/lib/services/chatGroups.svelte.ts:1294) so watch-driver backlog fetches and live subscriptions via [`ingestIncomingChatGroupMessages()`](src/lib/services/chatGroups.svelte.ts:1392) stay consistent.
- Active group watching is owned by [`startWatchingAllGroups()`](src/lib/services/chatGroupWatch.svelte.ts:900), the single re-entrancy-safe entry point used by both the account-change handler and the chat-layout `$effect`. It must remain the default path for keeping groups current instead of adding parallel fetch-heavy flows or a second competing watch driver.
- Offline outbox draining ([`chatOutboxQueue.ts`](src/lib/services/chatOutboxQueue.ts)) runs one detached lane per group (MLS FIFO within the group, cross-tab locked per group); ambiguous entries are confirm-fetched through their own coordinator only when a re-post is due. Keep lanes scheduler-independent — the dispatch pass must never await lane completion — so one dead coordinator never delays another group's sends.
- Message histories are windowed in the reactive store while storage keeps everything
  ([`docs/long-history.md`](docs/long-history.md)): history only enters a window through
  [`loadOlderChatGroupMessages()`](src/lib/services/chatGroups.svelte.ts) /
  [`loadChatGroupMessagesAround()`](src/lib/services/chatGroups.svelte.ts), and unread or
  mention counts come from the [`chatUnreadLedger`](src/lib/services/chatUnreadLedger.svelte.ts)
  rows — never from scanning `group.messages`, which may hold holes after a jump.
- **Chat read paths are traceable**: set `localStorage.cordn.traceChat = '1'` and reload to log every group-page read, window update and window-grow pass ([`chatTrace.ts`](src/lib/services/chatTrace.ts)), plus startup cost split between group hydration, watch ticks and backlog fetch vs ingest. Free when off. Use it before profiling an "open chat is slow" report — an open group once re-read its own history continuously while every main-thread metric (long tasks, Long Animation Frames, timers) showed nothing.
- Long group histories are virtualized with [`@tanstack/svelte-virtual`](package.json:65) in [`ChatMessageList.svelte`](src/lib/components/chat/ChatMessageList.svelte:55). Preserve [`scrollToMessage()`](src/lib/components/chat/ChatMessageList.svelte:75), stable message keys, and [`data-message-id`](src/lib/components/chat/ChatMessageList.svelte:212) anchors when changing reference, mention, or unread navigation behavior.
- Chat message render optimizations live in [`chatMessageRenderCache.ts`](src/lib/components/chat/chatMessageRenderCache.ts:1) and [`ChatMessageItem.svelte`](src/lib/components/chat/ChatMessageItem.svelte:1). Keep expensive derived text parsing cached, avoid per-row localStorage effects, and lazily mount menu/tooltip-heavy controls when extending message actions.
- Browser unread/title/notification behavior is centralized in [`src/lib/services/chatAttention.svelte.ts`](src/lib/services/chatAttention.svelte.ts). Keep tab-title counts, browser notification dispatch, and mobile sidebar attention indicators derived from the same unread sources instead of duplicating route-local logic.
- Join-request and welcome polling is owned by [`startNotificationPolling()`](src/lib/services/chatNotificationPoll.svelte.ts) in the chat layout, not by the notifications dialog — it must keep running on routes without the tab bar (conversations) and raise system notifications while the app is unattended. The pass runs one lane per coordinator, single-flighted per coordinator (so a stuck lane never blocks a newly added or newly reachable one): each lane's join-request and welcome legs are independent — the signer-free join leg fetches, runs its auto-approve pass and notifies, without waiting on the signer-bound welcome leg — so a slow or offline coordinator never delays another's approval or notification; within a lane the approval runs before the announcement, so an approval never gets announced as a pending request. A hidden tab polls on web; on Android only `fast` delivery mode does, since `off`/`standard` can freeze the WebView mid-request and arm the coordinator read backoff. Notified request/welcome ids persist per account (`cordn-notified-attention:*`) so a reload doesn't re-announce them.
- Auto-approving join requests is a per-group, device-local, admin-only switch ([`chatAutoApprove.svelte.ts`](src/lib/services/chatAutoApprove.svelte.ts), rules in [`chatAutoApprovePolicy.ts`](src/lib/services/chatAutoApprovePolicy.ts)): it is a plain on/off, so turning it on approves whatever is already waiting as well as what arrives later — there is no request-timestamp comparison (the request's `at` is coordinator-assigned, the switch's is device-assigned, so comparing them would be a clock-skew bug). Requesters an admin removed (turned away) are never auto-approved — removals are read from durable storage (`getGroupMessagesByKinds`), not the live window, and a group whose history cannot be read is left for a human. Newcomers drain in serial batches of up to 15 under the per-group hourly cap, and requests from existing members are repairs: they are replaced in ONE Remove+Add commit (`replaceMembersInGroup`, never a two-commit remove-then-re-add), at most once per person per 24 h per device, and both newcomers and repairs consume the request's `kp_ref` (the shared last-resort key on repair requests) with identity fallback so repairs' linked devices can open the Welcome. Both auto-approve and manual `acceptJoinRequest` pass `stillWanted` into `inviteChatGroupMembers` — Staircase's `!letInSince(j) && !(!repair && memberNow(j))`, where `letInSince` is `hasJoinRequestBeenAnsweredSince` (read from `member-added`/`member-readded` timeline rows at/after `request.at`) — re-checked after pre-commit catch-up under the group lock before consuming any key package; skipped targets are retired with zero commits and no duplicate approval notice. Coordinator join-request fetches also run Staircase's `resolveLetIn` first (retiring `letInSince`-answered pending rows with `status: 'accepted'` and sending their `consumed` acks on that same read, even when auto-approve is off on this device). Auto-approve pauses 2–10 s before each batch on multi-device accounts (`collisionWait`) and refreshes coordinator join requests before committing. Key-package consumption inside a batch is paced 8 at a time. One-commit replaces synthesize one `member-readded` system row (ID `system:<cursor>:member-readded:<target>`, Staircase-compatible) across committer, bystander and sibling-skip paths; `letInSince` and turned-away bookkeeping depend on that row. Failed requests are attempted only once per drain and stay pending for a later pass. Selected requests are marked submitting so a manual accept cannot race the batch, and every request whose requester is a member after the batch is closed (so a duplicate request is never announced as still pending). A pass takes one coordinator key and is single-flighted per coordinator (a group lives on exactly one coordinator), so one faulty coordinator cannot hold up another's approval. Backgrounded Commits are skipped while multi-device sync is on (the re-publish needs a UI-bound signer).
- Profiles are cached across sessions by [`profileCache.ts`](src/lib/services/profileCache.ts): raw kind-0 events restored into `eventStore` (signature-checked on restore, 12 h freshness, bounded set, cleared by "log out and clean data"). The cache only feeds the existing store — never add a second name source, and never bypass the freshness gate when calling `ensureProfileLoaded`.
- Names for people resolve through one chain — local petname → profile `name`/`display_name`/`nip05` → short npub — defined once in [`profileDisplayName()`](src/lib/utils/profileName.ts). Petnames ([`chatPetnames.svelte.ts`](src/lib/services/chatPetnames.svelte.ts)) are per-account localStorage, never published, and deliberately outrank the self-declared name; notification authorship uses the label-only variant (`profileDisplayLabel`) so an unknown sender is never announced as a raw npub. Set them from the profile page ([`PetnameEditor.svelte`](src/lib/components/PetnameEditor.svelte)) — an “Add petname”/“Edit petname” button that opens the same transient form as the profile editor, offered only for other accounts — and mark every petnamed name with [`PetnameMark.svelte`](src/lib/components/PetnameMark.svelte) (paw icon) so a local label is never mistaken for the person's own name.
- Android notifications take names from the native meta cache, never from the event store: [`NativeGroupMetaSync.svelte`](src/lib/components/chat/NativeGroupMetaSync.svelte) pushes each group's resolved member labels through [`syncGroupMeta()`](src/lib/services/nativeBridge.ts) into the `groups.display_names` column, and the hidden preview receives them per group in its request ([`NotificationPreviewRenderer.kt`](packages/cordn-background/android/src/main/java/org/cordn/background/NotificationPreviewRenderer.kt)). Keep that cache the single name source for the background preview (no network, no profile store in that WebView), and keep the `{account, gid}` lifecycle honest: a seed for a different account clears cached names, and "log out and clean data" wipes the native group cache.
- The news feed ([`src/routes/chat/news`](src/routes/chat/news/+page.svelte)) is global, build-time, read-only content authored in [`newsReleases`](src/lib/news/feedItems.ts:83). Unread state is a per-release version map, not a global timestamp: each [`NewsRelease`](src/lib/news/feedItems.ts:17) carries a `version` (default 1), and a release is unread when its version is higher than what the reader's `cordn.newsReadVersions` localStorage map has seen. To re-notify readers of an already-published release (including multiple same-day edits), bump only its `version` and leave `createdAt` untouched — `createdAt` is the day label, `version` is the "this changed" signal. The feed sorts ascending by `createdAt` (oldest at top, newest at the bottom, like chat messages), so authors can append in any order; within a day, array order is preserved. Use a Markdown bullet list (`- `) to accumulate multiple same-day changes as dots in one card. Each bullet starts with one of three emojis to signal intent: ✨ for new features, 🐛 for fixes, 🔄 for changes and improvements. Donation items never count toward the badge.

## Versioning

- The single source of truth for the product version is [`package.json`](package.json) `version` (semver). Cut releases with `pnpm version` (e.g. `pnpm version prerelease --preid=next`); never hand-edit the version field. The full lifecycle is in [`docs/versioning.md`](docs/versioning.md).
- `pnpm version` runs the `version` lifecycle hook → [`scripts/changelog.mjs`](scripts/changelog.mjs) regenerates [`CHANGELOG.md`](CHANGELOG.md) from Conventional Commits since the previous tag and stages it into the release commit. **Write Conventional Commit messages** (`feat:`, `fix:`, `docs:`, `chore:`, optional `(scope)`) — non-conventional messages won't appear in the changelog. Don't hand-edit `CHANGELOG.md`.
- Two distinct version tokens coexist on purpose — do not collapse them (details in [`docs/versioning.md`](docs/versioning.md)):
  - `__APP_VERSION__` (git SHA) is the **per-build deploy-change token** driving the web update banner in [`appUpdate.svelte.ts`](src/lib/services/appUpdate.svelte.ts). It must change on every build; semver is too coarse (a hotfix rebuild keeps the same semver). Never replace it with semver.
  - `__APP_SEMVER__` (package.json version) is for **user-facing display** (toast, banner). Both are written to [`static/version.json`](static/version.json) by [`scripts/write-version.mjs`](scripts/write-version.mjs) and stamped by [`vite.config.ts`](vite.config.ts).
- Android versioning derives from the same source in [`android/app/build.gradle`](android/app/build.gradle): `versionName` ← package.json `version`, `versionCode` ← `git rev-list --count HEAD` (monotonic across prereleases). Don't hardcode either.
- Native and web update through different mechanisms and must not be coupled: **web** updates on every deploy (SHA banner → reload); **native** updates only via a new APK build + redistribute (assets are bundled in the APK, the service worker is dormant, no OTA path by design). Don't introduce live-update plugins or `server.url` remote loading.
- Changesets was evaluated and rejected: stable `@changesets/cli` bundles `@manypkg/get-packages`, which can't see the workspace root. `pnpm version` is the native fit for this single-app repo (see [`docs/versioning.md`](docs/versioning.md)).

## Fetching and caching strategy

- The project uses `@tanstack/svelte-query` as a **remote coordinator cache and async orchestration layer**, not as a replacement for local durable chat state.
- All query configuration lives in [`src/lib/query-client.ts`](src/lib/query-client.ts). The root layout wraps the app in [`QueryClientProvider`](src/routes/+layout.svelte:16).
- Query keys are centralized in [`src/lib/queries/chatQueryKeys.ts`](src/lib/queries/chatQueryKeys.ts) and must be used for every Svelte Query read or invalidation. Query keys include the active stable pubkey to prevent cross-account cache leakage.
- The query key structure supports `undefined` coordinator keys via a dedicated `'all-coordinators'` segment so the same key tree can represent both per-coordinator and cross-coordinator lookups.
- Remote reads currently managed through Svelte Query:
  - **Available key packages** — fetched via [`fetchCoordinatorAvailableKeyPackages()`](src/lib/queries/chatKeyPackageQueries.ts) and observed per coordinator by the Start-chat directory, create-group, the key-packages config page, ChatTabBar share hints, and `/p/<pubkey>`. The directory and create-group read one bounded page; reconciliation and refresh use self-scoped `search` reads.
  - **People search** — explicit **Search network** only: Brainstorm NIP-50 resolves names, then each coordinator's exact-pubkey `search` proves reachability. Cached per account and query for 60s via [`chatQueryKeys.peopleSearch`](src/lib/queries/chatQueryKeys.ts); failures are removed immediately, and key material is never sent.
  - **Welcome notifications** — fetched via [`welcomeNotificationsQueryOptions()`](src/lib/queries/chatWelcomeQueries.ts:51) with `refetchInterval`-based polling. The coordinator now uses TTL-based non-destructive welcome storage, so accepted and dismissed welcomes are retained locally to prevent reappearance across fetches.
- Svelte Query owns **remote read caching, deduplication, and in-flight request sharing**. The existing stores and IndexedDB layer continue to own durable local state.
- For profile pages, prefer deriving shared-group membership from existing local group state before introducing new Svelte Query reads.
- These coordinator operations are **not** moved into Svelte Query because they are mutations, streaming state, or durable local writes:
  - [`PublishKeyPackage`](src/lib/services/coordinatorClient.ts:197), [`RemoveKeyPackages`](src/lib/services/coordinatorClient.ts:220), [`ConsumeKeyPackage`](src/lib/services/coordinatorClient.ts:211), [`PostGroupMessage`](src/lib/services/coordinatorClient.ts:278), [`StoreWelcome`](src/lib/services/coordinatorClient.ts:264), [`FetchGroupMessages`](src/lib/services/coordinatorClient.ts:293), and [`SubscribeGroupMessages`](src/lib/services/coordinatorClient.ts:302).
- All fetch/subscribe call sites pass [`after`](src/lib/contracts/index.ts:81) — derived from [`joinEpoch`](src/lib/services/chatGroups.svelte.ts:112) via [`toWatchableGroup`](src/lib/services/chatGroupWatch.svelte.ts:315) — so the coordinator filters out pre-join messages that are undecryptable. The group creator defaults to `0n` (no filter). When touching fetch/subscribe logic in [`chatGroupWatch.svelte.ts`](src/lib/services/chatGroupWatch.svelte.ts), preserve the `after` filter in every request path.
- Invalidation rules:
  - After publishing, removing, or consuming a key package, invalidate the matching `available-key-packages` query key.
  - After account change, remove all queries scoped to the previous account via [`queryClient.removeQueries()`](src/lib/services/chatGroupWatch.svelte.ts:119).
- When adding new remote-read queries, follow the same pattern: centralize keys in [`chatQueryKeys`](src/lib/queries/chatQueryKeys.ts), add fetch helpers in `src/lib/queries/`, and wire invalidation in the service layer that performs the mutation.

## Code style

- Follow Svelte 5 patterns and runes where appropriate.
- Use TypeScript in Svelte and helper modules.
- Keep styling in Tailwind utility classes; reuse existing UI components before adding raw HTML controls.
- Before finishing changes, run [`pnpm lint`](package.json:15) and [`pnpm check`](package.json:11).
- Avoid running `pnpm lint:fix` or Prettier auto-formatting unless explicitly requested. Formatting is done manually, at the end of the session.

## Testing and validation

- Unit tests use Vitest via [`pnpm test`](package.json:20).
- For UI and type safety changes, always run [`pnpm check`](package.json:11).
- For formatting and ESLint validation, run [`pnpm lint`](package.json:15).

## PR and change guidance

- Keep changes minimal and consistent with the existing structure.
- Avoid broad refactors unless required for the task.
- When touching chat flows, preserve route-based group behavior under [`src/routes/chat/[id]`](src/routes/chat/[id]).

## Nostr git mirror (ngit) PRs

PRs arrive as NIP-34 proposal events on the nostr git mirror, not as GitHub PRs — GitHub shows nothing for them.

- The `nostr` remote (`nostr://npub1c0rdnwec…/relay.ngit.dev/cordn-web`) is already configured; `origin`'s pushurl points there too. The `ngit` CLI and `git-remote-nostr` are installed, so plain git commands work with the remote.
- A `gitworkshop.dev/.../prs/nevent1...` URL encodes the PR's nostr event id — match it as a prefix against `ngit pr list` output. No browser needed.

Workflow for incoming PRs:

1. `git fetch nostr` — syncs mirror branches and proposal events (the summary line `nostr updates: N proposals` counts open PRs).
2. `ngit pr list` — open PRs with event ids, statuses, and titles.
3. `ngit pr view <id>` — description, author, and `Target:`, which reveals stack order for stacked PRs (`--comments` for discussion).
4. `ngit pr checkout <id>` — fetches the PR commits from relay.ngit.dev and creates/checks out a local branch `pr/<name>(<8-hex>)` tracking nostr. For stacks, check out base → tip.
5. Inspect with normal git: `git log master..<branch>`, and diff each stacked branch against its parent PR branch (not master) — every stacked branch contains its ancestors' commits.
6. Merge with `ngit pr merge <id>` (local no-ff merge commit), then push via the normal flow.
7. Stacked-PR gotcha: after the stack base is merged, its `pr/` target ref is deleted, and `ngit pr merge` of the next PR fails (`--force` does not bypass the stale-tip guard, and ngit may create then reset the merge). Publish a fresh proposal with `ngit send --base <parent-sha> --force-pr`, close the old PR with a link, point the new local PR branch at your tip (`git branch -f ...`), and merge with plain `git merge --no-ff` — that is all `ngit pr merge` does.
