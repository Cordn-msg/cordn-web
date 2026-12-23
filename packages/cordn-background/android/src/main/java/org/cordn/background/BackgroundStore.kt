package org.cordn.background

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONArray

/**
 * Native durable store for the background poller. Owns four concerns (roadmap §4.2, §5, §8):
 *  - kv config (poll interval, active account, delivery mode + interval),
 *  - per-group routing + the `nativeCursor` watermark + cached display title, icon bytes and
 *    resolved member display labels (the key-less preview's only name source),
 *  - the sidecar (staged coordinator wire-format rows awaiting foreground drain).
 *
 * The sidecar is a replay buffer of the wire format — nothing here is decrypted, nothing
 * duplicates the WebView's data model. Namespaced per account (cross-account isolation).
 */
internal class BackgroundStore private constructor(context: Context) : SQLiteOpenHelper(
    context.applicationContext,
    DB_NAME,
    null,
    DB_VERSION
) {
    companion object {
        private const val DB_NAME = "cordn-background.db"
        private const val DB_VERSION = 6 // v6: native-owned group metadata sync signature

        private const val T_CONFIG = "config" // key/value
        private const val T_GROUPS = "groups"
        private const val T_SIDECAR = "sidecar"

        @Volatile
        private var instance: BackgroundStore? = null

        /**
         * Process-wide singleton. The background layer opens the store from several components
         * (plugin, worker, service, scheduler); a single shared SQLiteOpenHelper reuses one
         * connection pool instead of leaking a connection per open — the old direct constructor
         * leaked on every call ("SQLiteConnection object for database … was leaked").
         * SQLiteOpenHelper is thread-safe; the connection is held for the process lifetime.
         */
        fun get(context: Context): BackgroundStore =
            instance ?: synchronized(this) {
                instance ?: BackgroundStore(context.applicationContext).also { instance = it }
            }
    }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS $T_CONFIG (
                key   TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS $T_GROUPS (
                gid                       TEXT PRIMARY KEY,
                coordinator_server_pubkey TEXT NOT NULL,
                relay_urls                TEXT NOT NULL,
                title                     TEXT,
                icon_bytes                TEXT,
                display_names             TEXT NOT NULL DEFAULT '{}',
                meta_sig                  TEXT,
                meta_synced_at            INTEGER NOT NULL DEFAULT 0,
                muted_until               INTEGER NOT NULL DEFAULT 0,
                native_cursor             INTEGER NOT NULL
            )
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS $T_SIDECAR (
                id             INTEGER PRIMARY KEY AUTOINCREMENT,
                account_pubkey TEXT NOT NULL,
                gid            TEXT NOT NULL,
                cursor         INTEGER NOT NULL,
                msg64          TEXT NOT NULL,
                at             INTEGER NOT NULL,
                UNIQUE(account_pubkey, gid, cursor)
            )
            """.trimIndent()
        )
        db.execSQL(
            "CREATE INDEX IF NOT EXISTS idx_sidecar_account ON $T_SIDECAR(account_pubkey, gid, cursor)"
        )
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        // Pre-release: the schema is still in flux, so on a version bump just rebuild from scratch
        // (the app re-seeds groups + nativeCursor from the WebView state on next launch; the sidecar
        // is a replay buffer). Avoids per-column ALTER ceremony (SQLite < 3.35 can't DROP COLUMN).
        db.execSQL("DROP TABLE IF EXISTS $T_GROUPS")
        db.execSQL("DROP TABLE IF EXISTS $T_SIDECAR")
        onCreate(db)
    }

    // ---- kv config ----

    fun setCurrentAccount(pubkey: String) = put(KV_ACCOUNT, pubkey)

    fun getCurrentAccount(): String? = get(KV_ACCOUNT)

    fun setDeliveryMode(mode: String) = put(KV_DELIVERY_MODE, mode)

    fun getDeliveryMode(default: String): String = get(KV_DELIVERY_MODE) ?: default

    fun setDeliveryIntervalMinutes(minutes: Long) = put(KV_DELIVERY_INTERVAL, minutes.toString())

    fun getDeliveryIntervalMinutes(default: Long): Long =
        get(KV_DELIVERY_INTERVAL)?.toLongOrNull() ?: default

    /**
     * How much notifications may show: "full" (chat + text, default), "sender"
     * (chat + names, no text), "none" (app name + "New message"). Legacy "1"/"0"
     * values are read as full/none.
     */
    fun setNotificationContentLevel(level: String) = put(KV_NOTIFICATION_PREVIEWS, level)

    fun getNotificationContentLevel(): String = when (get(KV_NOTIFICATION_PREVIEWS)) {
        "none", "sender", "full" -> get(KV_NOTIFICATION_PREVIEWS)!!
        "0" -> "none"
        else -> "full"
    }

    fun notificationPreviewsEnabled(): Boolean = getNotificationContentLevel() != "none"

    /**
     * Track gids with a live message notification (any poster). The seeded-gid set alone can't
     * cancel a notification whose group was unseeded after posting (removed, account switch) —
     * that orphan lingered in the shade forever. Cleared by the plugin's clear call so the set
     * stays bounded by the live notification count, not history.
     */
    fun addNotifiedGid(gid: String) {
        val current = notifiedGids()
        if (current.contains(gid)) return
        put(KV_NOTIFIED_GIDS, (current + gid).joinToString(","))
    }

    fun notifiedGids(): List<String> =
        get(KV_NOTIFIED_GIDS)?.split(',')?.filter { it.isNotEmpty() } ?: emptyList()

    fun clearNotifiedGids() = put(KV_NOTIFIED_GIDS, "")

    private fun put(key: String, value: String) {
        val cv = ContentValues().apply { put("key", key); put("value", value) }
        writableDatabase.insertWithOnConflict(T_CONFIG, null, cv, SQLiteDatabase.CONFLICT_REPLACE)
    }

    private fun get(key: String): String? {
        readableDatabase
            .query(T_CONFIG, arrayOf("value"), "key=?", arrayOf(key), null, null, null)
            .use { c -> if (c.moveToFirst()) return c.getString(0) }
        return null
    }

    // ---- groups ----

    data class PollGroupRow(
        val gid: String,
        val coordinatorServerPubkey: String,
        val relayUrls: List<String>,
        val title: String?,
        val iconBytes: String?,
        val nativeCursor: Long
    )

    /**
     * Upsert the seeded group set. For each gid: set routing + title + watermark, and set
     * native_cursor = max(existing native_cursor, watermark) — the watermark only ever moves
     * forward, so a foreground re-seed never causes the worker to re-poll already-staged rows.
     * Preserves cached title/icon_bytes/labels for the same account. Groups not in [groups]
     * are dropped.
     */
    fun seedGroups(accountPubkey: String, groups: List<GroupSeed>) {
        val db = writableDatabase
        db.beginTransaction()
        try {
            // Cached titles/icons/member labels belong to the account that wrote them:
            // they embed this account's petnames and its 1:1 peer names. A seed for a
            // different account must not reuse them for a reused gid.
            val previousAccount = getCurrentAccount()
            val accountChanged = previousAccount != null && previousAccount != accountPubkey
            setCurrentAccount(accountPubkey)
            for (g in groups) {
                // Preserve native_cursor + cached meta across the replace so the poller's
                // high-watermark and rendered icon never reset on a foreground re-seed.
                // SQLite < 3.24 on older Android (minSdk 24) lacks UPSERT, so a read-then-write
                // inside this transaction is the safe clamp.
                data class Existing(
                    val nativeCursor: Long,
                    val iconBytes: String?,
                    val title: String?,
                    val displayNames: String?,
                    val metaSig: String?,
                    val metaSyncedAt: Long
                )
                val existing = db.query(
                    T_GROUPS,
                    arrayOf(
                        "native_cursor", "icon_bytes", "title", "display_names",
                        "meta_sig", "meta_synced_at"
                    ),
                    "gid = ?",
                    arrayOf(g.gid),
                    null, null, null
                ).use { c ->
                    if (c.moveToFirst()) Existing(
                        c.getLong(0),
                        if (c.isNull(1)) null else c.getString(1),
                        if (c.isNull(2)) null else c.getString(2),
                        if (c.isNull(3)) null else c.getString(3),
                        if (c.isNull(4)) null else c.getString(4),
                        c.getLong(5)
                    ) else Existing(0L, null, null, null, null, 0L)
                }
                val cv = ContentValues().apply {
                    put("gid", g.gid)
                    put("coordinator_server_pubkey", g.coordinatorServerPubkey)
                    put("relay_urls", encodeList(g.relayUrls))
                    // Preserve the meta-sync's (profile-aware) title across a re-seed; the seed's
                    // title is computed without profile hints, so only use it as a first-seed fallback.
                    // On an account change none of the previous account's cached meta may survive —
                    // even a 1:1 title embeds that account's petnames — so fall back to the seed's
                    // title, drop the icon and clear the labels until the meta sync refills them.
                    put("title", if (accountChanged) g.title else (existing.title ?: g.title))
                    put("icon_bytes", if (accountChanged) null else existing.iconBytes)
                    put("display_names", if (accountChanged) "{}" else (existing.displayNames ?: "{}"))
                    put("meta_sig", if (accountChanged) null else existing.metaSig)
                    put("meta_synced_at", if (accountChanged) 0L else existing.metaSyncedAt)
                    // The WebView owns mute state; a seed is authoritative for it. The change
                    // itself travels via the small setGroupMuted bridge call, not a re-seed.
                    put("muted_until", g.mutedUntil)
                    put("native_cursor", maxOf(existing.nativeCursor, g.fetchCursor))
                }
                db.insertWithOnConflict(T_GROUPS, null, cv, SQLiteDatabase.CONFLICT_REPLACE)
            }
            if (groups.isEmpty()) {
                db.delete(T_GROUPS, null, null)
            } else {
                val placeholders = groups.joinToString(",") { "?" }
                db.delete(T_GROUPS, "gid NOT IN ($placeholders)", groups.map { it.gid }.toTypedArray())
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    /**
     * Refresh one group's cached display title + icon bytes (rendered by the WebView). Upserts —
     * INSERT-or-REPLACE preserving existing routing/cursors, so a meta-sync that fires BEFORE the
     * first seed still lands (a plain UPDATE was a silent no-op on an unseeded group, which is why
     * the worker used to get no title/icon). The worker skips the resulting meta-only rows until
     * seed() fills their routing.
     */
    fun upsertMeta(
        gid: String,
        title: String?,
        iconBytes: String?,
        displayNames: String?,
        metaSig: String?,
        metaSyncedAt: Long
    ) {
        val db = writableDatabase
        db.beginTransaction()
        try {
            data class Existing(
                val coord: String,
                val relays: String,
                val native: Long,
                val displayNames: String?,
                val mutedUntil: Long
            )
            val existing = db.query(
                T_GROUPS,
                arrayOf(
                    "coordinator_server_pubkey", "relay_urls", "native_cursor",
                    "display_names", "muted_until"
                ),
                "gid = ?",
                arrayOf(gid),
                null, null, null
            ).use { c ->
                if (c.moveToFirst()) Existing(
                    c.getString(0),
                    c.getString(1),
                    c.getLong(2),
                    if (c.isNull(3)) null else c.getString(3),
                    c.getLong(4)
                ) else null
            }
            val cv = ContentValues().apply {
                put("gid", gid)
                put("title", title)
                put("icon_bytes", iconBytes)
                val e = existing
                // A null map means the caller does not manage names (older caller / partial
                // sync): keep what is cached instead of wiping it. An explicit map replaces
                // the set wholesale, so departed members and cleared petnames drop out.
                put("display_names", displayNames ?: e?.displayNames ?: "{}")
                put("meta_sig", metaSig)
                put("meta_synced_at", metaSyncedAt)
                put("muted_until", e?.mutedUntil ?: 0L)
                if (e != null) {
                    put("coordinator_server_pubkey", e.coord)
                    put("relay_urls", e.relays)
                    put("native_cursor", e.native)
                } else {
                    put("coordinator_server_pubkey", "")
                    put("relay_urls", "[]")
                    put("native_cursor", 0)
                }
            }
            db.insertWithOnConflict(T_GROUPS, null, cv, SQLiteDatabase.CONFLICT_REPLACE)
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    data class GroupMetaState(
        val gid: String,
        val metaSig: String?,
        val metaSyncedAt: Long,
        val hasIcon: Boolean
    )

    /** Cached metadata-sync state for every row, so the WebView reconciles against the phone. */
    fun getGroupMetaState(): List<GroupMetaState> {
        val rows = ArrayList<GroupMetaState>()
        readableDatabase.query(
            T_GROUPS,
            arrayOf("gid", "meta_sig", "meta_synced_at", "icon_bytes"),
            null, null, null, null, null
        ).use { c ->
            while (c.moveToNext()) {
                rows += GroupMetaState(
                    gid = c.getString(0),
                    metaSig = if (c.isNull(1)) null else c.getString(1),
                    metaSyncedAt = c.getLong(2),
                    hasIcon = !c.isNull(3) && !c.getString(3).isNullOrEmpty()
                )
            }
        }
        return rows
    }

    /** Cached member display labels for [gid] as JSON (`{}` when nothing is cached). */
    fun getGroupDisplayNames(gid: String): String {
        readableDatabase
            .query(T_GROUPS, arrayOf("display_names"), "gid = ?", arrayOf(gid), null, null, null)
            .use { c ->
                if (c.moveToFirst() && !c.isNull(0)) return c.getString(0)
            }
        return "{}"
    }

    /** One group's cached (title, iconBytes) — for the live native-notification poster. */
    fun getGroupMeta(gid: String): Pair<String?, String?> {
        readableDatabase
            .query(T_GROUPS, arrayOf("title", "icon_bytes"), "gid = ?", arrayOf(gid), null, null, null)
            .use { c ->
                if (c.moveToFirst()) {
                    return Pair(if (c.isNull(0)) null else c.getString(0), if (c.isNull(1)) null else c.getString(1))
                }
            }
        return Pair(null, null)
    }

    fun pollGroups(): List<PollGroupRow> {
        val out = ArrayList<PollGroupRow>()
        readableDatabase
            .query(
                T_GROUPS,
                arrayOf(
                    "gid", "coordinator_server_pubkey", "relay_urls", "title", "icon_bytes",
                    "native_cursor"
                ),
                null, null, null, null, null
            )
            .use { c ->
                while (c.moveToNext()) {
                    out += PollGroupRow(
                        gid = c.getString(0),
                        coordinatorServerPubkey = c.getString(1),
                        relayUrls = decodeList(c.getString(2)),
                        title = if (c.isNull(3)) null else c.getString(3),
                        iconBytes = if (c.isNull(4)) null else c.getString(4),
                        nativeCursor = c.getLong(5)
                    )
                }
            }
        return out
    }

    /** 0 = not muted, -1 = always, positive = notification cutoff timestamp. */
    fun getGroupMutedUntil(gid: String): Long {
        readableDatabase
            .query(T_GROUPS, arrayOf("muted_until"), "gid = ?", arrayOf(gid), null, null, null)
            .use { c ->
                if (c.moveToFirst() && !c.isNull(0)) return c.getLong(0)
            }
        return 0L
    }

    fun setGroupMuted(gid: String, mutedUntil: Long) {
        writableDatabase.execSQL(
            "UPDATE $T_GROUPS SET muted_until = ? WHERE gid = ?",
            arrayOf<Any>(mutedUntil, gid)
        )
    }

    fun advanceNativeCursor(gid: String, cursor: Long) {
        writableDatabase.execSQL(
            "UPDATE $T_GROUPS SET native_cursor = MAX(native_cursor, ?) WHERE gid = ?",
            arrayOf<Any>(cursor, gid)
        )
    }

    /** Fresh read of the live path's ingest watermark (for the stale-fetch handoff check). */
    fun getNativeCursor(gid: String): Long {
        readableDatabase.query(
            T_GROUPS, arrayOf("native_cursor"), "gid = ?", arrayOf(gid), null, null, null
        ).use { c ->
            return if (c.moveToFirst()) c.getLong(0) else 0L
        }
    }

    // ---- sidecar ----

    data class StagedRow(val gid: String, val cursor: Long, val msg64: String, val at: Long)

    /** Stage fetched wire rows. Idempotent per (account, gid, cursor) via the UNIQUE constraint. */
    fun stageSidecar(accountPubkey: String, rows: List<StagedRow>) {
        if (rows.isEmpty()) return
        val db = writableDatabase
        db.beginTransaction()
        try {
            for (r in rows) {
                val cv = ContentValues().apply {
                    put("account_pubkey", accountPubkey)
                    put("gid", r.gid)
                    put("cursor", r.cursor)
                    put("msg64", r.msg64)
                    put("at", r.at)
                }
                db.insertWithOnConflict(T_SIDECAR, null, cv, SQLiteDatabase.CONFLICT_IGNORE)
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    private fun readSidecar(db: SQLiteDatabase, accountPubkey: String): List<StagedRow> {
        val out = ArrayList<StagedRow>()
        db.query(
            T_SIDECAR,
            arrayOf("gid", "cursor", "msg64", "at"),
            "account_pubkey = ?",
            arrayOf(accountPubkey),
            null, null, "gid ASC, cursor ASC"
        ).use { c ->
            while (c.moveToNext()) {
                out += StagedRow(
                    gid = c.getString(0),
                    cursor = c.getLong(1),
                    msg64 = c.getString(2),
                    at = c.getLong(3)
                )
            }
        }
        return out
    }

    /**
     * Read staged rows without consuming them. Notification previews need the
     * ciphertext but must leave the sidecar intact: the foreground drain is the
     * only path that may clear rows, and it should do so only after persistence.
     */
    fun peekSidecar(accountPubkey: String): List<StagedRow> =
        readSidecar(readableDatabase, accountPubkey)

    /**
     * Staged rows a notification may be built from: muted groups are dropped, and a
     * group past its cutoff keeps only messages sent after it. The sidecar itself is
     * untouched — the foreground drain still delivers every row.
     */
    fun notificationSidecar(accountPubkey: String): List<StagedRow> {
        val mutedByGid = HashMap<String, Long>()
        return peekSidecar(accountPubkey).filter { row ->
            val mutedUntil = mutedByGid.getOrPut(row.gid) { getGroupMutedUntil(row.gid) }
            !notificationsMuted(mutedUntil) && (mutedUntil <= 0 || row.at >= mutedUntil)
        }
    }

    /** Return all staged rows for the active account and clear them (foreground drain). */
    fun drainSidecar(accountPubkey: String): List<StagedRow> {
        val db = writableDatabase
        var out: List<StagedRow>
        db.beginTransaction()
        try {
            out = readSidecar(db, accountPubkey)
            db.delete(T_SIDECAR, "account_pubkey = ?", arrayOf(accountPubkey))
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
        return out
    }

    // ---- helpers ----

    data class GroupSeed(
        val gid: String,
        val coordinatorServerPubkey: String,
        val relayUrls: List<String>,
        val title: String?,
        val fetchCursor: Long,
        val mutedUntil: Long = 0L
    )

    private fun encodeList(list: List<String>): String {
        val arr = JSONArray()
        for (s in list) arr.put(s)
        return arr.toString()
    }

    private fun decodeList(json: String): List<String> {
        return try {
            val arr = JSONArray(json)
            ArrayList<String>(arr.length()).apply {
                for (i in 0 until arr.length()) add(arr.getString(i))
            }
        } catch (e: Exception) {
            emptyList()
        }
    }
}

private const val KV_ACCOUNT = "account_pubkey"
private const val KV_DELIVERY_MODE = "delivery_mode"
private const val KV_DELIVERY_INTERVAL = "delivery_interval_minutes"
private const val KV_NOTIFICATION_PREVIEWS = "notification_previews"
private const val KV_NOTIFIED_GIDS = "notified_gids"

/**
 * Whether a notification cutoff is suppressing alerts right now. Kept as a
 * top-level helper so the fetcher, the preview renderer and the poster all
 * agree on the -1 "always" sentinel.
 */
internal fun notificationsMuted(mutedUntil: Long, now: Long = System.currentTimeMillis()): Boolean =
    mutedUntil < 0 || mutedUntil > now
