package app.poneleplay.local.server

import app.poneleplay.local.audio.AudioEqConfig
import app.poneleplay.local.auth.LocalAuthException
import app.poneleplay.local.auth.LocalAuthService
import app.poneleplay.local.auth.LocalSession
import app.poneleplay.local.license.LicensePolicyException
import app.poneleplay.local.license.LocalLicenseService
import app.poneleplay.local.license.MachineIdProvider
import app.poneleplay.local.network.LanNetworkHelper
import app.poneleplay.local.repo.LocalVenueException
import app.poneleplay.local.repo.LocalVenueRepository
import app.poneleplay.local.sync.LocalSyncRoomEngine
import app.poneleplay.local.sync.SyncRoomClient
import app.poneleplay.local.youtube.YouTubeSearchService
import io.ktor.http.ContentType
import io.ktor.http.Cookie
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.application.install
import io.ktor.server.cio.CIO
import io.ktor.server.engine.EmbeddedServer
import io.ktor.server.engine.embeddedServer
import io.ktor.server.plugins.cors.routing.CORS
import io.ktor.server.request.host
import io.ktor.server.request.receiveText
import io.ktor.server.response.respondRedirect
import io.ktor.server.response.respondText
import io.ktor.server.routing.delete
import io.ktor.server.routing.get
import io.ktor.server.routing.post
import io.ktor.server.routing.routing
import io.ktor.server.websocket.WebSockets
import io.ktor.server.websocket.webSocket
import io.ktor.websocket.Frame
import io.ktor.websocket.readText
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.net.ServerSocket

class LocalHttpServer(
    private val authService: LocalAuthService,
    private val licenseService: LocalLicenseService,
    private val repo: LocalVenueRepository,
    private val youtubeSearch: YouTubeSearchService,
    private val syncEngine: LocalSyncRoomEngine,
    private val assetLoader: (String) -> ByteArray?,
    private val onEqChanged: (AudioEqConfig) -> Unit = {},
    private val onServerEvent: () -> Unit = {},
    private val appVersion: String = "3.5.5",
    private val hostPlatform: String = "android-tv",
    private val lanIpProvider: () -> String = { LanNetworkHelper.detectPreferredLanIp() }
) {
    private var engine: EmbeddedServer<*, *>? = null
    @Volatile var boundPort: Int = 3000
        private set

    fun start(preferredPorts: List<Int> = (3000..3010).toList(), bindPort: Int? = null): Int {
        val port = bindPort?.takeIf { it > 0 } ?: findAvailablePort(preferredPorts)
        boundPort = port

        val srv = embeddedServer(CIO, port = port, host = "0.0.0.0") {
            install(CORS) {
                anyHost()
                allowMethod(HttpMethod.Get)
                allowMethod(HttpMethod.Post)
                allowMethod(HttpMethod.Delete)
                allowHeader(HttpHeaders.ContentType)
                allowHeader(HttpHeaders.Authorization)
                allowCredentials = true
            }
            install(WebSockets) {
                pingPeriodMillis = 20_000L
                timeoutMillis = 30_000L
                maxFrameSize = 1_048_576L
            }

            routing {
                get("/") {
                    call.respondRedirect("/panel")
                }

                get("/health") {
                    call.respondJson(
                        JSONObject()
                            .put("ok", true)
                            .put("runtime", "local")
                            .put("mode", "local")
                            .put("version", appVersion)
                            .put("port", boundPort)
                    )
                }

                get("/api/tv/version") {
                    call.respondJson(
                        JSONObject()
                            .put("ok", true)
                            .put("versionCode", 21)
                            .put("versionName", "3.5.5")
                            .put("apkUrl", "https://poneleplay.netlify.app/tv.apk")
                            .put("releaseNotes", "Android TV v3.5.5: corrige actualizador in-app (fallback cloud directo, redirecciones e integridad APK) + control configurable de cola.")
                            .put("mandatory", false)
                    )
                }

                get("/panel") {
                    serveHtmlAsset(call, "www/panel.html")
                }
                get("/panel/login") {
                    serveHtmlAsset(call, "www/panel.html")
                }
                get("/panel/{slug}") {
                    serveHtmlAsset(call, "www/panel.html")
                }
                get("/p/{slug}") {
                    serveHtmlAsset(call, "www/guest.html")
                }

                get("/api/local/runtime-info") {
                    val lanIp = lanIpProvider()
                    val venue = authService.getPrimaryVenueInfo()
                    val lic = licenseService.getStatus()
                    call.respondJson(JSONObject().apply {
                        put("ok", true)
                        put("runtime", "local")
                        put("mode", "local")
                        put("platform", hostPlatform)
                        put("version", appVersion)
                        put("port", boundPort)
                        put("lanIp", lanIp)
                        put("lanUrl", "http://$lanIp:$boundPort")
                        put("setupCompleted", authService.isSetupCompleted())
                        put("machineId", licenseService.machineId)
                        put("license", lic.toJson())
                        if (venue != null) {
                            put("venueSlug", venue.first)
                            put("venueName", venue.second)
                        } else {
                            put("venueSlug", JSONObject.NULL)
                            put("venueName", JSONObject.NULL)
                        }
                    })
                }

                get("/api/local/live-playback") {
                    val isLoopback = LanNetworkHelper.isLoopbackHost(call.request.local.remoteHost)
                    if (!isLoopback && resolveSession(call) == null) {
                        call.respondError(401, "UNAUTHORIZED", "Sesión de cabina requerida.")
                        return@get
                    }
                    val venue = authService.getPrimaryVenueInfo()
                    if (!authService.isSetupCompleted() || venue == null) {
                        call.respondJson(JSONObject().put("ok", true).put("setupCompleted", false))
                        return@get
                    }
                    val slug = venue.first
                    val feed = repo.buildTvFeedJson(slug, requestBaseUrl(call), boundPort)
                    call.respondJson(JSONObject().apply {
                        put("ok", true)
                        put("setupCompleted", true)
                        put("venueSlug", slug)
                        put("venueName", venue.second)
                        put("isOpen", feed.optBoolean("isOpen", true))
                        put("nowPlaying", feed.opt("nowPlaying") ?: JSONObject.NULL)
                        put("playback", feed.optJSONObject("playback") ?: JSONObject())
                        put("queueCount", feed.optJSONArray("queue")?.length() ?: 0)
                        put("proposalsCount", feed.optJSONArray("proposals")?.length() ?: 0)
                        put("partyConfig", feed.optJSONObject("partyConfig") ?: JSONObject())
                    })
                }

                get("/api/local/auth") {
                    val session = resolveSession(call)
                    val venue = authService.getPrimaryVenueInfo()
                    call.respondJson(JSONObject().apply {
                        put("ok", true)
                        put("setupCompleted", authService.isSetupCompleted())
                        put("authenticated", session != null)
                        if (session != null) {
                            put("user", JSONObject().apply {
                                put("id", session.userId)
                                put("venueId", session.venueId)
                                put("venueSlug", session.venueSlug)
                                put("role", session.role)
                                put("displayName", session.displayName)
                            })
                        } else {
                            put("user", JSONObject.NULL)
                        }
                        if (venue != null) {
                            put("venueSlug", venue.first)
                            put("venueName", venue.second)
                        }
                    })
                }

                post("/api/local/auth") {
                    try {
                        val body = JSONObject(call.receiveText())
                        val action = body.optString("action", "")
                        val clientIp = call.request.local.remoteHost
                        when (action) {
                            "setup" -> {
                                val (session, token) = authService.setupOwnerAndVenue(
                                    venueNameRaw = body.optString("venueName", ""),
                                    ownerEmailRaw = body.optString("email", ""),
                                    password = body.optString("password", ""),
                                    staffPinRaw = body.optString("staffPin", "1234"),
                                    venueTypeRaw = body.optString("venueType", "bar")
                                )
                                setSessionCookie(call, token)
                                onServerEvent()
                                call.respondJson(sessionResponseJson(session, token))
                            }
                            "login_owner" -> {
                                val (session, token) = authService.loginOwner(
                                    emailRaw = body.optString("email", ""),
                                    password = body.optString("password", ""),
                                    clientIp = clientIp
                                )
                                setSessionCookie(call, token)
                                call.respondJson(sessionResponseJson(session, token))
                            }
                            "login_staff" -> {
                                val (session, token) = authService.loginStaff(
                                    pin = body.optString("pin", ""),
                                    clientIp = clientIp
                                )
                                setSessionCookie(call, token)
                                call.respondJson(sessionResponseJson(session, token))
                            }
                            "logout" -> {
                                call.response.cookies.append(
                                    Cookie(name = LocalAuthService.SESSION_COOKIE_NAME, value = "", path = "/", maxAge = 0)
                                )
                                call.respondJson(JSONObject().put("ok", true))
                            }
                            else -> call.respondError(400, "INVALID_ACTION", "Acción inválida.")
                        }
                    } catch (ex: LocalAuthException) {
                        call.respondError(ex.statusCode, ex.code, ex.message)
                    } catch (ex: Exception) {
                        call.respondError(400, "BAD_REQUEST", ex.message ?: "Error procesando autenticación.")
                    }
                }

                get("/api/local/license") {
                    val lic = licenseService.getStatus()
                    call.respondJson(lic.toJson())
                }

                post("/api/local/license") {
                    val session = requireOperator(call) ?: return@post
                    try {
                        val body = JSONObject(call.receiveText())
                        val key = body.optString("licenseKey", "")
                        val status = licenseService.activateKey(key)
                        onServerEvent()
                        call.respondJson(status.toJson())
                    } catch (ex: LicensePolicyException) {
                        call.respondError(400, ex.code, ex.message)
                    } catch (ex: Exception) {
                        call.respondError(400, "LICENSE_ERROR", ex.message ?: "No se pudo activar la licencia.")
                    }
                }

                get("/api/local/eq") {
                    call.respondJson(JSONObject().put("ok", true).put("eq", repo.getEqConfig().toJson()))
                }

                post("/api/local/eq") {
                    requireOperator(call) ?: return@post
                    val body = JSONObject(call.receiveText())
                    val saved = repo.saveEqConfig(body)
                    onEqChanged(saved)
                    call.respondJson(JSONObject().put("ok", true).put("eq", saved.toJson()))
                }

                get("/api/tv/{slug}") {
                    val slug = call.parameters["slug"].orEmpty()
                    try {
                        val feed = repo.buildTvFeedJson(slug, requestBaseUrl(call), boundPort)
                        call.respondJson(feed)
                    } catch (ex: LocalVenueException) {
                        call.respondError(ex.statusCode, ex.code, ex.message)
                    }
                }

                post("/api/tv/pair") {
                    try {
                        val body = JSONObject(call.receiveText())
                        val action = body.optString("action", "")
                        val base = requestBaseUrl(call)
                        when (action) {
                            "request" -> {
                                val res = repo.requestTvPairingCode(
                                    slugRaw = body.optString("slug", ""),
                                    deviceName = body.optString("deviceName", "Android TV Salón"),
                                    baseUrl = base
                                )
                                call.respondJson(res)
                            }
                            "check" -> {
                                val res = repo.checkTvPairingStatus(body.optString("code", ""))
                                call.respondJson(res)
                            }
                            "confirm" -> {
                                val session = requireOperator(call) ?: return@post
                                val slug = body.optString("slug", session.venueSlug).ifBlank { session.venueSlug }
                                val res = repo.confirmTvPairingCode(
                                    slug = slug,
                                    code = body.optString("code", ""),
                                    deviceNameOverride = body.optString("deviceName", ""),
                                    ownerId = session.userId
                                )
                                call.respondJson(res)
                            }
                            "list" -> {
                                val session = requireOperator(call) ?: return@post
                                val slug = body.optString("slug", session.venueSlug).ifBlank { session.venueSlug }
                                call.respondJson(JSONObject().put("ok", true).put("devices", repo.listPlayerDevices(slug)))
                            }
                            "revoke" -> {
                                requireOperator(call) ?: return@post
                                repo.revokePlayerDevice(body.optString("deviceId", ""))
                                call.respondJson(JSONObject().put("ok", true))
                            }
                            else -> call.respondError(400, "INVALID_ACTION", "Acción inválida.")
                        }
                    } catch (ex: LocalVenueException) {
                        call.respondError(ex.statusCode, ex.code, ex.message)
                    }
                }

                post("/api/tv/display-config") {
                    val session = requireOperator(call) ?: return@post
                    try {
                        val body = JSONObject(call.receiveText())
                        val slug = body.optString("slug", session.venueSlug).ifBlank { session.venueSlug }
                        val cfg = body.optJSONObject("config") ?: body
                        val updated = repo.updateDisplayConfig(slug, cfg)
                        val anchor = repo.buildAnchorJson(slug)
                        CoroutineScope(Dispatchers.IO).launch {
                            syncEngine.broadcastDisplayConfig(slug, updated)
                            syncEngine.broadcastAnchor(slug, anchor, forceSeek = false)
                        }
                        call.respondJson(JSONObject().put("ok", true).put("displayConfig", updated))
                    } catch (ex: LocalVenueException) {
                        call.respondError(ex.statusCode, ex.code, ex.message)
                    }
                }

                post("/api/playback/command") {
                    try {
                        val body = JSONObject(call.receiveText())
                        val slug = body.optString("slug", "")
                        val command = body.optString("command", "")
                        val payload = body.optJSONObject("payload") ?: JSONObject()
                        // Allow internal/TV auto-skip without cookie, require operator session for explicit remote actions if setup
                        if (command != "skip") {
                            if (authService.isSetupCompleted() && resolveSession(call) == null) {
                                // Also permit requests from 127.0.0.1 loopback (local TV controller)
                                val remote = call.request.local.remoteHost
                                if (remote != "127.0.0.1" && remote != "::1" && remote != "0:0:0:0:0:0:0:1") {
                                    call.respondError(401, "UNAUTHORIZED", "Sesión de cabina requerida.")
                                    return@post
                                }
                            }
                        }
                        val (anchor, forceSeek) = repo.applyPlaybackCommand(slug, command, payload)
                        val feed = repo.buildTvFeedJson(slug, requestBaseUrl(call), boundPort)
                        CoroutineScope(Dispatchers.IO).launch {
                            syncEngine.broadcastAnchor(slug, anchor, forceSeek = forceSeek)
                            syncEngine.broadcastTvFeed(slug, feed)
                        }
                        call.respondJson(JSONObject().put("ok", true).put("anchor", anchor))
                    } catch (ex: LocalVenueException) {
                        call.respondError(ex.statusCode, ex.code, ex.message)
                    }
                }

                get("/api/youtube/search") {
                    val q = call.request.queryParameters["q"].orEmpty()
                    val items = youtubeSearch.search(q)
                    val arr = JSONArray()
                    items.forEach { arr.put(it.toJson()) }
                    call.respondJson(JSONObject().put("ok", true).put("results", arr))
                }

                get("/api/panel/night/{slug}") {
                    requireOperator(call) ?: return@get
                    val slug = call.parameters["slug"].orEmpty()
                    try {
                        val feed = repo.buildTvFeedJson(slug, requestBaseUrl(call), boundPort)
                        val lic = licenseService.getStatus()
                        val devices = repo.listPlayerDevices(slug)
                        val codes = repo.listVoteCodes(slug)
                        val eq = repo.getEqConfig().toJson()
                        feed.put("license", lic.toJson())
                        feed.put("devices", devices)
                        feed.put("voteCodes", codes)
                        feed.put("eq", eq)
                        call.respondJson(feed)
                    } catch (ex: LocalVenueException) {
                        call.respondError(ex.statusCode, ex.code, ex.message)
                    }
                }

                post("/api/panel/night/{slug}/toggle") {
                    requireOperator(call) ?: return@post
                    val slug = call.parameters["slug"].orEmpty()
                    val body = JSONObject(call.receiveText())
                    val open = body.optBoolean("open", true)
                    val res = if (open) repo.openNight(slug) else repo.closeNight(slug)
                    val feed = repo.buildTvFeedJson(slug, requestBaseUrl(call), boundPort)
                    CoroutineScope(Dispatchers.IO).launch {
                        syncEngine.broadcastTvFeed(slug, feed)
                    }
                    call.respondJson(res)
                }

                post("/api/panel/queue/action") {
                    requireOperator(call) ?: return@post
                    val body = JSONObject(call.receiveText())
                    val slug = body.optString("slug", "")
                    val action = body.optString("action", "")
                    val itemId = body.optString("itemId", "")
                    try {
                        val res = repo.queueAction(slug, action, itemId)
                        val anchor = repo.buildAnchorJson(slug)
                        val feed = repo.buildTvFeedJson(slug, requestBaseUrl(call), boundPort)
                        CoroutineScope(Dispatchers.IO).launch {
                            syncEngine.broadcastAnchor(slug, anchor, forceSeek = action == "play_now")
                            syncEngine.broadcastTvFeed(slug, feed)
                        }
                        call.respondJson(res)
                    } catch (ex: LocalVenueException) {
                        call.respondError(ex.statusCode, ex.code, ex.message)
                    }
                }

                post("/api/panel/codes") {
                    requireOperator(call) ?: return@post
                    val body = JSONObject(call.receiveText())
                    val slug = body.optString("slug", "")
                    try {
                        val created = repo.generateVoteCode(
                            slug = slug,
                            credits = body.optInt("credits", 5),
                            maxUses = body.optInt("maxUses", 1)
                        )
                        call.respondJson(created)
                    } catch (ex: LocalVenueException) {
                        call.respondError(ex.statusCode, ex.code, ex.message)
                    }
                }

                get("/api/panel/settings/{slug}") {
                    requireOperator(call) ?: return@get
                    val slug = call.parameters["slug"].orEmpty()
                    try {
                        call.respondJson(repo.getVenueSettings(slug))
                    } catch (ex: LocalVenueException) {
                        call.respondError(ex.statusCode, ex.code, ex.message)
                    }
                }

                post("/api/panel/settings/{slug}") {
                    val session = requireOperator(call) ?: return@post
                    val slug = call.parameters["slug"].orEmpty()
                    try {
                        val body = JSONObject(call.receiveText())
                        val updated = repo.updateVenueSettings(slug, body)
                        val newPin = body.optString("staffPin", "").trim()
                        if (newPin.isNotEmpty()) {
                            authService.updateStaffPin(session.venueId, newPin)
                        }
                        onServerEvent()
                        val feed = repo.buildTvFeedJson(slug, requestBaseUrl(call), boundPort)
                        val anchor = repo.buildAnchorJson(slug)
                        val disp = updated.optJSONObject("displayConfig")
                        CoroutineScope(Dispatchers.IO).launch {
                            if (disp != null) syncEngine.broadcastDisplayConfig(slug, disp)
                            syncEngine.broadcastAnchor(slug, anchor, forceSeek = false)
                            syncEngine.broadcastTvFeed(slug, feed)
                        }
                        call.respondJson(updated)
                    } catch (ex: LocalVenueException) {
                        call.respondError(ex.statusCode, ex.code, ex.message)
                    } catch (ex: LocalAuthException) {
                        call.respondError(ex.statusCode, ex.code, ex.message)
                    }
                }

                // ==================== PARTY & KARAOKE CONTROLS ====================

                post("/api/panel/party/{slug}/config") {
                    requireOperator(call) ?: return@post
                    val slug = call.parameters["slug"].orEmpty()
                    try {
                        val body = JSONObject(call.receiveText())
                        val updated = repo.updatePartyConfig(slug, body)
                        val feed = repo.buildTvFeedJson(slug, requestBaseUrl(call), boundPort)
                        CoroutineScope(Dispatchers.IO).launch {
                            syncEngine.broadcastTvFeed(slug, feed)
                        }
                        call.respondJson(JSONObject().put("ok", true).put("partyConfig", updated))
                    } catch (ex: LocalVenueException) {
                        call.respondError(ex.statusCode, ex.code, ex.message)
                    }
                }

                post("/api/panel/party/{slug}/reload-votes") {
                    requireOperator(call) ?: return@post
                    val slug = call.parameters["slug"].orEmpty()
                    try {
                        val res = repo.reloadAllGuestVotes(slug)
                        CoroutineScope(Dispatchers.IO).launch {
                            syncEngine.broadcastPartyEvent(slug, JSONObject().put("type", "party_votes_reloaded"))
                        }
                        call.respondJson(res)
                    } catch (ex: LocalVenueException) {
                        call.respondError(ex.statusCode, ex.code, ex.message)
                    }
                }

                post("/api/panel/party/{slug}/duel") {
                    requireOperator(call) ?: return@post
                    val slug = call.parameters["slug"].orEmpty()
                    try {
                        val body = JSONObject(call.receiveText())
                        val res = if (body.optString("action") == "resolve") {
                            repo.resolvePartyDuel(slug)
                        } else {
                            repo.launchPartyDuel(slug, body.optInt("durationSeconds", 30))
                        }
                        val feed = repo.buildTvFeedJson(slug, requestBaseUrl(call), boundPort)
                        CoroutineScope(Dispatchers.IO).launch {
                            syncEngine.broadcastTvFeed(slug, feed)
                        }
                        call.respondJson(res)
                    } catch (ex: LocalVenueException) {
                        call.respondError(ex.statusCode, ex.code, ex.message)
                    }
                }

                post("/api/panel/party/{slug}/roulette") {
                    requireOperator(call) ?: return@post
                    val slug = call.parameters["slug"].orEmpty()
                    try {
                        val res = repo.triggerPartyRoulette(slug)
                        val feed = repo.buildTvFeedJson(slug, requestBaseUrl(call), boundPort)
                        CoroutineScope(Dispatchers.IO).launch {
                            syncEngine.broadcastTvFeed(slug, feed)
                        }
                        call.respondJson(res)
                    } catch (ex: LocalVenueException) {
                        call.respondError(ex.statusCode, ex.code, ex.message)
                    }
                }

                post("/api/panel/party/{slug}/clear") {
                    requireOperator(call) ?: return@post
                    val slug = call.parameters["slug"].orEmpty()
                    try {
                        val res = repo.clearPartyGames(slug)
                        val feed = repo.buildTvFeedJson(slug, requestBaseUrl(call), boundPort)
                        CoroutineScope(Dispatchers.IO).launch {
                            syncEngine.broadcastTvFeed(slug, feed)
                        }
                        call.respondJson(res)
                    } catch (ex: LocalVenueException) {
                        call.respondError(ex.statusCode, ex.code, ex.message)
                    }
                }

                post("/api/panel/party/{slug}/dedication") {
                    requireOperator(call) ?: return@post
                    val slug = call.parameters["slug"].orEmpty()
                    try {
                        val body = JSONObject(call.receiveText())
                        val ded = repo.sendLiveDedication(
                            slug = slug,
                            guestName = body.optString("guestName", "Cabina DJ").ifBlank { "Cabina DJ" },
                            messageRaw = body.optString("message", ""),
                            styleRaw = body.optString("style", "neon"),
                            repeats = body.optInt("repeats", 2)
                        )
                        val ev = JSONObject()
                            .put("type", "live_dedication")
                            .put("guestName", ded.opt("guestName") ?: JSONObject.NULL)
                            .put("dedication", ded.getString("message"))
                            .put("style", ded.getString("style"))
                            .put("repeats", ded.getInt("repeats"))
                        val feed = repo.buildTvFeedJson(slug, requestBaseUrl(call), boundPort)
                        CoroutineScope(Dispatchers.IO).launch {
                            syncEngine.broadcastPartyEvent(slug, ev)
                            syncEngine.broadcastTvFeed(slug, feed)
                        }
                        call.respondJson(JSONObject().put("ok", true).put("liveDedication", ded))
                    } catch (ex: LocalVenueException) {
                        call.respondError(ex.statusCode, ex.code, ex.message)
                    }
                }

                post("/api/panel/karaoke/{slug}") {
                    requireOperator(call) ?: return@post
                    val slug = call.parameters["slug"].orEmpty()
                    val body = JSONObject(call.receiveText())
                    val action = body.optString("action", "")
                    when (action) {
                        "override" -> {
                            val rawMode = body.optString("mode", "auto").trim()
                            val mode = if (rawMode in setOf("auto", "force_video", "force_lyrics", "off")) rawMode else "auto"
                            val ev = JSONObject().put("type", "karaoke_override").put("mode", mode)
                            CoroutineScope(Dispatchers.IO).launch {
                                syncEngine.broadcastPartyEvent(slug, ev)
                            }
                            call.respondJson(JSONObject().put("ok", true).put("mode", mode))
                        }
                        "offset" -> {
                            val offsetSec = body.optDouble("offsetSec", 0.0).coerceIn(-15.0, 15.0)
                            val ev = JSONObject().put("type", "karaoke_offset").put("offsetSec", offsetSec)
                            CoroutineScope(Dispatchers.IO).launch {
                                syncEngine.broadcastPartyEvent(slug, ev)
                            }
                            call.respondJson(JSONObject().put("ok", true).put("offsetSec", offsetSec))
                        }
                        else -> call.respondError(400, "INVALID_ACTION", "Acción de karaoke inválida.")
                    }
                }

                // ==================== GUEST ENDPOINTS ====================

                get("/api/guest/{slug}") {
                    val slug = call.parameters["slug"].orEmpty()
                    val pToken = call.request.queryParameters["token"]
                    try {
                        val feed = repo.buildTvFeedJson(slug, requestBaseUrl(call), boundPort)
                        val participant = repo.getParticipantByToken(slug, pToken)
                        repo.enrichGuestFeed(slug, feed, participant)
                        call.respondJson(feed)
                    } catch (ex: LocalVenueException) {
                        call.respondError(ex.statusCode, ex.code, ex.message)
                    }
                }

                post("/api/guest/{slug}/join") {
                    val slug = call.parameters["slug"].orEmpty()
                    try {
                        val body = JSONObject(call.receiveText())
                        val res = repo.joinGuest(
                            slug = slug,
                            displayNameRaw = body.optString("displayName", ""),
                            existingToken = body.optString("token", "").takeIf { it.isNotBlank() }
                        )
                        call.respondJson(res)
                    } catch (ex: LocalVenueException) {
                        call.respondError(ex.statusCode, ex.code, ex.message)
                    }
                }

                post("/api/guest/{slug}/vote") {
                    val slug = call.parameters["slug"].orEmpty()
                    try {
                        val body = JSONObject(call.receiveText())
                        val res = repo.castGuestVote(
                            slug = slug,
                            participantToken = body.optString("token", ""),
                            itemId = body.optString("itemId", ""),
                            isTurbo = body.optBoolean("turbo", false)
                        )
                        val feed = repo.buildTvFeedJson(slug, requestBaseUrl(call), boundPort)
                        CoroutineScope(Dispatchers.IO).launch {
                            syncEngine.broadcastTvFeed(slug, feed)
                        }
                        call.respondJson(res)
                    } catch (ex: LocalVenueException) {
                        call.respondError(ex.statusCode, ex.code, ex.message)
                    }
                }

                post("/api/guest/{slug}/duel-vote") {
                    val slug = call.parameters["slug"].orEmpty()
                    try {
                        val body = JSONObject(call.receiveText())
                        val res = repo.votePartyDuel(
                            slug = slug,
                            participantToken = body.optString("token", ""),
                            choiceRaw = body.optString("choice", "")
                        )
                        val feed = repo.buildTvFeedJson(slug, requestBaseUrl(call), boundPort)
                        CoroutineScope(Dispatchers.IO).launch {
                            syncEngine.broadcastTvFeed(slug, feed)
                        }
                        call.respondJson(res)
                    } catch (ex: LocalVenueException) {
                        call.respondError(ex.statusCode, ex.code, ex.message)
                    }
                }

                post("/api/guest/{slug}/skip-vote") {
                    val slug = call.parameters["slug"].orEmpty()
                    try {
                        val body = JSONObject(call.receiveText())
                        val res = repo.voteSkipCurrentTrack(
                            slug = slug,
                            participantToken = body.optString("token", "")
                        )
                        val feed = repo.buildTvFeedJson(slug, requestBaseUrl(call), boundPort)
                        val anchor = if (res.optBoolean("passed", false)) repo.buildAnchorJson(slug) else null
                        CoroutineScope(Dispatchers.IO).launch {
                            if (anchor != null) {
                                syncEngine.broadcastPartyEvent(slug, JSONObject().put("type", "party_skip_vote_passed"))
                                syncEngine.broadcastAnchor(slug, anchor, forceSeek = true)
                            }
                            syncEngine.broadcastTvFeed(slug, feed)
                        }
                        call.respondJson(res)
                    } catch (ex: LocalVenueException) {
                        call.respondError(ex.statusCode, ex.code, ex.message)
                    }
                }

                post("/api/guest/{slug}/dedication") {
                    val slug = call.parameters["slug"].orEmpty()
                    try {
                        val body = JSONObject(call.receiveText())
                        val p = repo.getParticipantByToken(slug, body.optString("token", ""))
                            ?: throw LocalVenueException(401, "INVALID_PARTICIPANT", "Ingresá tu nombre primero.")
                        val cfg = repo.getPartyConfig(slug)
                        if (!cfg.optBoolean("allowDedications", true)) {
                            throw LocalVenueException(403, "DEDICATIONS_DISABLED", "Las dedicatorias están desactivadas.")
                        }
                        val ded = repo.sendLiveDedication(
                            slug = slug,
                            guestName = p["display_name"] as? String,
                            messageRaw = body.optString("message", ""),
                            styleRaw = body.optString("style", cfg.optString("dedicationStyle", "neon")),
                            repeats = cfg.optInt("dedicationRepeats", 2)
                        )
                        val ev = JSONObject()
                            .put("type", "live_dedication")
                            .put("guestName", ded.opt("guestName") ?: JSONObject.NULL)
                            .put("dedication", ded.getString("message"))
                            .put("style", ded.getString("style"))
                            .put("repeats", ded.getInt("repeats"))
                        val feed = repo.buildTvFeedJson(slug, requestBaseUrl(call), boundPort)
                        CoroutineScope(Dispatchers.IO).launch {
                            syncEngine.broadcastPartyEvent(slug, ev)
                            syncEngine.broadcastTvFeed(slug, feed)
                        }
                        call.respondJson(JSONObject().put("ok", true).put("liveDedication", ded))
                    } catch (ex: LocalVenueException) {
                        call.respondError(ex.statusCode, ex.code, ex.message)
                    }
                }

                post("/api/guest/{slug}/propose") {
                    val slug = call.parameters["slug"].orEmpty()
                    try {
                        val body = JSONObject(call.receiveText())
                        val trackObj = body.optJSONObject("track") ?: JSONObject()
                        val res = repo.proposeGuestTrack(
                            slug = slug,
                            participantToken = body.optString("token", ""),
                            trackObj = trackObj,
                            dedication = body.optString("dedication", ""),
                            isKaraoke = body.optBoolean("isKaraoke", false),
                            guestNameOverride = body.optString("guestName", "").takeIf { it.isNotBlank() }
                        )
                        val feed = repo.buildTvFeedJson(slug, requestBaseUrl(call), boundPort)
                        CoroutineScope(Dispatchers.IO).launch {
                            syncEngine.broadcastTvFeed(slug, feed)
                        }
                        call.respondJson(res)
                    } catch (ex: LocalVenueException) {
                        call.respondError(ex.statusCode, ex.code, ex.message)
                    }
                }

                post("/api/guest/{slug}/redeem") {
                    val slug = call.parameters["slug"].orEmpty()
                    try {
                        val body = JSONObject(call.receiveText())
                        val res = repo.redeemVoteCode(
                            slug = slug,
                            participantToken = body.optString("token", ""),
                            codeRaw = body.optString("code", "")
                        )
                        call.respondJson(res)
                    } catch (ex: LocalVenueException) {
                        call.respondError(ex.statusCode, ex.code, ex.message)
                    }
                }

                // ==================== WEBSOCKET SYNC ====================

                webSocket("/ws/sync") {
                    handleSyncSocket(
                        initialSlug = call.request.queryParameters["slug"].orEmpty(),
                        initialRole = call.request.queryParameters["role"] ?: "tv",
                        initialClientId = call.request.queryParameters["clientId"] ?: MachineIdProvider.randomTokenHex(6),
                        initialDeviceId = call.request.queryParameters["deviceId"],
                        baseUrl = "http://${lanIpProvider()}:$boundPort"
                    )
                }

                webSocket("/ws/{slug}") {
                    handleSyncSocket(
                        initialSlug = call.parameters["slug"].orEmpty(),
                        initialRole = call.request.queryParameters["role"] ?: "tv",
                        initialClientId = call.request.queryParameters["clientId"] ?: MachineIdProvider.randomTokenHex(6),
                        initialDeviceId = call.request.queryParameters["deviceId"],
                        baseUrl = "http://${lanIpProvider()}:$boundPort"
                    )
                }
            }
        }

        srv.start(wait = false)
        engine = srv
        return port
    }

    fun stop() {
        try {
            engine?.stop(300, 1000)
        } catch (_: Exception) {}
        engine = null
    }

    private suspend fun io.ktor.server.websocket.DefaultWebSocketServerSession.handleSyncSocket(
        initialSlug: String,
        initialRole: String,
        initialClientId: String,
        initialDeviceId: String?,
        baseUrl: String
    ) {
        var slug = initialSlug.trim()
        var role = initialRole.trim().ifEmpty { "tv" }
        var clientId = initialClientId.trim().ifEmpty { MachineIdProvider.randomTokenHex(6) }
        var deviceId = initialDeviceId

        val buildSnap: (String, JSONObject) -> JSONObject = { s, presence ->
            try {
                repo.buildRoomSnapshotJson(s, baseUrl, boundPort, presence)
            } catch (_: Exception) {
                JSONObject().put("slug", s).put("connectedClients", presence)
            }
        }

        if (slug.isNotEmpty()) {
            syncEngine.joinClient(slug, SyncRoomClient(clientId, role, deviceId, this), buildSnap)
        }

        try {
            for (frame in incoming) {
                if (frame !is Frame.Text) continue
                val msg = try { JSONObject(frame.readText()) } catch (_: Exception) { continue }
                when (msg.optString("type", "")) {
                    "clock:ping" -> {
                        syncEngine.sendPong(this, msg.optLong("clientSentMs", System.currentTimeMillis()))
                    }
                    "room:join" -> {
                        val nextSlug = msg.optString("slug", slug).trim()
                        val nextClient = msg.optString("clientId", clientId).trim()
                        val nextRole = msg.optString("role", role).trim()
                        val nextDev = msg.optString("deviceId", "").takeIf { it.isNotBlank() } ?: deviceId
                        if (slug.isNotEmpty() && (slug != nextSlug || clientId != nextClient)) {
                            syncEngine.removeClient(slug, clientId)
                        }
                        slug = nextSlug
                        clientId = nextClient
                        role = nextRole
                        deviceId = nextDev
                        if (slug.isNotEmpty()) {
                            syncEngine.joinClient(slug, SyncRoomClient(clientId, role, deviceId, this), buildSnap)
                        }
                    }
                    "state:refresh_request" -> {
                        if (slug.isNotEmpty()) {
                            val snap = buildSnap(slug, syncEngine.getPresenceSummary(slug))
                            syncEngine.sendSnapshotTo(this, slug, snap)
                        }
                    }
                    "playback:command" -> {
                        if (slug.isNotEmpty()) {
                            val cmd = msg.optString("command", "")
                            val payload = msg.optJSONObject("payload") ?: JSONObject()
                            try {
                                val (anchor, forceSeek) = repo.applyPlaybackCommand(slug, cmd, payload)
                                syncEngine.broadcastAnchor(slug, anchor, forceSeek)
                                syncEngine.broadcastTvFeed(slug, repo.buildTvFeedJson(slug, baseUrl, boundPort))
                            } catch (_: Exception) {}
                        }
                    }
                }
            }
        } finally {
            if (slug.isNotEmpty()) {
                syncEngine.removeClient(slug, clientId)
            }
        }
    }

    private suspend fun serveHtmlAsset(call: ApplicationCall, assetPath: String) {
        val bytes = assetLoader(assetPath)
        if (bytes != null) {
            call.respondText(String(bytes, Charsets.UTF_8), ContentType.Text.Html)
        } else {
            call.respondText("<h1>Asset missing: $assetPath</h1>", ContentType.Text.Html, HttpStatusCode.NotFound)
        }
    }

    private fun resolveSession(call: ApplicationCall): LocalSession? {
        val cookieToken = call.request.cookies[LocalAuthService.SESSION_COOKIE_NAME]
        val bearer = call.request.headers[HttpHeaders.Authorization]
            ?.takeIf { it.startsWith("Bearer ", ignoreCase = true) }
            ?.substring(7)
            ?.trim()
        return authService.verifySessionToken(bearer ?: cookieToken)
    }

    private suspend fun requireOperator(call: ApplicationCall): LocalSession? {
        val s = resolveSession(call)
        if (s == null) {
            call.respondError(401, "UNAUTHORIZED", "Iniciá sesión en el panel primero.")
            return null
        }
        return s
    }

    private fun setSessionCookie(call: ApplicationCall, token: String) {
        call.response.cookies.append(
            Cookie(
                name = LocalAuthService.SESSION_COOKIE_NAME,
                value = token,
                path = "/",
                maxAge = 30 * 24 * 3600,
                httpOnly = true
            )
        )
    }

    private fun sessionResponseJson(session: LocalSession, token: String): JSONObject = JSONObject().apply {
        put("ok", true)
        put("token", token)
        put("user", JSONObject().apply {
            put("id", session.userId)
            put("venueId", session.venueId)
            put("venueSlug", session.venueSlug)
            put("role", session.role)
            put("displayName", session.displayName)
        })
    }

    private fun requestBaseUrl(call: ApplicationCall): String {
        val rawHost = call.request.host().trim()
        val cleanHost = if (LanNetworkHelper.isLoopbackHost(rawHost)) lanIpProvider() else rawHost
        return "http://$cleanHost:$boundPort"
    }

    private suspend fun ApplicationCall.respondJson(json: JSONObject, status: HttpStatusCode = HttpStatusCode.OK) {
        respondText(json.toString(), ContentType.Application.Json, status)
    }

    private suspend fun ApplicationCall.respondError(statusCode: Int, code: String, message: String) {
        respondJson(
            JSONObject().put("ok", false).put("code", code).put("error", message),
            HttpStatusCode.fromValue(statusCode)
        )
    }

    private fun findAvailablePort(preferredPorts: List<Int>): Int {
        for (p in preferredPorts) {
            if (p <= 0) continue
            try {
                ServerSocket(p).use { return p }
            } catch (_: Exception) {}
        }
        ServerSocket(0).use { return it.localPort }
    }
}
