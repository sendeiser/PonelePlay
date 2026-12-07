package app.poneleplay.local

import app.poneleplay.local.auth.LocalAuthService
import app.poneleplay.local.license.LocalLicenseService
import app.poneleplay.local.repo.LocalVenueRepository
import app.poneleplay.local.server.LocalHttpServer
import app.poneleplay.local.sync.LocalSyncRoomEngine
import app.poneleplay.local.youtube.YouTubeSearchService
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class LocalHttpServerIntegrationTest {
    private val client = OkHttpClient.Builder()
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(5, TimeUnit.SECONDS)
        .build()

    private fun postJson(url: String, json: JSONObject, bearer: String? = null): Pair<Int, JSONObject> {
        val builder = Request.Builder()
            .url(url)
            .post(json.toString().toRequestBody("application/json".toMediaType()))
        if (!bearer.isNullOrBlank()) {
            builder.header("Authorization", "Bearer $bearer")
        }
        client.newCall(builder.build()).execute().use { resp ->
            val body = resp.body?.string().orEmpty()
            return resp.code to JSONObject(body)
        }
    }

    private fun getJson(url: String, bearer: String? = null): Pair<Int, JSONObject> {
        val builder = Request.Builder().url(url).get()
        if (!bearer.isNullOrBlank()) {
            builder.header("Authorization", "Bearer $bearer")
        }
        client.newCall(builder.build()).execute().use { resp ->
            val body = resp.body?.string().orEmpty()
            return resp.code to JSONObject(body)
        }
    }

    @Test
    fun fullStandaloneHttpAndWebSocketLifecycleWorksEndToEnd() {
        val driver = JdbcSqliteDriver()
        val license = LocalLicenseService(driver, "c".repeat(64)).apply { ensureInitialized() }
        val auth = LocalAuthService(driver)
        val repo = LocalVenueRepository(driver, license)
        val sync = LocalSyncRoomEngine()
        val yt = YouTubeSearchService(driver)

        val server = LocalHttpServer(
            authService = auth,
            licenseService = license,
            repo = repo,
            youtubeSearch = yt,
            syncEngine = sync,
            assetLoader = { path -> "<html><body>$path</body></html>".toByteArray() }
        )

        val port = server.start(preferredPorts = emptyList(), bindPort = null)
        assertTrue(port > 0)
        val base = "http://127.0.0.1:$port"

        try {
            // 1. Runtime-info
            val (rtCode, rtJson) = getJson("$base/api/local/runtime-info")
            assertEquals(200, rtCode)
            assertTrue(rtJson.getBoolean("ok"))
            assertEquals("local", rtJson.getString("runtime"))
            assertFalse(rtJson.getBoolean("setupCompleted"))

            // 2. Owner 1-step setup
            val (setupCode, setupJson) = postJson(
                "$base/api/local/auth",
                JSONObject()
                    .put("action", "setup")
                    .put("venueName", "Bar Revlov")
                    .put("email", "admin@revlov.local")
                    .put("password", "secret123")
                    .put("staffPin", "4321")
            )
            assertEquals(200, setupCode)
            val opToken = setupJson.getString("token")
            val slug = setupJson.getJSONObject("user").getString("venueSlug")
            assertEquals("bar-revlov", slug)

            // 3. Playback enqueue + play_now + skip
            val track1 = JSONObject()
                .put("title", "Soy Favela")
                .put("artist", "La T y La M")
                .put("youtubeVideoId", "4BXIuQWhrZ8")
                .put("durationSeconds", 168)
            val track2 = JSONObject()
                .put("title", "La Villa")
                .put("artist", "Ryan Castro")
                .put("youtubeVideoId", "EochZ-iyrqQ")
                .put("durationSeconds", 202)

            assertEquals(200, postJson("$base/api/playback/command", JSONObject().put("slug", slug).put("command", "play_now").put("payload", JSONObject().put("track", track1)), opToken).first)
            assertEquals(200, postJson("$base/api/playback/command", JSONObject().put("slug", slug).put("command", "enqueue").put("payload", JSONObject().put("track", track2)), opToken).first)

            val (feedCode, feedJson) = getJson("$base/api/tv/$slug")
            assertEquals(200, feedCode)
            assertEquals("Soy Favela", feedJson.getJSONObject("nowPlaying").getString("title"))
            assertEquals(1, feedJson.getJSONArray("queue").length())
            assertTrue(feedJson.getJSONObject("syncConfig").isNull("cloudWsUrl"))

            // Auto-skip moves queue track2 into nowPlaying
            assertEquals(200, postJson("$base/api/playback/command", JSONObject().put("slug", slug).put("command", "skip")).first)
            val (_, feedAfterSkip) = getJson("$base/api/tv/$slug")
            assertEquals("La Villa", feedAfterSkip.getJSONObject("nowPlaying").getString("title"))
            assertEquals(0, feedAfterSkip.getJSONArray("queue").length())

            // 4. TV pairing & trial_7d 1-TV limit
            val (_, req1) = postJson("$base/api/tv/pair", JSONObject().put("action", "request").put("slug", slug).put("deviceName", "TV 1"))
            val pin1 = req1.getString("code")
            val (conf1Code, _) = postJson("$base/api/tv/pair", JSONObject().put("action", "confirm").put("slug", slug).put("code", pin1), opToken)
            assertEquals(200, conf1Code)
            val (_, check1) = postJson("$base/api/tv/pair", JSONObject().put("action", "check").put("code", pin1))
            assertTrue(check1.getBoolean("paired"))

            val (_, req2) = postJson("$base/api/tv/pair", JSONObject().put("action", "request").put("slug", slug).put("deviceName", "TV 2"))
            val (conf2Code, conf2Err) = postJson("$base/api/tv/pair", JSONObject().put("action", "confirm").put("slug", slug).put("code", req2.getString("code")), opToken)
            assertEquals(403, conf2Code)
            assertEquals("LICENSE_LIMIT_TV", conf2Err.getString("code"))

            // 5. Guest join, propose & vote code redeem
            val (_, guestRes) = postJson("$base/api/guest/$slug/join", JSONObject().put("displayName", "Tincho"))
            val gToken = guestRes.getString("token")
            assertEquals(3, guestRes.getInt("credits"))
            val (_, propRes) = postJson(
                "$base/api/guest/$slug/propose",
                JSONObject().put("token", gToken).put("track", track1).put("dedication", "Para la mesa 4")
            )
            assertEquals(2, propRes.getInt("credits"))

            // 6. EQ endpoint enforces +6 dB cap without disclaimer, allows +12 dB once accepted
            val (_, eqBlocked) = postJson("$base/api/local/eq", JSONObject().put("enabled", true).put("preampDb", 12).put("boostDisclaimerAccepted", false), opToken)
            assertEquals(6.0, eqBlocked.getJSONObject("eq").getDouble("preampDb"), 0.01)

            val (_, eqAllowed) = postJson("$base/api/local/eq", JSONObject().put("enabled", true).put("preampDb", 12).put("boostDisclaimerAccepted", true), opToken)
            assertEquals(12.0, eqAllowed.getJSONObject("eq").getDouble("preampDb"), 0.01)

            // 7. WebSocket sync receives room:snapshot + sync:anchor
            val snapshotLatch = CountDownLatch(1)
            val wsReq = Request.Builder().url("ws://127.0.0.1:$port/ws/$slug?role=tv&clientId=tv-it-1").build()
            var receivedSnapshotTitle = ""
            val ws = client.newWebSocket(wsReq, object : WebSocketListener() {
                override fun onMessage(webSocket: WebSocket, text: String) {
                    val m = JSONObject(text)
                    if (m.optString("type") == "room:snapshot") {
                        receivedSnapshotTitle = m.getJSONObject("snapshot").getJSONObject("anchor").getJSONObject("track").getString("title")
                        snapshotLatch.countDown()
                    }
                }
            })
            assertTrue(snapshotLatch.await(5, TimeUnit.SECONDS))
            assertEquals("La Villa", receivedSnapshotTitle)
            ws.close(1000, "done")
        } finally {
            server.stop()
            driver.close()
        }
    }

    @Test
    fun mobileHostPlatformAndPresenceCountTrackingWork() {
        val driver = JdbcSqliteDriver()
        val license = LocalLicenseService(driver, "d".repeat(64)).apply { ensureInitialized() }
        val auth = LocalAuthService(driver)
        val repo = LocalVenueRepository(driver, license)
        val presenceCount = java.util.concurrent.atomic.AtomicInteger(0)
        val presenceLatch = CountDownLatch(2)
        val sync = LocalSyncRoomEngine(onPresenceChanged = {
            presenceCount.incrementAndGet()
            presenceLatch.countDown()
        })
        val yt = YouTubeSearchService(driver)

        val server = LocalHttpServer(
            authService = auth,
            licenseService = license,
            repo = repo,
            youtubeSearch = yt,
            syncEngine = sync,
            assetLoader = { path -> "<html><body>$path</body></html>".toByteArray() },
            hostPlatform = "android-mobile"
        )

        val port = server.start(preferredPorts = emptyList(), bindPort = null)
        assertTrue(port > 0)
        val base = "http://127.0.0.1:$port"

        try {
            val (setupCode, setupRes) = postJson(
                "$base/api/local/auth",
                JSONObject()
                    .put("action", "setup")
                    .put("venueName", "Bar Mobile")
                    .put("email", "mobile@local.com")
                    .put("password", "secret1234")
            )
            assertEquals(200, setupCode)
            val slug = setupRes.getJSONObject("user").getString("venueSlug")

            val (infoCode, infoJson) = getJson("$base/api/local/runtime-info")
            assertEquals(200, infoCode)
            assertEquals("android-mobile", infoJson.getString("platform"))

            val joinLatch = CountDownLatch(2)
            val listener = object : WebSocketListener() {
                override fun onMessage(webSocket: WebSocket, text: String) {
                    val m = JSONObject(text)
                    if (m.optString("type") == "room:snapshot") {
                        joinLatch.countDown()
                    }
                }
            }
            val tvWs = client.newWebSocket(
                Request.Builder().url("ws://127.0.0.1:$port/ws/$slug?role=tv&clientId=tv-mob-1").build(),
                listener
            )
            val guestWs = client.newWebSocket(
                Request.Builder().url("ws://127.0.0.1:$port/ws/$slug?role=guest&clientId=guest-mob-1").build(),
                listener
            )
            assertTrue(joinLatch.await(5, TimeUnit.SECONDS))
            assertTrue(presenceLatch.await(5, TimeUnit.SECONDS))
            assertTrue(presenceCount.get() >= 2)
            val (tvs, guests) = sync.getTotalConnectedCounts()
            assertEquals(1, tvs)
            assertEquals(1, guests)
            tvWs.close(1000, "done")
            guestWs.close(1000, "done")
        } finally {
            server.stop()
            driver.close()
        }
    }

    @Test
    fun partyModeDuelRouletteSkipVoteAndDedicationWorkEndToEnd() {
        val driver = JdbcSqliteDriver()
        val license = LocalLicenseService(driver, "e".repeat(64)).apply { ensureInitialized() }
        val auth = LocalAuthService(driver)
        val repo = LocalVenueRepository(driver, license)
        val sync = LocalSyncRoomEngine()
        val yt = YouTubeSearchService(driver)

        val server = LocalHttpServer(
            authService = auth,
            licenseService = license,
            repo = repo,
            youtubeSearch = yt,
            syncEngine = sync,
            assetLoader = { path -> "<html><body>$path</body></html>".toByteArray() }
        )

        val port = server.start(preferredPorts = emptyList(), bindPort = null)
        assertTrue(port > 0)
        val base = "http://127.0.0.1:$port"

        try {
            val (setupCode, setupRes) = postJson(
                "$base/api/local/auth",
                JSONObject()
                    .put("action", "setup")
                    .put("venueName", "Fiesta Salon")
                    .put("email", "fiesta@local.com")
                    .put("password", "secret1234")
            )
            assertEquals(200, setupCode)
            val opToken = setupRes.getString("token")
            val slug = setupRes.getJSONObject("user").getString("venueSlug")

            // 1. TV version endpoint responds locally with v19
            val (verCode, verJson) = getJson("$base/api/tv/version")
            assertEquals(200, verCode)
            assertEquals(20, verJson.getInt("versionCode"))

            // 2. Switch to Party Mode with 1-vote skip threshold
            val (cfgCode, cfgJson) = postJson(
                "$base/api/panel/party/$slug/config",
                JSONObject()
                    .put("venueType", "party")
                    .put("partyMode", "hybrid_turbo")
                    .put("votesPerGuest", 0)
                    .put("skipVoteEnabled", true)
                    .put("skipVotesThreshold", 1),
                opToken
            )
            assertEquals(200, cfgCode)
            assertEquals("party", cfgJson.getJSONObject("partyConfig").getString("venueType"))

            // 3. Play track1 + queue track2 & track3
            val track1 = JSONObject().put("title", "Tema 1").put("artist", "Artista 1").put("youtubeVideoId", "aaa11122233")
            val track2 = JSONObject().put("title", "Tema 2").put("artist", "Artista 2").put("youtubeVideoId", "bbb11122233")
            val track3 = JSONObject().put("title", "Tema 3").put("artist", "Artista 3").put("youtubeVideoId", "ccc11122233")
            assertEquals(200, postJson("$base/api/playback/command", JSONObject().put("slug", slug).put("command", "play_now").put("payload", JSONObject().put("track", track1)), opToken).first)
            assertEquals(200, postJson("$base/api/playback/command", JSONObject().put("slug", slug).put("command", "enqueue").put("payload", JSONObject().put("track", track2)), opToken).first)
            assertEquals(200, postJson("$base/api/playback/command", JSONObject().put("slug", slug).put("command", "enqueue").put("payload", JSONObject().put("track", track3)), opToken).first)

            // 4. Guest join, launch duel, vote A, resolve duel
            val (_, guestRes) = postJson("$base/api/guest/$slug/join", JSONObject().put("displayName", "Santi"))
            val gToken = guestRes.getString("token")

            val (duelLaunchCode, _) = postJson("$base/api/panel/party/$slug/duel", JSONObject().put("durationSeconds", 30), opToken)
            assertEquals(200, duelLaunchCode)
            val (duelVoteCode, duelVoteJson) = postJson("$base/api/guest/$slug/duel-vote", JSONObject().put("token", gToken).put("choice", "A"))
            assertEquals(200, duelVoteCode)
            assertEquals(1, duelVoteJson.getJSONObject("activeDuel").getInt("votesA"))

            val (resDuelCode, resDuelJson) = postJson("$base/api/panel/party/$slug/duel", JSONObject().put("action", "resolve"), opToken)
            assertEquals(200, resDuelCode)
            assertEquals("Tema 2", resDuelJson.getJSONObject("winner").getString("title"))

            // 5. Roulette + live dedication appear in TV feed
            assertEquals(200, postJson("$base/api/panel/party/$slug/roulette", JSONObject(), opToken).first)
            assertEquals(200, postJson("$base/api/panel/party/$slug/dedication", JSONObject().put("guestName", "DJ").put("message", "Feliz Cumple!").put("style", "gold"), opToken).first)

            val (_, feedMid) = getJson("$base/api/tv/$slug")
            assertTrue(!feedMid.isNull("activeRoulette"))
            assertEquals("Feliz Cumple!", feedMid.getJSONObject("liveDedication").getString("message"))

            // 6. Guest vote-to-skip with threshold=1 auto-skips Tema 1 -> Tema 2
            val (skipCode, skipJson) = postJson("$base/api/guest/$slug/skip-vote", JSONObject().put("token", gToken))
            assertEquals(200, skipCode)
            assertTrue(skipJson.getBoolean("passed"))

            val (_, feedAfter) = getJson("$base/api/tv/$slug")
            assertEquals("Tema 2", feedAfter.getJSONObject("nowPlaying").getString("title"))
            assertTrue(feedAfter.isNull("activeSkipVote"))
        } finally {
            server.stop()
            driver.close()
        }
    }

    @Test
    fun guestAutoJoinPreColaPromotionMyVoteAndActivityMetadataWork() {
        val driver = JdbcSqliteDriver()
        val license = LocalLicenseService(driver, "f".repeat(64)).apply { ensureInitialized() }
        val auth = LocalAuthService(driver)
        val repo = LocalVenueRepository(driver, license)
        val sync = LocalSyncRoomEngine()
        val yt = YouTubeSearchService(driver)

        val server = LocalHttpServer(
            authService = auth,
            licenseService = license,
            repo = repo,
            youtubeSearch = yt,
            syncEngine = sync,
            assetLoader = { path -> "<html><body>$path</body></html>".toByteArray() }
        )

        val port = server.start(preferredPorts = emptyList(), bindPort = null)
        assertTrue(port > 0)
        val base = "http://127.0.0.1:$port"

        try {
            val (setupCode, setupRes) = postJson(
                "$base/api/local/auth",
                JSONObject()
                    .put("action", "setup")
                    .put("venueName", "Bar PreCola")
                    .put("email", "precola@local.com")
                    .put("password", "secret1234")
            )
            assertEquals(200, setupCode)
            val opToken = setupRes.getString("token")
            val slug = setupRes.getJSONObject("user").getString("venueSlug")

            // Party Democratic with minVotesToQueue = 2
            assertEquals(
                200,
                postJson(
                    "$base/api/panel/party/$slug/config",
                    JSONObject()
                        .put("venueType", "party")
                        .put("partyMode", "democratic")
                        .put("votesPerGuest", 5)
                        .put("minVotesToQueue", 2),
                    opToken
                ).first
            )

            // 1. Auto-join with empty displayName -> defaults to "Invitado"
            val (joinCode, joinJson) = postJson("$base/api/guest/$slug/join", JSONObject().put("displayName", ""))
            assertEquals(200, joinCode)
            val g1Token = joinJson.getString("token")
            val g1Id = joinJson.getString("participantId")
            assertEquals("Invitado", joinJson.getString("displayName"))

            // 2. Re-join with existing token updates displayName without creating a new participant
            val (rejoinCode, rejoinJson) = postJson(
                "$base/api/guest/$slug/join",
                JSONObject().put("token", g1Token).put("displayName", "Franco Mesa 4")
            )
            assertEquals(200, rejoinCode)
            assertEquals(g1Id, rejoinJson.getString("participantId"))
            assertEquals("Franco Mesa 4", rejoinJson.getString("displayName"))

            // 3. Guest 1 proposes a song -> starts in proposals (Pre-Cola) with voteCount=1, myVote=true
            val trackA = JSONObject().put("title", "De Musica Ligera").put("artist", "Soda Stereo").put("youtubeVideoId", "soda1234567")
            val (propCode, propRes) = postJson(
                "$base/api/guest/$slug/propose",
                JSONObject().put("token", g1Token).put("track", trackA).put("guestName", "Franco Mesa 4")
            )
            assertEquals(200, propCode)
            val itemId = propRes.getString("itemId")

            val (gFeed1Code, gFeed1) = getJson("$base/api/guest/$slug?token=$g1Token")
            assertEquals(200, gFeed1Code)
            assertEquals(2, gFeed1.getInt("effectiveThreshold"))
            assertEquals(0, gFeed1.getJSONArray("queue").length())
            assertEquals(1, gFeed1.getJSONArray("proposals").length())
            val propObj = gFeed1.getJSONArray("proposals").getJSONObject(0)
            assertEquals(itemId, propObj.getString("id"))
            assertTrue(propObj.getBoolean("myVote"))
            assertEquals(1, gFeed1.getJSONObject("participant").getInt("proposalsUsed"))

            // 4. Guest 2 votes on the Pre-Cola track -> graduates to active queue ("En Salon")
            val (_, g2Join) = postJson("$base/api/guest/$slug/join", JSONObject().put("displayName", "Sofi"))
            val g2Token = g2Join.getString("token")
            val (voteCode, voteJson) = postJson(
                "$base/api/guest/$slug/vote",
                JSONObject().put("token", g2Token).put("itemId", itemId)
            )
            assertEquals(200, voteCode)
            assertEquals(2, voteJson.getInt("voteCount"))

            val (_, gFeedAfter) = getJson("$base/api/guest/$slug?token=$g2Token")
            assertEquals(1, gFeedAfter.getJSONArray("queue").length())
            assertEquals(0, gFeedAfter.getJSONArray("proposals").length())
            assertTrue(gFeedAfter.getJSONArray("queue").getJSONObject(0).getBoolean("myVote"))
        } finally {
            server.stop()
            driver.close()
        }
    }

    @Test
    fun loopbackRequestResolvesLanIpClientUrlAndSettingsAndPlaybackControlsWork() {
        val driver = JdbcSqliteDriver()
        val license = LocalLicenseService(driver, "9".repeat(64)).apply { ensureInitialized() }
        val auth = LocalAuthService(driver)
        val repo = LocalVenueRepository(driver, license)
        val sync = LocalSyncRoomEngine()
        val yt = YouTubeSearchService(driver)

        val server = LocalHttpServer(
            authService = auth,
            licenseService = license,
            repo = repo,
            youtubeSearch = yt,
            syncEngine = sync,
            assetLoader = { path -> "<html><body>$path</body></html>".toByteArray() },
            lanIpProvider = { "192.168.100.25" }
        )

        val port = server.start(preferredPorts = emptyList(), bindPort = null)
        assertTrue(port > 0)
        val base = "http://127.0.0.1:$port"

        try {
            val (_, setupRes) = postJson(
                "$base/api/local/auth",
                JSONObject()
                    .put("action", "setup")
                    .put("venueName", "Bar Test Loopback")
                    .put("email", "loop@local.com")
                    .put("password", "secret1234")
                    .put("staffPin", "1234")
            )
            val opToken = setupRes.getString("token")
            val slug = setupRes.getJSONObject("user").getString("venueSlug")

            // 1. Calling via 127.0.0.1 resolves clientUrl with LAN IP 192.168.100.25 (never 127.0.0.1)
            val (feedCode, feedJson) = getJson("$base/api/tv/$slug")
            assertEquals(200, feedCode)
            assertEquals("http://192.168.100.25:$port/p/$slug", feedJson.getString("clientUrl"))

            // 2. Play track + test seek, seek_delta, restart & /api/local/live-playback
            val trk = JSONObject().put("title", "Persiana Americana").put("artist", "Soda Stereo").put("youtubeVideoId", "soda9999999").put("durationSeconds", 260)
            assertEquals(200, postJson("$base/api/playback/command", JSONObject().put("slug", slug).put("command", "play_now").put("payload", JSONObject().put("track", trk)), opToken).first)
            assertEquals(200, postJson("$base/api/playback/command", JSONObject().put("slug", slug).put("command", "seek").put("payload", JSONObject().put("seconds", 50)), opToken).first)
            assertEquals(200, postJson("$base/api/playback/command", JSONObject().put("slug", slug).put("command", "seek_delta").put("payload", JSONObject().put("deltaSeconds", 10)), opToken).first)

            val (lpCode, lpJson) = getJson("$base/api/local/live-playback")
            assertEquals(200, lpCode)
            assertTrue(lpJson.getBoolean("setupCompleted"))
            assertEquals("Persiana Americana", lpJson.getJSONObject("nowPlaying").getString("title"))
            assertTrue(lpJson.getJSONObject("playback").getDouble("positionSeconds") >= 59.0)

            assertEquals(200, postJson("$base/api/playback/command", JSONObject().put("slug", slug).put("command", "restart"), opToken).first)
            val (_, lpAfterRestart) = getJson("$base/api/local/live-playback")
            assertTrue(lpAfterRestart.getJSONObject("playback").getDouble("positionSeconds") < 5.0)

            // 3. Complete Settings update (name, joinMessage, maxProposalsPerParticipant, staffPin)
            val (setCode, setJson) = postJson(
                "$base/api/panel/settings/$slug",
                JSONObject()
                    .put("venueName", "Bar Actualizado")
                    .put("staffPin", "5678")
                    .put("settings", JSONObject().put("joinMessage", "Hola VIP").put("maxProposalsPerParticipant", 9)),
                opToken
            )
            assertEquals(200, setCode)
            assertEquals("Bar Actualizado", setJson.getJSONObject("venue").getString("name"))
            assertEquals("Hola VIP", setJson.getJSONObject("venue").getString("joinMessage"))
            assertEquals(9, setJson.getJSONObject("settings").getInt("maxProposalsPerParticipant"))

            // Verify new Staff PIN works
            val (pinLoginCode, _) = postJson("$base/api/local/auth", JSONObject().put("action", "login_staff").put("pin", "5678"))
            assertEquals(200, pinLoginCode)
        } finally {
            server.stop()
            driver.close()
        }
    }

    @Test
    fun proposalQueueModesDirectVotesAndManualWorkInBarAndParty() {
        val driver = JdbcSqliteDriver()
        val license = LocalLicenseService(driver, "e".repeat(64)).apply { ensureInitialized() }
        val auth = LocalAuthService(driver)
        val repo = LocalVenueRepository(driver, license)
        val sync = LocalSyncRoomEngine()
        val yt = YouTubeSearchService(driver)

        val server = LocalHttpServer(
            authService = auth,
            licenseService = license,
            repo = repo,
            youtubeSearch = yt,
            syncEngine = sync,
            assetLoader = { path -> "<html><body>$path</body></html>".toByteArray() }
        )

        val port = server.start(preferredPorts = emptyList(), bindPort = null)
        assertTrue(port > 0)
        val base = "http://127.0.0.1:$port"

        try {
            val (_, setupRes) = postJson(
                "$base/api/local/auth",
                JSONObject()
                    .put("action", "setup")
                    .put("venueName", "Bar Control Pedidos")
                    .put("email", "modes@local.com")
                    .put("password", "secret1234")
            )
            val opToken = setupRes.getString("token")
            val slug = setupRes.getJSONObject("user").getString("venueSlug")

            val g1Token = postJson("$base/api/guest/$slug/join", JSONObject().put("displayName", "G1")).second.getString("token")
            val g2Token = postJson("$base/api/guest/$slug/join", JSONObject().put("displayName", "G2")).second.getString("token")
            val g3Token = postJson("$base/api/guest/$slug/join", JSONObject().put("displayName", "G3")).second.getString("token")

            // 1. Party + direct -> enters main queue immediately
            assertEquals(
                200,
                postJson(
                    "$base/api/panel/party/$slug/config",
                    JSONObject().put("venueType", "party").put("votesPerGuest", 0).put("proposalQueueMode", "direct"),
                    opToken
                ).first
            )
            val track1 = JSONObject().put("title", "Directo Hit").put("artist", "Artist").put("youtubeVideoId", "dir11111111")
            val (p1Code, p1Res) = postJson("$base/api/guest/$slug/propose", JSONObject().put("token", g1Token).put("track", track1))
            assertEquals(200, p1Code)
            assertEquals("queued", p1Res.getString("status"))
            val (_, feed1) = getJson("$base/api/guest/$slug?token=$g1Token")
            assertEquals("direct", feed1.getString("proposalQueueMode"))
            assertEquals(1, feed1.getJSONArray("queue").length())
            assertEquals(0, feed1.getJSONArray("proposals").length())

            // Clear queue before next test
            assertEquals(200, postJson("$base/api/panel/queue/action", JSONObject().put("slug", slug).put("action", "clear_queue").put("itemId", ""), opToken).first)

            // 2. Party + votes (minVotesToQueue = 3) -> stays in proposals until 3 votes, skip does NOT play ungraduated proposal
            assertEquals(
                200,
                postJson(
                    "$base/api/panel/party/$slug/config",
                    JSONObject().put("proposalQueueMode", "votes").put("minVotesToQueue", 3),
                    opToken
                ).first
            )
            val track2 = JSONObject().put("title", "PreCola Track").put("artist", "Artist").put("youtubeVideoId", "pre22222222")
            val (p2Code, p2Res) = postJson("$base/api/guest/$slug/propose", JSONObject().put("token", g1Token).put("track", track2))
            assertEquals(200, p2Code)
            assertEquals("proposed", p2Res.getString("status"))
            val item2 = p2Res.getString("itemId")

            // Skip while no graduated item in queue must leave nowPlaying null (critical invariant)
            assertEquals(200, postJson("$base/api/playback/command", JSONObject().put("slug", slug).put("command", "skip"), opToken).first)
            val (_, feedPre) = getJson("$base/api/guest/$slug?token=$g1Token")
            assertTrue(feedPre.isNull("nowPlaying"))
            assertEquals(0, feedPre.getJSONArray("queue").length())
            assertEquals(1, feedPre.getJSONArray("proposals").length())

            // 2nd vote -> still proposed (2/3)
            val (_, v2) = postJson("$base/api/guest/$slug/vote", JSONObject().put("token", g2Token).put("itemId", item2))
            assertEquals(2, v2.getInt("voteCount"))
            assertEquals("proposed", v2.getString("status"))
            assertEquals(false, v2.getBoolean("promotedToQueue"))

            // 3rd vote -> graduates to queued (3/3)
            val (_, v3) = postJson("$base/api/guest/$slug/vote", JSONObject().put("token", g3Token).put("itemId", item2))
            assertEquals(3, v3.getInt("voteCount"))
            assertEquals("queued", v3.getString("status"))
            assertTrue(v3.getBoolean("promotedToQueue"))

            // 3. Bar mode with custom minVotesToQueue = 2 (no longer hardcoded to 5)
            assertEquals(
                200,
                postJson(
                    "$base/api/panel/party/$slug/config",
                    JSONObject().put("venueType", "bar").put("proposalQueueMode", "votes").put("minVotesToQueue", 2),
                    opToken
                ).first
            )
            val (_, barFeed) = getJson("$base/api/guest/$slug?token=$g1Token")
            assertEquals("bar", barFeed.getJSONObject("partyConfig").getString("venueType"))
            assertEquals(2, barFeed.getInt("effectiveThreshold"))

            // 4. Manual mode -> votes increment count but never auto-promote; Cabina approve promotes cleanly
            assertEquals(
                200,
                postJson(
                    "$base/api/panel/party/$slug/config",
                    JSONObject().put("venueType", "party").put("votesPerGuest", 0).put("proposalQueueMode", "manual"),
                    opToken
                ).first
            )
            val track3 = JSONObject().put("title", "Manual Approval").put("artist", "Artist").put("youtubeVideoId", "man33333333")
            val (_, p3Res) = postJson("$base/api/guest/$slug/propose", JSONObject().put("token", g1Token).put("track", track3))
            val item3 = p3Res.getString("itemId")
            assertEquals("proposed", p3Res.getString("status"))

            val (_, mv2) = postJson("$base/api/guest/$slug/vote", JSONObject().put("token", g2Token).put("itemId", item3))
            val (_, mv3) = postJson("$base/api/guest/$slug/vote", JSONObject().put("token", g3Token).put("itemId", item3))
            assertEquals("proposed", mv2.getString("status"))
            assertEquals("proposed", mv3.getString("status"))
            assertEquals(false, mv3.getBoolean("promotedToQueue"))
            assertEquals(3, mv3.getInt("voteCount"))

            // Cabina approves item3 -> enters queue preserving its 3 votes
            assertEquals(
                200,
                postJson(
                    "$base/api/panel/queue/action",
                    JSONObject().put("slug", slug).put("action", "approve").put("itemId", item3),
                    opToken
                ).first
            )
            val (_, afterApproveFeed) = getJson("$base/api/guest/$slug?token=$g1Token")
            assertEquals(0, afterApproveFeed.getJSONArray("proposals").length())
            val qArr = afterApproveFeed.getJSONArray("queue")
            assertTrue((0 until qArr.length()).any { i ->
                val obj = qArr.getJSONObject(i)
                obj.getString("id") == item3 && obj.getInt("voteCount") == 3
            })
        } finally {
            server.stop()
            driver.close()
        }
    }
}
