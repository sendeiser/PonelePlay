package app.poneleplay.local.youtube

import app.poneleplay.local.db.SqlDriver
import app.poneleplay.local.db.longVal
import app.poneleplay.local.db.queryOne
import app.poneleplay.local.db.str
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

data class YouTubeSearchItem(
    val videoId: String,
    val title: String,
    val artist: String,
    val durationSeconds: Int,
    val thumbnailUrl: String,
    val isKaraoke: Boolean
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("youtubeVideoId", videoId)
        put("videoId", videoId)
        put("title", title)
        put("artist", artist)
        put("durationSeconds", durationSeconds)
        put("thumbnailUrl", thumbnailUrl)
        put("source", "youtube")
        put("isKaraoke", isKaraoke)
    }
}

class YouTubeSearchService(
    private val driver: SqlDriver
) {
    private val http = OkHttpClient.Builder()
        .connectTimeout(6, TimeUnit.SECONDS)
        .readTimeout(8, TimeUnit.SECONDS)
        .build()

    fun search(rawQuery: String, nowMs: Long = System.currentTimeMillis()): List<YouTubeSearchItem> {
        val q = rawQuery.trim()
        if (q.isEmpty()) return emptyList()

        val directId = extractYoutubeVideoId(q)
        if (directId != null) {
            fetchOembedMetadata(directId)?.let { return listOf(it) }
            return listOf(
                YouTubeSearchItem(
                    videoId = directId,
                    title = "YouTube ($directId)",
                    artist = "YouTube",
                    durationSeconds = 210,
                    thumbnailUrl = "https://i.ytimg.com/vi/$directId/hqdefault.jpg",
                    isKaraoke = false
                )
            )
        }

        val cacheKey = "yt_search:${q.lowercase()}"
        val cached = driver.queryOne(
            "SELECT payload, expires_at_ms FROM local_yt_cache WHERE cache_key = ?",
            listOf(cacheKey)
        )
        if (cached != null && cached.longVal("expires_at_ms", 0L) > nowMs) {
            cached.str("payload")?.let { raw ->
                try {
                    return parseCachedList(JSONArray(raw))
                } catch (_: Exception) {}
            }
        }

        val fresh = scrapeYoutubeSearch(q)
        if (fresh.isNotEmpty()) {
            val arr = JSONArray()
            fresh.forEach { arr.put(it.toJson()) }
            driver.exec(
                "INSERT OR REPLACE INTO local_yt_cache (cache_key, payload, expires_at_ms) VALUES (?, ?, ?)",
                listOf(cacheKey, arr.toString(), nowMs + 3_600_000L)
            )
        }
        return fresh
    }

    private fun parseCachedList(arr: JSONArray): List<YouTubeSearchItem> {
        val out = mutableListOf<YouTubeSearchItem>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val vid = o.optString("videoId", o.optString("youtubeVideoId", "")).trim()
            if (vid.isEmpty()) continue
            out.add(
                YouTubeSearchItem(
                    videoId = vid,
                    title = o.optString("title", "Sin título"),
                    artist = o.optString("artist", "YouTube"),
                    durationSeconds = o.optInt("durationSeconds", 210),
                    thumbnailUrl = o.optString("thumbnailUrl", "https://i.ytimg.com/vi/$vid/hqdefault.jpg"),
                    isKaraoke = o.optBoolean("isKaraoke", false)
                )
            )
        }
        return out
    }

    private fun fetchOembedMetadata(videoId: String): YouTubeSearchItem? {
        return try {
            val req = Request.Builder()
                .url("https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=$videoId&format=json")
                .header("User-Agent", CHROME_UA)
                .build()
            http.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return null
                val body = resp.body?.string() ?: return null
                val json = JSONObject(body)
                val title = json.optString("title", "YouTube ($videoId)")
                val author = json.optString("author_name", "YouTube")
                YouTubeSearchItem(
                    videoId = videoId,
                    title = title,
                    artist = author,
                    durationSeconds = 210,
                    thumbnailUrl = "https://i.ytimg.com/vi/$videoId/hqdefault.jpg",
                    isKaraoke = isKaraokeTitle(title, author)
                )
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun scrapeYoutubeSearch(query: String): List<YouTubeSearchItem> {
        return try {
            val encoded = URLEncoder.encode(query, "UTF-8")
            val req = Request.Builder()
                .url("https://www.youtube.com/results?search_query=$encoded&hl=es")
                .header("User-Agent", CHROME_UA)
                .header("Accept-Language", "es-AR,es;q=0.9,en;q=0.8")
                .build()
            http.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return emptyList()
                val html = resp.body?.string() ?: return emptyList()
                val jsonStr = extractYtInitialData(html) ?: return emptyList()
                parseYtInitialData(jsonStr)
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    private fun extractYtInitialData(html: String): String? {
        val markers = listOf("var ytInitialData = ", "window[\"ytInitialData\"] = ")
        for (marker in markers) {
            val idx = html.indexOf(marker)
            if (idx < 0) continue
            val start = html.indexOf('{', idx + marker.length)
            if (start < 0) continue
            var depth = 0
            var inString = false
            var escape = false
            for (i in start until html.length) {
                val ch = html[i]
                if (inString) {
                    if (escape) {
                        escape = false
                    } else if (ch == '\\') {
                        escape = true
                    } else if (ch == '"') {
                        inString = false
                    }
                } else {
                    if (ch == '"') inString = true
                    else if (ch == '{') depth++
                    else if (ch == '}') {
                        depth--
                        if (depth == 0) {
                            return html.substring(start, i + 1)
                        }
                    }
                }
            }
        }
        return null
    }

    private fun parseYtInitialData(jsonStr: String): List<YouTubeSearchItem> {
        val results = mutableListOf<YouTubeSearchItem>()
        val root = JSONObject(jsonStr)
        val sections = root.optJSONObject("contents")
            ?.optJSONObject("twoColumnSearchResultsRenderer")
            ?.optJSONObject("primaryContents")
            ?.optJSONObject("sectionListRenderer")
            ?.optJSONArray("contents") ?: return emptyList()

        for (s in 0 until sections.length()) {
            val itemSec = sections.optJSONObject(s)?.optJSONObject("itemSectionRenderer") ?: continue
            val items = itemSec.optJSONArray("contents") ?: continue
            for (i in 0 until items.length()) {
                val vr = items.optJSONObject(i)?.optJSONObject("videoRenderer") ?: continue
                val vid = vr.optString("videoId", "").trim()
                if (vid.isEmpty()) continue
                val titleRuns = vr.optJSONObject("title")?.optJSONArray("runs")
                val title = buildString {
                    if (titleRuns != null) {
                        for (r in 0 until titleRuns.length()) {
                            append(titleRuns.optJSONObject(r)?.optString("text", "").orEmpty())
                        }
                    }
                }.trim().ifEmpty { "Sin título" }

                val owner = vr.optJSONObject("ownerText")
                    ?.optJSONArray("runs")?.optJSONObject(0)?.optString("text")
                    ?: vr.optJSONObject("shortBylineText")
                        ?.optJSONArray("runs")?.optJSONObject(0)?.optString("text")
                    ?: "YouTube"
                val durText = vr.optJSONObject("lengthText")?.optString("simpleText")
                val durationSec = parseDurationString(durText)
                val thumbs = vr.optJSONObject("thumbnail")?.optJSONArray("thumbnails")
                val thumbUrl = thumbs?.optJSONObject((thumbs.length() - 1).coerceAtLeast(0))
                    ?.optString("url")
                    ?.takeIf { it.startsWith("http") }
                    ?: "https://i.ytimg.com/vi/$vid/hqdefault.jpg"

                results.add(
                    YouTubeSearchItem(
                        videoId = vid,
                        title = title,
                        artist = owner.trim(),
                        durationSeconds = durationSec,
                        thumbnailUrl = thumbUrl,
                        isKaraoke = isKaraokeTitle(title, owner)
                    )
                )
                if (results.size >= 15) return results
            }
        }
        return results
    }

    companion object {
        private const val CHROME_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36"
        private val VIDEO_ID_ONLY = Regex("^[A-Za-z0-9_-]{11}$")
        private val VIDEO_URL_PARAM = Regex("(?:v=|youtu\\.be/|embed/|shorts/)([A-Za-z0-9_-]{11})")

        fun extractYoutubeVideoId(input: String): String? {
            val trimmed = input.trim()
            if (VIDEO_ID_ONLY.matches(trimmed)) return trimmed
            return VIDEO_URL_PARAM.find(trimmed)?.groupValues?.getOrNull(1)
        }

        fun parseDurationString(str: String?): Int {
            if (str.isNullOrBlank()) return 210
            val parts = str.trim().split(":").mapNotNull { it.toIntOrNull() }
            return when (parts.size) {
                2 -> (parts[0] * 60 + parts[1]).coerceAtLeast(10)
                3 -> (parts[0] * 3600 + parts[1] * 60 + parts[2]).coerceAtLeast(10)
                else -> 210
            }
        }

        fun isKaraokeTitle(title: String, artist: String): Boolean {
            val hay = "$title $artist".lowercase()
            return hay.contains("karaoke") || hay.contains("instrumental con letra") || hay.contains("pista")
        }
    }
}
