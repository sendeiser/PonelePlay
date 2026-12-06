package app.poneleplay.local.repo

import app.poneleplay.local.audio.AudioEqConfig
import app.poneleplay.local.audio.EqConfigSanitizer
import app.poneleplay.local.db.SqlDriver
import app.poneleplay.local.db.boolVal
import app.poneleplay.local.db.intVal
import app.poneleplay.local.db.longVal
import app.poneleplay.local.db.queryOne
import app.poneleplay.local.db.reqStr
import app.poneleplay.local.db.str
import app.poneleplay.local.license.LicensePolicyException
import app.poneleplay.local.license.LocalLicenseService
import app.poneleplay.local.license.MachineIdProvider
import org.json.JSONArray
import org.json.JSONObject
import java.security.SecureRandom
import java.time.Instant

class LocalVenueException(
    val statusCode: Int,
    val code: String,
    override val message: String
) : RuntimeException(message)

class LocalVenueRepository(
    private val driver: SqlDriver,
    private val licenseService: LocalLicenseService
) {
    private val random = SecureRandom()

    fun getPrimaryVenue(): Map<String, Any?>? {
        return driver.queryOne("SELECT * FROM venues ORDER BY created_at ASC LIMIT 1")
    }

    fun getVenueBySlug(slug: String): Map<String, Any?>? {
        return driver.queryOne("SELECT * FROM venues WHERE LOWER(slug) = LOWER(?) LIMIT 1", listOf(slug.trim()))
    }

    fun ensureOpenNight(venueId: String, nowMs: Long = System.currentTimeMillis()): String {
        val open = driver.queryOne(
            "SELECT id FROM night_sessions WHERE venue_id = ? AND status = 'open' ORDER BY opened_at DESC LIMIT 1",
            listOf(venueId)
        )
        if (open != null) return open.reqStr("id")
        val id = MachineIdProvider.newUuid()
        driver.exec(
            "INSERT INTO night_sessions (id, venue_id, status, opened_at, closed_at) VALUES (?, ?, 'open', ?, NULL)",
            listOf(id, venueId, Instant.ofEpochMilli(nowMs).toString())
        )
        return id
    }

    fun openNight(slug: String, nowMs: Long = System.currentTimeMillis()): JSONObject {
        val venue = getVenueBySlug(slug) ?: throw LocalVenueException(404, "VENUE_NOT_FOUND", "Local no encontrado.")
        val id = ensureOpenNight(venue.reqStr("id"), nowMs)
        return JSONObject().put("ok", true).put("nightSessionId", id)
    }

    fun closeNight(slug: String, nowMs: Long = System.currentTimeMillis()): JSONObject {
        val venue = getVenueBySlug(slug) ?: throw LocalVenueException(404, "VENUE_NOT_FOUND", "Local no encontrado.")
        val venueId = venue.reqStr("id")
        val nowIso = Instant.ofEpochMilli(nowMs).toString()
        driver.withTransaction {
            driver.exec(
                "UPDATE night_sessions SET status = 'closed', closed_at = ? WHERE venue_id = ? AND status = 'open'",
                listOf(nowIso, venueId)
            )
            driver.exec(
                "UPDATE queue_items SET status = 'skipped', ended_at = ? WHERE venue_id = ? AND status IN ('queued','playing')",
                listOf(nowIso, venueId)
            )
            driver.exec(
                "UPDATE venue_playback_state SET current_track = NULL, last_command = 'close_night', command_seq = command_seq + 1, updated_at = ? WHERE venue_id = ?",
                listOf(nowIso, venueId)
            )
        }
        return JSONObject().put("ok", true)
    }

    fun getOrCreatePlaybackRow(venueId: String, nowMs: Long = System.currentTimeMillis()): Map<String, Any?> {
        val row = driver.queryOne("SELECT * FROM venue_playback_state WHERE venue_id = ?", listOf(venueId))
        if (row != null) return row
        val nowIso = Instant.ofEpochMilli(nowMs).toString()
        driver.exec(
            "INSERT INTO venue_playback_state (venue_id, is_paused, volume, is_muted, tv_muted, cabina_muted, karaoke_mode, updated_at) VALUES (?, 0, 85, 0, 0, 1, 0, ?)",
            listOf(venueId, nowIso)
        )
        return driver.queryOne("SELECT * FROM venue_playback_state WHERE venue_id = ?", listOf(venueId))!!
    }

    private fun computeLivePosition(playRow: Map<String, Any?>, nowMs: Long): Double {
        val trackJson = playRow.str("current_track")?.let {
            try { JSONObject(it) } catch (_: Exception) { null }
        } ?: return 0.0
        val prevPos = trackJson.optDouble("positionSeconds", 0.0)
        val anchorMs = trackJson.optLong("anchorTimestampMs", 0L)
        val paused = playRow.boolVal("is_paused", false)
        if (paused || anchorMs <= 0L) return prevPos.coerceAtLeast(0.0)
        return (prevPos + ((nowMs - anchorMs).coerceAtLeast(0L) / 1000.0)).coerceAtLeast(0.0)
    }

    private fun defaultDisplayConfig(): JSONObject = JSONObject().apply {
        put("mode", "SALON")
        put("showQueue", true)
        put("showProposals", true)
        put("theme", "neon")
        put("scale", "normal")
        put("tvMuted", false)
        put("updatedAt", System.currentTimeMillis())
    }

    fun buildDisplayConfigJson(playRow: Map<String, Any?>): JSONObject {
        val raw = playRow.str("display_config")
        val cfg = if (!raw.isNullOrBlank()) {
            try { JSONObject(raw) } catch (_: Exception) { defaultDisplayConfig() }
        } else defaultDisplayConfig()
        cfg.put("tvMuted", playRow.boolVal("tv_muted", false))
        return cfg
    }

    fun buildAnchorJson(slug: String, nowMs: Long = System.currentTimeMillis()): JSONObject {
        val venue = getVenueBySlug(slug) ?: return JSONObject()
        val venueId = venue.reqStr("id")
        val playRow = getOrCreatePlaybackRow(venueId, nowMs)
        val curTrack = playRow.str("current_track")?.let {
            try { JSONObject(it) } catch (_: Exception) { null }
        }
        val anchorPos = curTrack?.optDouble("positionSeconds", 0.0) ?: 0.0
        val anchorMs = curTrack?.optLong("anchorTimestampMs", nowMs)?.takeIf { it > 0L } ?: nowMs
        val seq = playRow.longVal("command_seq", 0L)
        val seekSeq = playRow.longVal("seek_seq", 0L)
        val displayCfg = buildDisplayConfigJson(playRow)

        return JSONObject().apply {
            put("seq", seq)
            put("seekSeq", seekSeq)
            if (curTrack != null) {
                put("track", JSONObject().apply {
                    put("itemId", curTrack.optString("itemId", ""))
                    put("trackId", curTrack.optString("trackId", ""))
                    put("title", curTrack.optString("title", ""))
                    put("artist", curTrack.optString("artist", ""))
                    put("source", curTrack.optString("source", "youtube"))
                    put("durationSeconds", curTrack.optInt("durationSeconds", 210))
                    val yt = curTrack.optString("youtubeVideoId", "").takeIf { it.isNotBlank() && it != "null" }
                    if (yt != null) put("youtubeVideoId", yt) else put("youtubeVideoId", JSONObject.NULL)
                    val sp = curTrack.optString("storagePath", "").takeIf { it.isNotBlank() && it != "null" }
                    if (sp != null) put("storagePath", sp) else put("storagePath", JSONObject.NULL)
                    put("isKaraoke", curTrack.optBoolean("isKaraoke", false))
                })
            } else {
                put("track", JSONObject.NULL)
            }
            put("isPaused", playRow.boolVal("is_paused", false))
            put("anchorPositionSec", anchorPos)
            put("anchorServerMs", anchorMs)
            put("volume", playRow.intVal("volume", 85))
            put("cabinaMuted", playRow.boolVal("cabina_muted", true))
            put("tvMuted", playRow.boolVal("tv_muted", false))
            put("karaokeMode", playRow.boolVal("karaoke_mode", false))
            val lastCmd = playRow.str("last_command")
            if (lastCmd != null) put("lastCommand", lastCmd) else put("lastCommand", JSONObject.NULL)
            put("displayConfig", displayCfg)
        }
    }

    fun buildRoomSnapshotJson(slug: String, baseUrl: String, lanPort: Int, presence: JSONObject, nowMs: Long = System.currentTimeMillis()): JSONObject {
        val anchor = buildAnchorJson(slug, nowMs)
        val tvFeed = buildTvFeedJson(slug, baseUrl, lanPort, nowMs)
        return JSONObject().apply {
            put("slug", slug)
            put("revision", anchor.optLong("seq", 0L))
            put("anchor", anchor)
            put("tvFeed", tvFeed)
            put("updatedAtServerMs", nowMs)
            put("activeBarrier", JSONObject.NULL)
            put("connectedClients", presence)
            put("lanEndpoints", JSONArray())
            put("peers", JSONArray())
        }
    }

    fun buildTvFeedJson(slug: String, baseUrl: String, lanPort: Int, nowMs: Long = System.currentTimeMillis()): JSONObject {
        val venue = getVenueBySlug(slug) ?: throw LocalVenueException(404, "VENUE_NOT_FOUND", "Local no encontrado.")
        val venueId = venue.reqStr("id")
        val openNight = driver.queryOne(
            "SELECT id FROM night_sessions WHERE venue_id = ? AND status = 'open' ORDER BY opened_at DESC LIMIT 1",
            listOf(venueId)
        )
        val nightId = openNight?.str("id")
        val playRow = getOrCreatePlaybackRow(venueId, nowMs)
        val curTrack = playRow.str("current_track")?.let {
            try { JSONObject(it) } catch (_: Exception) { null }
        }
        val livePos = computeLivePosition(playRow, nowMs)
        val anchorPos = curTrack?.optDouble("positionSeconds", 0.0) ?: 0.0
        val anchorMs = curTrack?.optLong("anchorTimestampMs", nowMs) ?: nowMs
        val displayCfg = buildDisplayConfigJson(playRow)

        val queueArr = JSONArray()
        if (nightId != null) {
            val rows = driver.query(
                """
                SELECT q.id AS item_id, q.track_id, q.vote_count, q.boost_score, q.guest_name, q.dedication, q.is_karaoke,
                       t.title, t.artist, t.source, t.duration_seconds, t.youtube_video_id, t.storage_path, t.thumbnail_url
                FROM queue_items q
                JOIN tracks t ON t.id = q.track_id
                WHERE q.night_session_id = ? AND q.status = 'queued'
                ORDER BY (q.vote_count + q.boost_score) DESC, q.created_at ASC
                LIMIT 60
                """.trimIndent(),
                listOf(nightId)
            )
            rows.forEachIndexed { idx, r ->
                queueArr.put(JSONObject().apply {
                    put("id", r.reqStr("item_id"))
                    put("trackId", r.reqStr("track_id"))
                    put("title", r.reqStr("title"))
                    put("artist", r.reqStr("artist"))
                    put("source", r.reqStr("source", "youtube"))
                    putNullableStr("youtubeVideoId", r.str("youtube_video_id"))
                    putNullableStr("storagePath", r.str("storage_path"))
                    putNullableStr("thumbnailUrl", r.str("thumbnail_url"))
                    put("durationSeconds", r.intVal("duration_seconds", 210))
                    put("voteCount", r.intVal("vote_count", 0))
                    put("position", idx + 1)
                    put("isKaraoke", r.boolVal("is_karaoke", false))
                    putNullableStr("guestName", r.str("guest_name"))
                    putNullableStr("dedication", r.str("dedication"))
                })
            }
        }

        val nowPlayingObj = curTrack?.let { t ->
            JSONObject().apply {
                put("id", t.optString("itemId", t.optString("trackId", "")))
                put("trackId", t.optString("trackId", ""))
                put("title", t.optString("title", "Sin título"))
                put("artist", t.optString("artist", "Desconocido"))
                put("source", t.optString("source", "youtube"))
                val yt = t.optString("youtubeVideoId", "").takeIf { it.isNotBlank() && it != "null" }
                if (yt != null) put("youtubeVideoId", yt) else put("youtubeVideoId", JSONObject.NULL)
                val sp = t.optString("storagePath", "").takeIf { it.isNotBlank() && it != "null" }
                if (sp != null) put("storagePath", sp) else put("storagePath", JSONObject.NULL)
                val th = t.optString("thumbnailUrl", "").takeIf { it.isNotBlank() && it != "null" }
                if (th != null) put("thumbnailUrl", th) else put("thumbnailUrl", JSONObject.NULL)
                put("durationSeconds", t.optInt("durationSeconds", 210))
                put("voteCount", t.optInt("voteCount", 0))
                put("isKaraoke", t.optBoolean("isKaraoke", false))
                val gn = t.optString("guestName", "").takeIf { it.isNotBlank() && it != "null" }
                if (gn != null) put("guestName", gn) else put("guestName", JSONObject.NULL)
                val ded = t.optString("dedication", "").takeIf { it.isNotBlank() && it != "null" }
                if (ded != null) put("dedication", ded) else put("dedication", JSONObject.NULL)
            }
        }

        return JSONObject().apply {
            put("ok", true)
            put("venue", JSONObject().apply {
                put("id", venueId)
                put("name", venue.reqStr("name"))
                put("slug", venue.reqStr("slug"))
                put("venueType", venue.reqStr("venue_type", "bar"))
            })
            put("partyConfig", JSONObject().apply {
                put("venueType", venue.reqStr("venue_type", "bar"))
                put("partyMode", "bar")
                put("votesPerGuest", 3)
                put("minVotesToQueue", 1)
            })
            put("isOpen", nightId != null)
            put("playback", JSONObject().apply {
                put("isPaused", playRow.boolVal("is_paused", false))
                put("volume", playRow.intVal("volume", 85))
                put("isMuted", playRow.boolVal("is_muted", false))
                put("tvMuted", playRow.boolVal("tv_muted", false))
                put("cabinaMuted", playRow.boolVal("cabina_muted", true))
                put("karaokeMode", playRow.boolVal("karaoke_mode", false))
                putNullableStr("lastCommand", playRow.str("last_command"))
                put("commandSeq", playRow.longVal("command_seq", 0L))
                put("seekSeq", playRow.longVal("seek_seq", 0L))
                put("positionSeconds", Math.round(livePos * 100.0) / 100.0)
                put("anchorPositionSeconds", Math.round(anchorPos * 100.0) / 100.0)
                put("anchorTimestampMs", anchorMs)
                put("serverTimeMs", nowMs)
                put("displayConfig", displayCfg)
            })
            if (nowPlayingObj != null) put("nowPlaying", nowPlayingObj) else put("nowPlaying", JSONObject.NULL)
            put("queue", queueArr)
            put("proposals", JSONArray())
            put("activeDuel", JSONObject.NULL)
            put("activeRoulette", JSONObject.NULL)
            put("activeSkipVote", JSONObject.NULL)
            put("liveDedication", JSONObject.NULL)
            put("clientUrl", "${baseUrl.trimEnd('/')}/p/${venue.reqStr("slug")}")
            put("syncConfig", JSONObject().apply {
                put("cloudWsUrl", JSONObject.NULL)
                put("lanPort", lanPort)
            })
            put("serverTime", Instant.ofEpochMilli(nowMs).toString())
        }
    }

    fun applyPlaybackCommand(
        slug: String,
        command: String,
        payload: JSONObject = JSONObject(),
        nowMs: Long = System.currentTimeMillis()
    ): Pair<JSONObject, Boolean> {
        val venue = getVenueBySlug(slug) ?: throw LocalVenueException(404, "VENUE_NOT_FOUND", "Local no encontrado.")
        val venueId = venue.reqStr("id")
        val nowIso = Instant.ofEpochMilli(nowMs).toString()
        var forceSeek = false

        driver.withTransaction {
            val playRow = getOrCreatePlaybackRow(venueId, nowMs)
            val nightId = ensureOpenNight(venueId, nowMs)
            val curTrack = playRow.str("current_track")?.let {
                try { JSONObject(it) } catch (_: Exception) { null }
            }
            var paused = playRow.boolVal("is_paused", false)
            var volume = playRow.intVal("volume", 85)
            var isMuted = playRow.boolVal("is_muted", false)
            var tvMuted = playRow.boolVal("tv_muted", false)
            var cabinaMuted = playRow.boolVal("cabina_muted", true)
            var karaoke = playRow.boolVal("karaoke_mode", false)
            var seekSeq = playRow.longVal("seek_seq", 0L)
            val cmdSeq = playRow.longVal("command_seq", 0L) + 1L
            var nextTrackJson: JSONObject? = curTrack?.let { JSONObject(it.toString()) }
            val livePos = computeLivePosition(playRow, nowMs)

            when (command) {
                "pause" -> {
                    paused = true
                    nextTrackJson?.put("positionSeconds", Math.round(livePos * 100.0) / 100.0)
                    nextTrackJson?.put("anchorTimestampMs", nowMs)
                }
                "resume" -> {
                    paused = false
                    seekSeq += 1L
                    nextTrackJson?.put("anchorTimestampMs", nowMs)
                }
                "toggle_pause" -> {
                    paused = !paused
                    if (paused) {
                        nextTrackJson?.put("positionSeconds", Math.round(livePos * 100.0) / 100.0)
                    } else {
                        seekSeq += 1L
                    }
                    nextTrackJson?.put("anchorTimestampMs", nowMs)
                }
                "seek" -> {
                    val target = payload.optDouble("seconds", 0.0).coerceAtLeast(0.0)
                    seekSeq += 1L
                    forceSeek = true
                    nextTrackJson?.put("positionSeconds", Math.round(target * 100.0) / 100.0)
                    nextTrackJson?.put("anchorTimestampMs", nowMs)
                }
                "set_volume" -> {
                    volume = payload.optInt("volume", volume).coerceIn(0, 100)
                    isMuted = false
                }
                "mute" -> isMuted = true
                "unmute" -> isMuted = false
                "toggle_mute" -> isMuted = !isMuted
                "set_tv_mute" -> tvMuted = payload.optBoolean("tvMuted", !tvMuted)
                "set_karaoke_mode" -> karaoke = if (payload.has("enabled")) payload.optBoolean("enabled", karaoke) else !karaoke
                "play_now" -> {
                    val incoming = payload.optJSONObject("track") ?: JSONObject()
                    val title = incoming.optString("title", "").trim()
                    if (title.isEmpty()) throw LocalVenueException(400, "INVALID_TRACK", "Falta título de canción.")
                    val trackId = upsertTrack(venueId, incoming, nowIso)
                    val itemId = activateQueueItemAsPlaying(venueId, nightId, trackId, incoming.optString("itemId", ""), incoming, nowIso)
                    paused = false
                    seekSeq += 1L
                    forceSeek = true
                    nextTrackJson = buildTrackStateObject(itemId, trackId, incoming, nowMs, payload.optDouble("seconds", 0.0))
                }
                "enqueue_top", "enqueue" -> {
                    val incoming = payload.optJSONObject("track") ?: JSONObject()
                    val title = incoming.optString("title", "").trim()
                    if (title.isEmpty()) throw LocalVenueException(400, "INVALID_TRACK", "Falta título de canción.")
                    val trackId = upsertTrack(venueId, incoming, nowIso)
                    val newItemId = MachineIdProvider.newUuid()
                    val boost = if (command == "enqueue_top") 1000 else 0
                    val isK = incoming.optBoolean("isKaraoke", false)
                    val curIsEmpty = curTrack == null
                    if (curIsEmpty) {
                        driver.exec(
                            """
                            INSERT INTO queue_items (id, venue_id, night_session_id, track_id, status, vote_count, boost_score, guest_name, dedication, is_karaoke, created_at, started_at)
                            VALUES (?, ?, ?, ?, 'playing', 0, ?, ?, ?, ?, ?, ?)
                            """.trimIndent(),
                            listOf(
                                newItemId, venueId, nightId, trackId, boost,
                                incoming.optString("guestName").takeIf { it.isNotBlank() && it != "null" },
                                incoming.optString("dedication").takeIf { it.isNotBlank() && it != "null" },
                                if (isK) 1 else 0, nowIso, nowIso
                            )
                        )
                        paused = false
                        seekSeq += 1L
                        forceSeek = true
                        nextTrackJson = buildTrackStateObject(newItemId, trackId, incoming, nowMs, 0.0)
                    } else {
                        driver.exec(
                            """
                            INSERT INTO queue_items (id, venue_id, night_session_id, track_id, status, vote_count, boost_score, guest_name, dedication, is_karaoke, created_at)
                            VALUES (?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?)
                            """.trimIndent(),
                            listOf(
                                newItemId, venueId, nightId, trackId, boost,
                                incoming.optString("guestName").takeIf { it.isNotBlank() && it != "null" },
                                incoming.optString("dedication").takeIf { it.isNotBlank() && it != "null" },
                                if (isK) 1 else 0, nowIso
                            )
                        )
                    }
                }
                "skip", "next" -> {
                    val expectedYt = payload.optString("expectedVideoId", "").trim()
                    val curYt = curTrack?.optString("youtubeVideoId", "").orEmpty()
                    if (expectedYt.isNotEmpty() && curYt.isNotEmpty() && expectedYt != curYt) {
                        // Already skipped past expectedVideoId — idempotent no-op
                        return@withTransaction
                    }
                    driver.exec(
                        "UPDATE queue_items SET status = 'played', ended_at = ? WHERE night_session_id = ? AND status = 'playing'",
                        listOf(nowIso, nightId)
                    )
                    val nextRow = driver.queryOne(
                        """
                        SELECT q.*, t.title, t.artist, t.source, t.duration_seconds, t.youtube_video_id, t.storage_path, t.thumbnail_url
                        FROM queue_items q
                        JOIN tracks t ON t.id = q.track_id
                        WHERE q.night_session_id = ? AND q.status = 'queued'
                        ORDER BY (q.vote_count + q.boost_score) DESC, q.created_at ASC
                        LIMIT 1
                        """.trimIndent(),
                        listOf(nightId)
                    )
                    if (nextRow != null) {
                        val nextItemId = nextRow.reqStr("id")
                        driver.exec(
                            "UPDATE queue_items SET status = 'playing', started_at = ? WHERE id = ?",
                            listOf(nowIso, nextItemId)
                        )
                        paused = false
                        seekSeq += 1L
                        forceSeek = true
                        nextTrackJson = JSONObject().apply {
                            put("itemId", nextItemId)
                            put("trackId", nextRow.reqStr("track_id"))
                            put("title", nextRow.reqStr("title"))
                            put("artist", nextRow.reqStr("artist"))
                            put("source", nextRow.reqStr("source", "youtube"))
                            putNullableStr("youtubeVideoId", nextRow.str("youtube_video_id"))
                            putNullableStr("storagePath", nextRow.str("storage_path"))
                            putNullableStr("thumbnailUrl", nextRow.str("thumbnail_url"))
                            put("durationSeconds", nextRow.intVal("duration_seconds", 210))
                            put("voteCount", nextRow.intVal("vote_count", 0))
                            putNullableStr("guestName", nextRow.str("guest_name"))
                            putNullableStr("dedication", nextRow.str("dedication"))
                            put("isKaraoke", nextRow.boolVal("is_karaoke", false))
                            put("positionSeconds", 0.0)
                            put("anchorTimestampMs", nowMs)
                        }
                    } else {
                        paused = false
                        nextTrackJson = null
                    }
                }
            }

            driver.exec(
                """
                UPDATE venue_playback_state
                SET is_paused = ?, volume = ?, is_muted = ?, tv_muted = ?, cabina_muted = ?,
                    karaoke_mode = ?, current_track = ?, last_command = ?, command_seq = ?,
                    seek_seq = ?, updated_at = ?
                WHERE venue_id = ?
                """.trimIndent(),
                listOf(
                    if (paused) 1 else 0,
                    volume,
                    if (isMuted) 1 else 0,
                    if (tvMuted) 1 else 0,
                    if (cabinaMuted) 1 else 0,
                    if (karaoke) 1 else 0,
                    nextTrackJson?.toString(),
                    command,
                    cmdSeq,
                    seekSeq,
                    nowIso,
                    venueId
                )
            )
        }

        return buildAnchorJson(slug, nowMs) to forceSeek
    }

    fun updateDisplayConfig(slug: String, newConfig: JSONObject, nowMs: Long = System.currentTimeMillis()): JSONObject {
        val venue = getVenueBySlug(slug) ?: throw LocalVenueException(404, "VENUE_NOT_FOUND", "Local no encontrado.")
        val venueId = venue.reqStr("id")
        val nowIso = Instant.ofEpochMilli(nowMs).toString()
        var merged = JSONObject()
        driver.withTransaction {
            val playRow = getOrCreatePlaybackRow(venueId, nowMs)
            merged = buildDisplayConfigJson(playRow)
            for (k in newConfig.keys()) {
                merged.put(k, newConfig.get(k))
            }
            merged.put("updatedAt", nowMs)
            val tvMuted = if (merged.has("tvMuted")) merged.optBoolean("tvMuted", playRow.boolVal("tv_muted", false))
            else playRow.boolVal("tv_muted", false)
            driver.exec(
                """
                UPDATE venue_playback_state
                SET display_config = ?, tv_muted = ?, last_command = 'set_tv_display',
                    command_seq = command_seq + 1, updated_at = ?
                WHERE venue_id = ?
                """.trimIndent(),
                listOf(merged.toString(), if (tvMuted) 1 else 0, nowIso, venueId)
            )
        }
        return merged
    }

    fun queueAction(slug: String, action: String, itemId: String, nowMs: Long = System.currentTimeMillis()): JSONObject {
        val venue = getVenueBySlug(slug) ?: throw LocalVenueException(404, "VENUE_NOT_FOUND", "Local no encontrado.")
        val venueId = venue.reqStr("id")
        val nowIso = Instant.ofEpochMilli(nowMs).toString()
        when (action) {
            "veto", "remove" -> {
                driver.exec(
                    "UPDATE queue_items SET status = 'skipped', ended_at = ? WHERE id = ? AND venue_id = ?",
                    listOf(nowIso, itemId, venueId)
                )
            }
            "boost" -> {
                driver.exec(
                    "UPDATE queue_items SET boost_score = boost_score + 100 WHERE id = ? AND venue_id = ? AND status = 'queued'",
                    listOf(itemId, venueId)
                )
            }
            "play_now" -> {
                val row = driver.queryOne(
                    """
                    SELECT q.*, t.title, t.artist, t.source, t.duration_seconds, t.youtube_video_id, t.storage_path, t.thumbnail_url
                    FROM queue_items q
                    JOIN tracks t ON t.id = q.track_id
                    WHERE q.id = ? AND q.venue_id = ?
                    LIMIT 1
                    """.trimIndent(),
                    listOf(itemId, venueId)
                ) ?: throw LocalVenueException(404, "ITEM_NOT_FOUND", "Canción no encontrada en cola.")
                val trk = JSONObject().apply {
                    put("itemId", itemId)
                    put("trackId", row.reqStr("track_id"))
                    put("title", row.reqStr("title"))
                    put("artist", row.reqStr("artist"))
                    put("source", row.reqStr("source", "youtube"))
                    putNullableStr("youtubeVideoId", row.str("youtube_video_id"))
                    putNullableStr("storagePath", row.str("storage_path"))
                    putNullableStr("thumbnailUrl", row.str("thumbnail_url"))
                    put("durationSeconds", row.intVal("duration_seconds", 210))
                    put("voteCount", row.intVal("vote_count", 0))
                    put("isKaraoke", row.boolVal("is_karaoke", false))
                }
                applyPlaybackCommand(slug, "play_now", JSONObject().put("track", trk), nowMs)
            }
        }
        return JSONObject().put("ok", true)
    }

    // ==================== TV PAIRING & DEVICES ====================

    fun requestTvPairingCode(slugRaw: String, deviceName: String, baseUrl: String, nowMs: Long = System.currentTimeMillis()): JSONObject {
        val code = (100_000 + random.nextInt(900_000)).toString()
        val rawToken = MachineIdProvider.randomTokenHex(24)
        val cleanSlug = slugRaw.trim()
        val id = MachineIdProvider.newUuid()
        val nowIso = Instant.ofEpochMilli(nowMs).toString()
        val expIso = Instant.ofEpochMilli(nowMs + 1_800_000L).toString()
        driver.exec(
            """
            INSERT INTO tv_pairing_codes (id, venue_slug, code, device_name, raw_token, paired, device_id, created_at, expires_at)
            VALUES (?, ?, ?, ?, ?, 0, NULL, ?, ?)
            """.trimIndent(),
            listOf(id, cleanSlug, code, deviceName.ifBlank { "Android TV Salón" }, rawToken, nowIso, expIso)
        )
        val pairUrl = if (cleanSlug.isNotBlank()) {
            "${baseUrl.trimEnd('/')}/panel?pair_code=$code"
        } else {
            "${baseUrl.trimEnd('/')}/panel?pair_code=$code"
        }
        return JSONObject().apply {
            put("ok", true)
            put("code", code)
            put("pairUrl", pairUrl)
            put("deviceName", deviceName.ifBlank { "Android TV Salón" })
            put("expiresInSeconds", 1800)
        }
    }

    fun confirmTvPairingCode(
        slug: String,
        code: String,
        deviceNameOverride: String? = null,
        ownerId: String = "owner",
        nowMs: Long = System.currentTimeMillis()
    ): JSONObject {
        val venue = getVenueBySlug(slug) ?: throw LocalVenueException(404, "VENUE_NOT_FOUND", "Local no encontrado.")
        val venueId = venue.reqStr("id")
        val nowIso = Instant.ofEpochMilli(nowMs).toString()

        val row = driver.queryOne(
            "SELECT * FROM tv_pairing_codes WHERE code = ? AND (venue_slug = '' OR LOWER(venue_slug) = LOWER(?)) ORDER BY created_at DESC LIMIT 1",
            listOf(code.trim(), venue.reqStr("slug"))
        ) ?: throw LocalVenueException(404, "INVALID_CODE", "Código PIN inválido o expirado.")

        val expMs = try { Instant.parse(row.reqStr("expires_at")).toEpochMilli() } catch (_: Exception) { 0L }
        if (expMs <= nowMs) {
            throw LocalVenueException(400, "EXPIRED_CODE", "El código PIN expiró.")
        }

        val activeCountRow = driver.queryOne(
            "SELECT COUNT(*) AS cnt FROM player_devices WHERE venue_id = ? AND revoked_at IS NULL",
            listOf(venueId)
        )
        val activeTvs = activeCountRow?.intVal("cnt", 0) ?: 0
        try {
            licenseService.assertCanAddTv(activeTvs, nowMs)
        } catch (ex: LicensePolicyException) {
            throw LocalVenueException(403, ex.code, ex.message)
        }

        val devId = MachineIdProvider.newUuid()
        val devName = deviceNameOverride?.trim()?.takeIf { it.isNotEmpty() } ?: row.reqStr("device_name", "Android TV")
        val rawToken = row.reqStr("raw_token")
        val tokenHash = MachineIdProvider.sha256Hex(rawToken)

        driver.withTransaction {
            driver.exec(
                """
                INSERT INTO player_devices (id, venue_id, name, token_hash, raw_token, paired_by_owner_id, created_at, last_seen_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """.trimIndent(),
                listOf(devId, venueId, devName, tokenHash, rawToken, ownerId, nowIso, nowIso)
            )
            driver.exec(
                "UPDATE tv_pairing_codes SET paired = 1, venue_slug = ?, device_id = ? WHERE id = ?",
                listOf(venue.reqStr("slug"), devId, row.reqStr("id"))
            )
        }

        return JSONObject().apply {
            put("ok", true)
            put("deviceId", devId)
            put("name", devName)
            put("token", rawToken)
            put("slug", venue.reqStr("slug"))
        }
    }

    fun checkTvPairingStatus(code: String): JSONObject {
        val row = driver.queryOne(
            "SELECT * FROM tv_pairing_codes WHERE code = ? ORDER BY created_at DESC LIMIT 1",
            listOf(code.trim())
        ) ?: return JSONObject().put("ok", true).put("paired", false)

        val isPaired = row.boolVal("paired", false)
        return JSONObject().apply {
            put("ok", true)
            put("paired", isPaired)
            if (isPaired) {
                put("slug", row.reqStr("venue_slug"))
                put("token", row.reqStr("raw_token"))
                put("deviceId", row.reqStr("device_id"))
                put("name", row.reqStr("device_name"))
            }
        }
    }

    fun listPlayerDevices(slug: String): JSONArray {
        val venue = getVenueBySlug(slug) ?: return JSONArray()
        val rows = driver.query(
            "SELECT id, name, created_at, last_seen_at, revoked_at FROM player_devices WHERE venue_id = ? ORDER BY created_at DESC",
            listOf(venue.reqStr("id"))
        )
        val arr = JSONArray()
        rows.forEach { r ->
            arr.put(JSONObject().apply {
                put("id", r.reqStr("id"))
                put("name", r.reqStr("name"))
                put("createdAt", r.reqStr("created_at"))
                putNullableStr("lastSeenAt", r.str("last_seen_at"))
                putNullableStr("revokedAt", r.str("revoked_at"))
                put("isOnline", r.str("revoked_at") == null)
            })
        }
        return arr
    }

    fun revokePlayerDevice(deviceId: String, nowMs: Long = System.currentTimeMillis()): Boolean {
        val nowIso = Instant.ofEpochMilli(nowMs).toString()
        driver.exec(
            "UPDATE player_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
            listOf(nowIso, deviceId.trim())
        )
        return true
    }

    // ==================== GUESTS, VOTES & CREDITS ====================

    fun joinGuest(slug: String, displayNameRaw: String, nowMs: Long = System.currentTimeMillis()): JSONObject {
        val venue = getVenueBySlug(slug) ?: throw LocalVenueException(404, "VENUE_NOT_FOUND", "Local no encontrado.")
        val venueId = venue.reqStr("id")
        val nightId = ensureOpenNight(venueId, nowMs)
        val count = driver.queryOne(
            "SELECT COUNT(*) AS cnt FROM participants WHERE night_session_id = ?",
            listOf(nightId)
        )?.intVal("cnt", 0) ?: 0
        try {
            licenseService.assertCanAddGuest(count, nowMs)
        } catch (ex: LicensePolicyException) {
            throw LocalVenueException(403, ex.code, ex.message)
        }
        val id = MachineIdProvider.newUuid()
        val token = MachineIdProvider.randomTokenHex(16)
        val name = displayNameRaw.trim().ifEmpty { "Invitado" }.take(32)
        val nowIso = Instant.ofEpochMilli(nowMs).toString()
        driver.exec(
            """
            INSERT INTO participants (id, venue_id, night_session_id, display_name, credits, token, created_at)
            VALUES (?, ?, ?, ?, 3, ?, ?)
            """.trimIndent(),
            listOf(id, venueId, nightId, name, token, nowIso)
        )
        return JSONObject().apply {
            put("ok", true)
            put("participantId", id)
            put("token", token)
            put("displayName", name)
            put("credits", 3)
        }
    }

    fun getParticipantByToken(slug: String, token: String?): Map<String, Any?>? {
        if (token.isNullOrBlank()) return null
        val venue = getVenueBySlug(slug) ?: return null
        return driver.queryOne(
            "SELECT * FROM participants WHERE venue_id = ? AND token = ? LIMIT 1",
            listOf(venue.reqStr("id"), token.trim())
        )
    }

    fun castGuestVote(slug: String, participantToken: String, itemId: String, nowMs: Long = System.currentTimeMillis()): JSONObject {
        val p = getParticipantByToken(slug, participantToken)
            ?: throw LocalVenueException(401, "INVALID_PARTICIPANT", "Ingresá tu nombre primero.")
        val participantId = p.reqStr("id")
        val credits = p.intVal("credits", 0)
        if (credits <= 0) {
            throw LocalVenueException(400, "NO_CREDITS", "No tenés créditos suficientes para votar.")
        }
        val existing = driver.queryOne(
            "SELECT id FROM votes WHERE queue_item_id = ? AND participant_id = ?",
            listOf(itemId, participantId)
        )
        if (existing != null) {
            throw LocalVenueException(409, "ALREADY_VOTED", "Ya votaste esta canción.")
        }
        val nowIso = Instant.ofEpochMilli(nowMs).toString()
        driver.withTransaction {
            driver.exec(
                "INSERT INTO votes (id, queue_item_id, participant_id, created_at) VALUES (?, ?, ?, ?)",
                listOf(MachineIdProvider.newUuid(), itemId, participantId, nowIso)
            )
            driver.exec(
                "UPDATE queue_items SET vote_count = vote_count + 1 WHERE id = ? AND status = 'queued'",
                listOf(itemId)
            )
            driver.exec(
                "UPDATE participants SET credits = credits - 1 WHERE id = ?",
                listOf(participantId)
            )
        }
        return JSONObject().put("ok", true).put("credits", credits - 1)
    }

    fun proposeGuestTrack(
        slug: String,
        participantToken: String,
        trackObj: JSONObject,
        dedication: String?,
        isKaraoke: Boolean,
        nowMs: Long = System.currentTimeMillis()
    ): JSONObject {
        val p = getParticipantByToken(slug, participantToken)
            ?: throw LocalVenueException(401, "INVALID_PARTICIPANT", "Ingresá tu nombre primero.")
        val credits = p.intVal("credits", 0)
        if (credits <= 0) {
            throw LocalVenueException(400, "NO_CREDITS", "Necesitás al menos 1 crédito para proponer una canción.")
        }
        val venueId = p.reqStr("venue_id")
        val nightId = ensureOpenNight(venueId, nowMs)
        val nowIso = Instant.ofEpochMilli(nowMs).toString()
        val trackId = upsertTrack(venueId, trackObj, nowIso)
        val itemId = MachineIdProvider.newUuid()
        driver.withTransaction {
            driver.exec(
                """
                INSERT INTO queue_items (
                  id, venue_id, night_session_id, track_id, status, vote_count, boost_score,
                  proposed_by_participant_id, guest_name, dedication, is_karaoke, created_at
                ) VALUES (?, ?, ?, ?, 'queued', 1, 0, ?, ?, ?, ?, ?)
                """.trimIndent(),
                listOf(
                    itemId, venueId, nightId, trackId,
                    p.reqStr("id"), p.reqStr("display_name"),
                    dedication?.trim()?.takeIf { it.isNotEmpty() },
                    if (isKaraoke) 1 else 0, nowIso
                )
            )
            driver.exec("UPDATE participants SET credits = credits - 1 WHERE id = ?", listOf(p.reqStr("id")))
        }
        return JSONObject().put("ok", true).put("itemId", itemId).put("credits", credits - 1)
    }

    fun generateVoteCode(slug: String, credits: Int = 5, maxUses: Int = 1, nowMs: Long = System.currentTimeMillis()): JSONObject {
        val venue = getVenueBySlug(slug) ?: throw LocalVenueException(404, "VENUE_NOT_FOUND", "Local no encontrado.")
        val chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
        val code = buildString {
            repeat(6) { append(chars[random.nextInt(chars.length)]) }
        }
        val nowIso = Instant.ofEpochMilli(nowMs).toString()
        val id = MachineIdProvider.newUuid()
        driver.exec(
            "INSERT INTO vote_codes (id, venue_id, code, credits, max_uses, uses_count, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)",
            listOf(id, venue.reqStr("id"), code, credits.coerceIn(1, 50), maxUses.coerceIn(1, 50), nowIso)
        )
        return JSONObject().apply {
            put("ok", true)
            put("id", id)
            put("code", code)
            put("credits", credits.coerceIn(1, 50))
            put("maxUses", maxUses.coerceIn(1, 50))
        }
    }

    fun listVoteCodes(slug: String): JSONArray {
        val venue = getVenueBySlug(slug) ?: return JSONArray()
        val rows = driver.query(
            "SELECT * FROM vote_codes WHERE venue_id = ? ORDER BY created_at DESC LIMIT 30",
            listOf(venue.reqStr("id"))
        )
        val arr = JSONArray()
        rows.forEach { r ->
            arr.put(JSONObject().apply {
                put("id", r.reqStr("id"))
                put("code", r.reqStr("code"))
                put("credits", r.intVal("credits", 5))
                put("maxUses", r.intVal("max_uses", 1))
                put("usesCount", r.intVal("uses_count", 0))
            })
        }
        return arr
    }

    fun redeemVoteCode(slug: String, participantToken: String, codeRaw: String): JSONObject {
        val p = getParticipantByToken(slug, participantToken)
            ?: throw LocalVenueException(401, "INVALID_PARTICIPANT", "Ingresá tu nombre primero.")
        val venueId = p.reqStr("venue_id")
        val row = driver.queryOne(
            "SELECT * FROM vote_codes WHERE venue_id = ? AND UPPER(code) = UPPER(?) LIMIT 1",
            listOf(venueId, codeRaw.trim())
        ) ?: throw LocalVenueException(404, "INVALID_CODE", "Código no encontrado.")

        val uses = row.intVal("uses_count", 0)
        val maxUses = row.intVal("max_uses", 1)
        if (uses >= maxUses) {
            throw LocalVenueException(400, "CODE_EXHAUSTED", "Este código ya fue utilizado.")
        }
        val addCredits = row.intVal("credits", 5)
        driver.withTransaction {
            driver.exec("UPDATE vote_codes SET uses_count = uses_count + 1 WHERE id = ?", listOf(row.reqStr("id")))
            driver.exec("UPDATE participants SET credits = credits + ? WHERE id = ?", listOf(addCredits, p.reqStr("id")))
        }
        val updatedCredits = p.intVal("credits", 0) + addCredits
        return JSONObject().put("ok", true).put("addedCredits", addCredits).put("credits", updatedCredits)
    }

    // ==================== EQUALIZER STATE ====================

    fun getEqConfig(): AudioEqConfig {
        val raw = driver.queryOne("SELECT value FROM local_app_kv WHERE key = 'eq_config'")?.str("value")
        return if (!raw.isNullOrBlank()) {
            try { EqConfigSanitizer.sanitize(JSONObject(raw)) } catch (_: Exception) { AudioEqConfig() }
        } else AudioEqConfig()
    }

    fun saveEqConfig(raw: JSONObject, nowMs: Long = System.currentTimeMillis()): AudioEqConfig {
        val sanitized = EqConfigSanitizer.sanitize(raw)
        driver.exec(
            "INSERT OR REPLACE INTO local_app_kv (key, value, updated_at) VALUES ('eq_config', ?, ?)",
            listOf(sanitized.toJson().toString(), Instant.ofEpochMilli(nowMs).toString())
        )
        return sanitized
    }

    // ==================== INTERNAL HELPERS ====================

    private fun upsertTrack(venueId: String, incoming: JSONObject, nowIso: String): String {
        val ytId = incoming.optString("youtubeVideoId", "").trim().takeIf { it.isNotEmpty() && it != "null" }
        val storagePath = incoming.optString("storagePath", "").trim().takeIf { it.isNotEmpty() && it != "null" }
        val title = incoming.optString("title", "Sin título").trim()
        val artist = incoming.optString("artist", "YouTube").trim().ifEmpty { "YouTube" }
        val duration = incoming.optInt("durationSeconds", 210).coerceAtLeast(10)
        val thumb = incoming.optString("thumbnailUrl", "").trim().takeIf { it.isNotEmpty() && it != "null" }
            ?: ytId?.let { "https://i.ytimg.com/vi/$it/hqdefault.jpg" }
        val dedupeKey = when {
            ytId != null -> "yt:$ytId"
            storagePath != null -> "file:$storagePath"
            else -> "custom:${title.lowercase()}:${artist.lowercase()}"
        }
        val existing = driver.queryOne(
            "SELECT id FROM tracks WHERE venue_id = ? AND dedupe_key = ? LIMIT 1",
            listOf(venueId, dedupeKey)
        )
        if (existing != null) return existing.reqStr("id")

        val trackId = MachineIdProvider.newUuid()
        driver.exec(
            """
            INSERT INTO tracks (id, venue_id, source, title, artist, duration_seconds, thumbnail_url, youtube_video_id, storage_path, dedupe_key, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """.trimIndent(),
            listOf(
                trackId,
                venueId,
                if (storagePath != null) "upload" else "youtube",
                title,
                artist,
                duration,
                thumb,
                ytId,
                storagePath,
                dedupeKey,
                nowIso
            )
        )
        return trackId
    }

    private fun activateQueueItemAsPlaying(
        venueId: String,
        nightId: String,
        trackId: String,
        incomingItemId: String,
        incoming: JSONObject,
        nowIso: String
    ): String {
        driver.exec(
            "UPDATE queue_items SET status = 'skipped', ended_at = ? WHERE night_session_id = ? AND status = 'playing'",
            listOf(nowIso, nightId)
        )
        val existingById = if (incomingItemId.length >= 20) {
            driver.queryOne("SELECT id FROM queue_items WHERE id = ? AND night_session_id = ?", listOf(incomingItemId, nightId))
        } else null
        val targetId = existingById?.str("id") ?: driver.queryOne(
            "SELECT id FROM queue_items WHERE night_session_id = ? AND track_id = ? AND status = 'queued' LIMIT 1",
            listOf(nightId, trackId)
        )?.str("id")

        if (targetId != null) {
            driver.exec(
                "UPDATE queue_items SET status = 'playing', started_at = ?, ended_at = NULL WHERE id = ?",
                listOf(nowIso, targetId)
            )
            return targetId
        }
        val createdId = MachineIdProvider.newUuid()
        driver.exec(
            """
            INSERT INTO queue_items (id, venue_id, night_session_id, track_id, status, vote_count, boost_score, guest_name, dedication, is_karaoke, created_at, started_at)
            VALUES (?, ?, ?, ?, 'playing', 0, 0, ?, ?, ?, ?, ?)
            """.trimIndent(),
            listOf(
                createdId, venueId, nightId, trackId,
                incoming.optString("guestName").takeIf { it.isNotBlank() && it != "null" },
                incoming.optString("dedication").takeIf { it.isNotBlank() && it != "null" },
                if (incoming.optBoolean("isKaraoke", false)) 1 else 0,
                nowIso, nowIso
            )
        )
        return createdId
    }

    private fun buildTrackStateObject(
        itemId: String,
        trackId: String,
        incoming: JSONObject,
        nowMs: Long,
        startPos: Double
    ): JSONObject = JSONObject().apply {
        put("itemId", itemId)
        put("trackId", trackId)
        put("title", incoming.optString("title", "Sin título"))
        put("artist", incoming.optString("artist", "YouTube"))
        put("source", incoming.optString("source", "youtube"))
        put("durationSeconds", incoming.optInt("durationSeconds", 210))
        val yt = incoming.optString("youtubeVideoId", "").takeIf { it.isNotBlank() && it != "null" }
        if (yt != null) put("youtubeVideoId", yt) else put("youtubeVideoId", JSONObject.NULL)
        val sp = incoming.optString("storagePath", "").takeIf { it.isNotBlank() && it != "null" }
        if (sp != null) put("storagePath", sp) else put("storagePath", JSONObject.NULL)
        val th = incoming.optString("thumbnailUrl", "").takeIf { it.isNotBlank() && it != "null" }
            ?: yt?.let { "https://i.ytimg.com/vi/$it/hqdefault.jpg" }
        if (th != null) put("thumbnailUrl", th) else put("thumbnailUrl", JSONObject.NULL)
        put("voteCount", incoming.optInt("voteCount", 0))
        put("isKaraoke", incoming.optBoolean("isKaraoke", false))
        put("positionSeconds", startPos.coerceAtLeast(0.0))
        put("anchorTimestampMs", nowMs)
    }

    private fun JSONObject.putNullableStr(key: String, value: String?) {
        if (!value.isNullOrBlank() && value != "null") put(key, value)
        else put(key, JSONObject.NULL)
    }
}
