package org.cordn.background

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings
import androidx.core.content.ContextCompat
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONArray

/**
 * The only TS↔Kotlin boundary for background polling (roadmap §4.2, §8, §11.2). Exposes the seam
 * methods consumed by `nativeBridge.ts` (guarded there by `isNativePlatform()`):
 *  - `configureDelivery` → set mode + interval, then apply (start/stop service + reschedule WM),
 *  - `seed`              → push the group set + watermark + per-coordinator routing,
 *  - `upsertGroupMeta`   → refresh one group's cached title, icon bytes and member labels,
 *  - `getGroupMetaState` → read back each row's metadata-sync signature/icon state for reconcile,
 *  - `drain`             → pull+clear the sidecar for the foreground catch-up,
 *  - `isBatteryExempted` / `requestBatteryExemption` → Doze-exemption UX.
 */
@CapacitorPlugin(name = "CordnBackground")
class CordnBackgroundPlugin : Plugin() {

    // Group id captured from a notification-tap launch (deep-link target). Filled from the launch
    // intent (cold start) or handleOnNewIntent (warm start); drained by the WebView via
    // consumeLaunchGid so a tap opens the right conversation instead of the default /chat.
    @Volatile private var pendingLaunchGid: String? = null

    @PluginMethod
    fun configureDelivery(call: PluginCall) {
        val mode = call.getString("mode", "fast") ?: "fast"
        val interval = call.getData().optLong("intervalMinutes", 5L)
        val store = BackgroundStore.get(getContext())
        store.setDeliveryMode(mode)
        store.setDeliveryIntervalMinutes(interval)
        PollScheduler.applyDeliveryMode(getContext())
        call.resolve()
    }

    @PluginMethod
    fun setNotificationPreviews(call: PluginCall) {
        val level = call.getString("level")
            ?: if (call.getBoolean("enabled") == false) "none" else "full"
        BackgroundStore.get(getContext()).setNotificationContentLevel(level)
        call.resolve()
    }

    @PluginMethod
    fun seed(call: PluginCall) {
        val accountPubkey = call.getString("accountPubkey")
        if (accountPubkey.isNullOrEmpty()) {
            call.reject("accountPubkey is required")
            return
        }
        val groupsArr = call.getArray("groups", JSArray()) ?: JSArray()
        val seeds = ArrayList<BackgroundStore.GroupSeed>(groupsArr.length())
        for (i in 0 until groupsArr.length()) {
            val g = groupsArr.optJSONObject(i) ?: continue
            seeds += BackgroundStore.GroupSeed(
                gid = g.getString("gid"),
                coordinatorServerPubkey = g.getString("coordinatorServerPubkey"),
                relayUrls = g.optJSONArray("relayUrls")?.toStringList() ?: emptyList(),
                title = g.optStringOrNull("title"),
                fetchCursor = g.getLong("fetchCursor"),
                mutedUntil = g.optLong("mutedUntil", 0L)
            )
        }
        BackgroundStore.get(getContext()).seedGroups(accountPubkey, seeds)
        // A poll right after seeding (background/foreground) — KEEP'd so only one is outstanding.
        // De-risks the first FFI round-trip in seconds (not the 15-min floor) + instant catch-up.
        if (seeds.isNotEmpty()) PollScheduler.scheduleOneShot(getContext())
        call.resolve()
    }

    @PluginMethod
    fun setGroupMuted(call: PluginCall) {
        val gid = call.getString("gid")
        if (gid.isNullOrEmpty()) {
            call.reject("gid is required")
            return
        }
        BackgroundStore.get(getContext())
            .setGroupMuted(gid, call.getData().optLong("mutedUntil", 0L))
        call.resolve()
    }

    @PluginMethod
    fun upsertGroupMeta(call: PluginCall) {
        val gid = call.getString("gid")
        if (gid.isNullOrEmpty()) {
            call.reject("gid is required")
            return
        }
        val title = call.getString("title") // nullable when absent
        val iconBytes = call.getString("iconBytes") // nullable
        // Member display labels as a JSON object string. Absent = leave the cache alone;
        // an explicit `{}` clears it (every label was removed).
        val displayNames = call.getObject("displayNames")?.toString()
        val metaSig = call.getString("metaSig")
        val metaSyncedAt = call.getData().optLong("metaSyncedAt", 0L)
        BackgroundStore.get(getContext())
            .upsertMeta(gid, title, iconBytes, displayNames, metaSig, metaSyncedAt)
        call.resolve()
    }

    @PluginMethod
    fun getGroupMetaState(call: PluginCall) {
        val store = BackgroundStore.get(getContext())
        val groups = JSArray()
        for (row in store.getGroupMetaState()) {
            val obj = JSObject()
            obj.put("gid", row.gid)
            row.metaSig?.let { obj.put("metaSig", it) }
            obj.put("metaSyncedAt", row.metaSyncedAt)
            obj.put("hasIcon", row.hasIcon)
            groups.put(obj)
        }
        val result = JSObject()
        store.getCurrentAccount()?.let { result.put("account", it) }
        result.put("groups", groups)
        call.resolve(result)
    }

    @PluginMethod
    fun postMessageNotification(call: PluginCall) {
        val gid = call.getString("gid")
        if (gid.isNullOrEmpty()) {
            call.reject("gid is required")
            return
        }
        // Icon + title fallback come from the native cache (kept fresh by NativeGroupMetaSync),
        // so the live TS path doesn't need to ship bytes across the bridge.
        val (cachedTitle, iconBytes) = BackgroundStore.get(getContext()).getGroupMeta(gid)
        val title = call.getString("title")?.takeIf { it.isNotBlank() } ?: cachedTitle ?: "Cordn"
        val body = call.getString("body", "New message") ?: "New message"
        val count = (call.getInt("count") ?: 1).coerceAtLeast(1)
        val messages = call.getArray("messages", JSArray()) ?: JSArray()
        Notifications.postMessageNotification(
            getContext(),
            gid,
            title,
            body,
            iconBytes,
            publicBody = if (count == 1) "New message" else "$count new messages",
            count = count,
            messages = messages.takeIf { it.length() > 0 }
        )
        call.resolve()
    }

    @PluginMethod
    fun clearMessageNotifications(call: PluginCall) {
        // Per-group clear (the group was read): cancel exactly those gids. The recorded
        // notified set keeps its entries — a later full clear re-cancels them as no-ops.
        val requested = call.getArray("gids", JSArray()) ?: JSArray()
        if (requested.length() > 0) {
            val requestedGids = (0 until requested.length()).map { requested.getString(it) }
            Notifications.clearMessageNotifications(getContext(), requestedGids)
            call.resolve()
            return
        }
        // Cancel by seeded ∪ notified gid — never cancelAll (would kill the ongoing sync-service
        // notification), and the notified set covers groups unseeded since their last post.
        val store = BackgroundStore.get(getContext())
        val gids = (store.pollGroups().map { it.gid } + store.notifiedGids()).distinct()
        Notifications.clearMessageNotifications(getContext(), gids)
        store.clearNotifiedGids()
        call.resolve()
    }

    // ── Calls: keep the WebView's mic/camera alive while Android backgrounds it ──

    /** Put Android into call audio mode and route to the best headset/speaker before the
     *  microphone opens. Best-effort: a failure must not block the call. */
    @PluginMethod
    fun prepareCallAudio(call: PluginCall) {
        CallAudio.start(getContext(), getActivity())
        call.resolve()
    }

    @PluginMethod
    fun startCall(call: PluginCall) {
        val audioToken = CallAudio.start(getContext(), getActivity())
        val intent = Intent(getContext(), CallForegroundService::class.java)
            .putExtra(CallForegroundService.EXTRA_TITLE, call.getString("title") ?: "Group call")
            .putExtra(CallForegroundService.EXTRA_MICROPHONE, call.getBoolean("microphone") ?: false)
            .putExtra(CallForegroundService.EXTRA_CAMERA, call.getBoolean("camera") ?: false)
            .putExtra(CallForegroundService.EXTRA_AUDIO_TOKEN, audioToken)
        try {
            // Idempotent: while the service runs, this re-declares the types from the
            // new mic/camera state (service types cannot be changed in place).
            ContextCompat.startForegroundService(getContext(), intent)
            call.resolve()
        } catch (t: Exception) {
            // No RECORD_AUDIO/CAMERA yet, or the app is no longer visible: the call keeps
            // running, only the background keep-alive is missing.
            call.reject(t.message ?: "Could not start the call service", t)
        }
    }

    @PluginMethod
    fun stopCall(call: PluginCall) {
        CallAudio.stop(getContext())
        getContext().stopService(Intent(getContext(), CallForegroundService::class.java))
        call.resolve()
    }

    @PluginMethod
    fun advanceNativeCursor(call: PluginCall) {
        val gid = call.getString("gid")
        if (gid.isNullOrEmpty()) {
            call.reject("gid is required")
            return
        }
        val cursor = call.getData().optLong("cursor", 0L)
        // MAX-clamp — only ever moves forward, so a live-path advance never rewinds the worker.
        BackgroundStore.get(getContext()).advanceNativeCursor(gid, cursor)
        call.resolve()
    }

    private fun stagedRowsResult(rows: List<BackgroundStore.StagedRow>, account: String?): JSObject {
        val messages = JSArray()
        for (r in rows) {
            val o = JSObject()
            o.put("gid", r.gid)
            o.put("cursor", r.cursor)
            o.put("msg64", r.msg64)
            o.put("at", r.at)
            messages.put(o)
        }
        return JSObject().put("accountPubkey", account).put("messages", messages)
    }

    @PluginMethod
    fun drain(call: PluginCall) {
        val store = BackgroundStore.get(getContext())
        val account = store.getCurrentAccount()
        val rows = if (account != null) store.drainSidecar(account) else emptyList()
        call.resolve(stagedRowsResult(rows, account))
    }

    @PluginMethod
    fun isBatteryExempted(call: PluginCall) {
        val pm = getContext().getSystemService(Context.POWER_SERVICE) as PowerManager
        val exempted = pm.isIgnoringBatteryOptimizations(getContext().packageName)
        call.resolve(JSObject().put("exempted", exempted))
    }

    @PluginMethod
    fun requestBatteryExemption(call: PluginCall) {
        val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
        intent.data = Uri.parse("package:${getContext().packageName}")
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        getContext().startActivity(intent)
        // Resolve after launching the dialog (not after the user answers) — the caller's await
        // must settle or it hangs forever and any post-request bookkeeping never runs.
        call.resolve()
    }

    /**
     * Drain the group id captured from a notification-tap launch (if any). Returns null when the
     * app wasn't opened from a notification. Consumed once — a later cold start without a tap
     * returns null (the launch intent extra is cleared; the warm-start cache is reset).
     */
    @PluginMethod
    fun consumeLaunchGid(call: PluginCall) {
        var gid = pendingLaunchGid
        pendingLaunchGid = null
        if (gid == null) {
            val launchIntent = (getContext() as? android.app.Activity)?.intent
            gid = launchIntent?.getStringExtra(EXTRA_GID)
            if (gid != null) launchIntent?.removeExtra(EXTRA_GID)
        }
        call.resolve(JSObject().put("gid", gid))
    }

    // Warm start: a tap while the app is backgrounded delivers the PendingIntent to the existing
    // activity via onNewIntent. Capture the gid so the WebView can route on the next resume.
    override fun handleOnNewIntent(intent: Intent) {
        val gid = intent.getStringExtra(EXTRA_GID)
        if (gid != null) pendingLaunchGid = gid
    }

    // App-visibility signal for the background poller (MessageFetcher). The bridge fires these
    // from the activity lifecycle; the flag lives on the companion so the worker/service reach
    // it without a plugin instance. Default false — a WorkManager cold-start with no bridge is
    // backgrounded and MUST notify.
    override fun handleOnResume() {
        super.handleOnResume()
        appForegrounded = true
    }

    override fun handleOnPause() {
        super.handleOnPause()
        appForegrounded = false
    }

    /**
     * Signal the foregrounded WebView that the background worker staged sidecar bytes, so the live
     * TS layer drains immediately — closes the foregrounded live-path gap (a stale/rebuilding client
     * missed the real-time delivery). Public so the shared [MessageFetcher] can reach it via
     * [instance] (`Plugin.notifyListeners` is protected, hence this wrapper). No-op when no JS
     * listener is attached (WebView suspended/backgrounded): the foreground-transition drain in
     * nativeBridge.ts then covers recovery.
     */
    fun emitSidecarUpdated() {
        notifyListeners(EVENT_SIDECAR_UPDATED, JSObject())
    }

    /** "Hang up" tapped on the ongoing call notification. */
    fun emitCallHangUp() {
        notifyListeners(EVENT_CALL_HANG_UP, JSObject())
    }

    // Bridge handle for the background fetcher (runs from the foreground service / WorkManager,
    // same app process). Set in load() (bridge alive), cleared in handleOnDestroy(). Null when the
    // app is cold-started by the background worker before the user opens it — then the
    // foreground-transition drain covers recovery.
    override fun load() {
        super.load()
        instance = this
    }

    override fun handleOnDestroy() {
        if (instance === this) instance = null
        super.handleOnDestroy()
    }

    companion object {
        const val EXTRA_GID = "cordn_gid"
        const val EVENT_SIDECAR_UPDATED = "sidecarUpdated"
        const val EVENT_CALL_HANG_UP = "callHangUp"

        /** True while the app UI is foregrounded; see [handleOnResume]. */
        @Volatile
        var appForegrounded = false

        @Volatile
        var instance: CordnBackgroundPlugin? = null
    }
}

private fun JSONArray.toStringList(): List<String> =
    ArrayList<String>(length()).apply {
        for (i in 0 until length()) add(getString(i))
    }

private fun org.json.JSONObject.optStringOrNull(key: String): String? =
    if (has(key) && !isNull(key)) optString(key) else null
