package org.cordn.background

import android.content.Context
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import uniffi.contextvm_ffi.Client
import uniffi.contextvm_ffi.ClientConfig
import uniffi.contextvm_ffi.EncryptionMode
import uniffi.contextvm_ffi.GiftWrapMode
import uniffi.contextvm_ffi.Keys
import java.util.concurrent.atomic.AtomicInteger

/**
 * The shared background fetch (roadmap §5, §6, §7.2, §8). Used by BOTH the WorkManager
 * `MessageFetchWorker` and the `CordnNotificationService` foreground-service loop — one fetch
 * implementation, so dual-run is provably idempotent (shared `nativeCursor` MAX-clamp +
 * UNIQUE-constrained sidecar). Never decrypts, never holds user secrets.
 *
 * Per coordinator: throwaway `Keys.generate()` + stateless `Client` → one `tools/call`
 * `msg_fetch_many` with `after: nativeCursor` → parse `structuredContent.messages` → stage the
 * wire bytes verbatim into the sidecar → advance `nativeCursor` (advance-on-notify) → post a
 * count-only notification with the cached group icon + title, then let the preview renderer
 * upgrade it when decrypted text is available.
 */
internal object MessageFetcher {
    private val reqId = AtomicInteger(0)

    /** @return true if any new messages were staged+notified. */
    suspend fun run(context: Context): Boolean = withContext(Dispatchers.IO) { doFetch(context) }

    private suspend fun doFetch(context: Context): Boolean {
        val store = BackgroundStore.get(context)
        // Guard: if the user disabled delivery, neither path should notify.
        if (store.getDeliveryMode("fast") == "off") return false
        val accountPubkey = store.getCurrentAccount() ?: return false
        // Skip meta-only rows: upsertMeta can land (title/icon) before seed() fills routing.
        // An empty coordinator means the group isn't seeded yet — seed() completes it on the next
        // background/foreground transition.
        val groups = store.pollGroups().filter { it.coordinatorServerPubkey.isNotEmpty() }
        if (groups.isEmpty()) return false

        // Group by coordinator — each coordinator is its own ContextVM server (own pubkey/relays).
        val byCoordinator: Map<String, List<BackgroundStore.PollGroupRow>> =
            groups.groupBy { it.coordinatorServerPubkey }

        // Coordinators poll CONCURRENTLY: one dead coordinator's 30s recvTimeout
        // costs only its own lane — sequential polling delayed every healthy
        // coordinator's notifications by the dead one's timeout every round.
        val notifiedAny = coroutineScope {
            byCoordinator.map { (serverPubkey, coordGroups) ->
                async {
                    try {
                        pollCoordinator(context, store, accountPubkey, serverPubkey, coordGroups)
                    } catch (c: CancellationException) {
                        throw c // cooperative cancel (interval/mode change) — not a failure
                    } catch (t: Throwable) {
                        // One coordinator failing must not abort the rest or retry-storm WorkManager.
                        // ponytail: swallow + continue; a transient relay failure self-corrects next cycle.
                        android.util.Log.w("CordnBg", "poll failed for coordinator $serverPubkey", t)
                        false
                    }
                }
            }.awaitAll().any { it }
        }
        if (notifiedAny) {
            // Tell a foregrounded WebView to drain the sidecar now — closes the gap where a
            // stale/rebuilding live client missed the real-time delivery. The worker only stages
            // what the live path's nativeCursor lagged, so this never fires when the live path
            // already ingested the message (no redundant drain). Backgrounded → null/suspended;
            // the foreground-transition drain then covers recovery.
            CordnBackgroundPlugin.instance?.emitSidecarUpdated()
            // Count notifications are already posted; try to upgrade them to
            // decrypted text without delaying or endangering the notification
            // itself. Timeout/failure leaves the counts untouched.
            try {
                NotificationPreviewRenderer.render(context)
            } catch (c: CancellationException) {
                throw c
            } catch (t: Throwable) {
                android.util.Log.w("CordnBg", "preview pass failed", t)
            }
        }
        return notifiedAny
    }

    /** @return true if any new messages were staged+notified for this coordinator. */
    private fun pollCoordinator(
        context: Context,
        store: BackgroundStore,
        accountPubkey: String,
        serverPubkey: String,
        groups: List<BackgroundStore.PollGroupRow>
    ): Boolean {
        val relayUrls = groups.first().relayUrls
        val config = ClientConfig(
            relayUrls = relayUrls,
            serverPubkey = serverPubkey,
            encryptionMode = EncryptionMode.OPTIONAL,
            giftWrapMode = GiftWrapMode.EPHEMERAL,
            isStateless = true,
            timeoutSecs = 30uL,
            discoveryRelayUrls = emptyList(),
            fallbackOperationalRelayUrls = relayUrls
        )
        val keys = Keys.generate()
        val client = Client(keys, config)
        var stagedAny = false
        try {
            client.send(buildFetchRequest(groups))
            val resp = client.recvTimeout(30uL)
            android.util.Log.d(
                "CordnBg",
                "recv coordinator=$serverPubkey msgType=${resp.msgType} payloadLen=${resp.payloadJson.length}"
            )

            val result = JSONObject(resp.payloadJson).optJSONObject("result") ?: return false
            // msg_fetch_many returns data in structuredContent — content[] is empty by design.
            val structured = result.optJSONObject("structuredContent") ?: return false
            val messages = structured.optJSONArray("messages") ?: return false

            val toStage = ArrayList<BackgroundStore.StagedRow>(messages.length())
            val maxCursorByGid = HashMap<String, Long>()
            val countByGid = HashMap<String, Int>()
            val freshCursorByGid = HashMap<String, Long>()
            // Fresh reads at parse time: the request above can take 30s, long enough for
            // a mute/unmute to land. The seed's snapshot would notify against stale state.
            val mutedUntilByGid = HashMap<String, Long>()
            val groupByGid = groups.associateBy({ it.gid }, { it })
            val now = System.currentTimeMillis()

            for (i in 0 until messages.length()) {
                val m = messages.optJSONObject(i) ?: continue
                val gid = m.optString("gid")
                val cursor = m.optLong("cursor", -1L)
                val msg64 = m.optString("msg_64")
                if (gid.isEmpty() || cursor <= 0 || msg64.isEmpty()) continue
                // Live-path handoff check (fresh read per gid): the app advances nativeCursor on
                // every ingest, so rows can go stale while this fetch was in flight. Fetch is
                // at-least-once; notify must be at-most-once — drop rows the live path already
                // handled instead of re-notifying read messages as "new".
                // ponytail: one read per gid at parse time; a concurrent advance during parsing
                // is a ms-wide window, shrunk further by the foreground suppression.
                if (cursor <= freshCursorByGid.getOrPut(gid) { store.getNativeCursor(gid) }) continue
                val at = m.optLong("at", 0L)
                toStage += BackgroundStore.StagedRow(gid, cursor, msg64, at)
                maxCursorByGid.merge(gid, cursor) { a, b -> maxOf(a, b) }
                // Mute gates the notification only: staging and the watermark above are
                // unchanged, so the message still reaches the WebView as unread.
                val mutedUntil = mutedUntilByGid.getOrPut(gid) { store.getGroupMutedUntil(gid) }
                if (notificationsMuted(mutedUntil, now)) continue
                // A poll straddling expiry can include the muted backlog; only messages
                // sent after the cutoff are notification-worthy.
                if (mutedUntil > 0 && at < mutedUntil) continue
                countByGid.merge(gid, 1) { a, b -> a + b }
            }

            if (toStage.isNotEmpty()) {
                store.stageSidecar(accountPubkey, toStage)
                for ((gid, maxCursor) in maxCursorByGid) store.advanceNativeCursor(gid, maxCursor)
                android.util.Log.i(
                    "CordnBg",
                    "staged ${toStage.size} rows across ${countByGid.size} group(s); notifying"
                )
                val contentLevel = store.getNotificationContentLevel()
                for ((gid, count) in countByGid) {
                    val g = groupByGid[gid]
                    notifyGroup(context, gid, count, g?.title, g?.iconBytes, contentLevel)
                }
                stagedAny = true
            } else {
                android.util.Log.d("CordnBg", "no new messages for coordinator=$serverPubkey")
            }
        } finally {
            client.close()
        }
        return stagedAny
    }

    private fun buildFetchRequest(groups: List<BackgroundStore.PollGroupRow>): String {
        val args = JSONObject().apply {
            val arr = JSONArray()
            for (g in groups) {
                val o = JSONObject()
                o.put("gid", g.gid)
                // `after` must be a positive int (0 is rejected). Omit for a full fetch when
                // nativeCursor is 0 (brand-new group); otherwise fetch cursors > nativeCursor.
                if (g.nativeCursor >= 1) o.put("after", g.nativeCursor)
                arr.put(o)
            }
            put("groups", arr)
        }
        val params = JSONObject().apply {
            put("name", "msg_fetch_many")
            put("arguments", args)
        }
        return JSONObject().apply {
            put("jsonrpc", "2.0")
            put("id", "bg-${reqId.incrementAndGet()}")
            put("method", "tools/call")
            put("params", params)
        }.toString()
    }

    private fun notifyGroup(
        context: Context,
        gid: String,
        count: Int,
        title: String?,
        iconBytes: String?,
        contentLevel: String
    ) {
        // Foreground suppression — the missing half of the design's attention split: a
        // foregrounded app surfaces new messages in-app (unread dots, sidecar drain), so a
        // shade notification here is noise, and every nativeCursor-sync race would otherwise
        // become a visible notification for messages the user is already reading. The JS live
        // path gates the same way on its own appActive flag; this is the worker door's gate.
        // Staging + cursor advance + emitSidecarUpdated still run — only the notify is skipped.
        if (CordnBackgroundPlugin.appForegrounded) {
            android.util.Log.i("CordnBg", "notify suppressed (app foregrounded) gid=$gid count=$count")
            return
        }
        // "Nothing" hides even the chat name: app name + generic count only.
        val name = if (contentLevel == "none") "Cordn" else title?.takeIf { it.isNotBlank() } ?: "Cordn"
        val body = if (count == 1) "New message" else "$count new messages"
        // Shared renderer — identical icon/channel/format to the live foreground path.
        Notifications.postMessageNotification(
            ctx = context,
            gid = gid,
            title = name,
            body = body,
            iconBytes = iconBytes,
            publicBody = body,
            count = count
        )
        android.util.Log.i("CordnBg", "notified gid=$gid count=$count hasIcon=${iconBytes != null}")
    }
}
