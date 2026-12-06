package app.poneleplay.local.sync

import io.ktor.websocket.Frame
import io.ktor.websocket.WebSocketSession
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList

data class SyncRoomClient(
    val clientId: String,
    val role: String,
    val deviceId: String?,
    val session: WebSocketSession
)

/**
 * Runtime-agnostic WebSocket room coordinator for Ktor matching the PonelePlay v2 sync protocol
 * consumed by `TvSyncSocketClient.kt`.
 */
class LocalSyncRoomEngine(
    private val onPresenceChanged: () -> Unit = {}
) {
    private val rooms = ConcurrentHashMap<String, CopyOnWriteArrayList<SyncRoomClient>>()

    suspend fun joinClient(
        slug: String,
        client: SyncRoomClient,
        snapshotBuilder: (String, JSONObject) -> JSONObject
    ) {
        val list = rooms.computeIfAbsent(slug) { CopyOnWriteArrayList() }
        list.removeAll { it.clientId == client.clientId }
        list.add(client)

        val presence = buildPresenceSummary(slug)
        val snap = snapshotBuilder(slug, presence)
        sendSafe(
            client.session,
            JSONObject().apply {
                put("type", "room:snapshot")
                put("snapshot", snap)
                put("serverNowMs", System.currentTimeMillis())
            }.toString()
        )
        broadcastPresence(slug)
        onPresenceChanged()
    }

    suspend fun removeClient(slug: String, clientId: String) {
        val list = rooms[slug] ?: return
        list.removeAll { it.clientId == clientId }
        broadcastPresence(slug)
        onPresenceChanged()
    }

    fun getTotalConnectedCounts(): Pair<Int, Int> {
        var tvs = 0
        var clients = 0
        for (list in rooms.values) {
            for (c in list) {
                when (c.role) {
                    "tv" -> tvs++
                    "master" -> {}
                    else -> clients++
                }
            }
        }
        return tvs to clients
    }

    fun getPresenceSummary(slug: String): JSONObject = buildPresenceSummary(slug)

    private fun buildPresenceSummary(slug: String): JSONObject {
        val list = rooms[slug].orEmpty()
        var masterCount = 0
        var tvCount = 0
        var clientCount = 0
        for (c in list) {
            when (c.role) {
                "master" -> masterCount++
                "tv" -> tvCount++
                else -> clientCount++
            }
        }
        return JSONObject().apply {
            put("masterCount", masterCount)
            put("tvCount", tvCount)
            put("clientCount", clientCount)
            put("bridgeCount", 0)
        }
    }

    suspend fun sendPong(session: WebSocketSession, clientSentMs: Long) {
        sendSafe(
            session,
            JSONObject().apply {
                put("type", "clock:pong")
                put("clientSentMs", clientSentMs)
                put("serverNowMs", System.currentTimeMillis())
            }.toString()
        )
    }

    suspend fun sendSnapshotTo(session: WebSocketSession, slug: String, snap: JSONObject) {
        sendSafe(
            session,
            JSONObject().apply {
                put("type", "room:snapshot")
                put("snapshot", snap)
                put("serverNowMs", System.currentTimeMillis())
            }.toString()
        )
    }

    suspend fun broadcastPresence(slug: String) {
        val list = rooms[slug] ?: return
        val presence = buildPresenceSummary(slug)
        val peers = JSONArray()
        list.forEach { c ->
            peers.put(JSONObject().apply {
                put("clientId", c.clientId)
                put("role", c.role)
                if (!c.deviceId.isNullOrBlank()) put("deviceId", c.deviceId)
            })
        }
        val msg = JSONObject().apply {
            put("type", "room:presence")
            put("connectedClients", presence)
            put("lanEndpoints", JSONArray())
            put("peers", peers)
            put("serverNowMs", System.currentTimeMillis())
        }.toString()
        broadcastRaw(slug, msg)
    }

    suspend fun broadcastAnchor(slug: String, anchor: JSONObject, forceSeek: Boolean = false) {
        val msg = JSONObject().apply {
            put("type", "sync:anchor")
            put("anchor", anchor)
            put("forceSeek", forceSeek)
            put("serverNowMs", System.currentTimeMillis())
        }.toString()
        broadcastRaw(slug, msg)
    }

    suspend fun broadcastTvFeed(slug: String, tvFeed: JSONObject) {
        val msg = JSONObject().apply {
            put("type", "tv:feed")
            put("tvFeed", tvFeed)
            put("serverNowMs", System.currentTimeMillis())
        }.toString()
        broadcastRaw(slug, msg)
    }

    suspend fun broadcastDisplayConfig(slug: String, config: JSONObject) {
        val msg = JSONObject().apply {
            put("type", "display:config")
            put("config", config)
            put("serverNowMs", System.currentTimeMillis())
        }.toString()
        broadcastRaw(slug, msg)
    }

    suspend fun broadcastPartyEvent(slug: String, payload: JSONObject) {
        val msg = JSONObject().apply {
            put("type", "party:event")
            put("payload", payload)
            put("serverNowMs", System.currentTimeMillis())
        }.toString()
        broadcastRaw(slug, msg)
    }

    private suspend fun broadcastRaw(slug: String, jsonString: String) {
        val list = rooms[slug] ?: return
        val dead = mutableListOf<SyncRoomClient>()
        for (c in list) {
            val ok = sendSafe(c.session, jsonString)
            if (!ok) dead.add(c)
        }
        if (dead.isNotEmpty()) {
            list.removeAll(dead.toSet())
            onPresenceChanged()
        }
    }

    private suspend fun sendSafe(session: WebSocketSession, text: String): Boolean {
        return try {
            session.send(Frame.Text(text))
            true
        } catch (_: Exception) {
            false
        }
    }
}
