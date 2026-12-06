package app.poneleplay.mobile

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

data class MobileLivePlaybackState(
    val setupCompleted: Boolean = false,
    val venueSlug: String = "",
    val venueName: String = "",
    val isOpen: Boolean = false,
    val trackTitle: String? = null,
    val trackArtist: String? = null,
    val isPaused: Boolean = false,
    val volume: Int = 85,
    val tvMuted: Boolean = false,
    val karaokeMode: Boolean = false,
    val positionSeconds: Double = 0.0,
    val durationSeconds: Int = 210,
    val queueCount: Int = 0,
    val venueType: String = "bar"
)

object MobilePlaybackClient {

    suspend fun fetchLivePlayback(port: Int): MobileLivePlaybackState? = withContext(Dispatchers.IO) {
        try {
            val url = URL("http://127.0.0.1:$port/api/local/live-playback")
            val conn = (url.openConnection() as HttpURLConnection).apply {
                connectTimeout = 2500
                readTimeout = 2500
                requestMethod = "GET"
            }
            if (conn.responseCode !in 200..299) {
                conn.disconnect()
                return@withContext null
            }
            val text = conn.inputStream.bufferedReader().use { it.readText() }
            conn.disconnect()
            val j = JSONObject(text)
            if (!j.optBoolean("setupCompleted", false)) {
                return@withContext MobileLivePlaybackState(setupCompleted = false)
            }
            val np = j.optJSONObject("nowPlaying")
            val pb = j.optJSONObject("playback") ?: JSONObject()
            val pCfg = j.optJSONObject("partyConfig") ?: JSONObject()
            MobileLivePlaybackState(
                setupCompleted = true,
                venueSlug = j.optString("venueSlug", ""),
                venueName = j.optString("venueName", ""),
                isOpen = j.optBoolean("isOpen", false),
                trackTitle = np?.optString("title", "")?.takeIf { it.isNotBlank() && it != "null" },
                trackArtist = np?.optString("artist", "")?.takeIf { it.isNotBlank() && it != "null" },
                isPaused = pb.optBoolean("isPaused", false),
                volume = pb.optInt("volume", 85).coerceIn(0, 100),
                tvMuted = pb.optBoolean("tvMuted", false),
                karaokeMode = pb.optBoolean("karaokeMode", false),
                positionSeconds = pb.optDouble("positionSeconds", 0.0).coerceAtLeast(0.0),
                durationSeconds = np?.optInt("durationSeconds", 210)?.coerceAtLeast(1) ?: 210,
                queueCount = j.optInt("queueCount", 0),
                venueType = pCfg.optString("venueType", "bar")
            )
        } catch (_: Throwable) {
            null
        }
    }

    suspend fun sendCommand(
        port: Int,
        slug: String,
        command: String,
        payload: JSONObject = JSONObject()
    ): Boolean = withContext(Dispatchers.IO) {
        if (slug.isBlank()) return@withContext false
        try {
            val url = URL("http://127.0.0.1:$port/api/playback/command")
            val conn = (url.openConnection() as HttpURLConnection).apply {
                connectTimeout = 2500
                readTimeout = 2500
                requestMethod = "POST"
                doOutput = true
                setRequestProperty("Content-Type", "application/json")
            }
            val body = JSONObject()
                .put("slug", slug)
                .put("command", command)
                .put("payload", payload)
                .toString()
            conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            val code = conn.responseCode
            conn.disconnect()
            code in 200..299
        } catch (_: Throwable) {
            false
        }
    }
}
