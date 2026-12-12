package com.transdot.transferassistant.lan

import com.transdot.transferassistant.data.StoredSession
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject

data class LanSocketRequest(val url: String, val authorization: String)
data class LanIceCandidate(val candidate: String, val sdpMid: String?, val sdpMLineIndex: Int)
data class LanComputer(val id: String, val name: String, val temporary: Boolean, val kind: String)
data class LanDiscovery(
    val peers: List<LanComputer> = emptyList(),
    val target: LanComputer? = null,
    val sessionId: String? = null,
    val supported: Boolean = false,
)

interface LanSocket { fun send(text: String): Boolean; fun close() }
interface LanSocketListener { fun onOpen(); fun onMessage(text: String); fun onClosed(); fun onFailure(error: Throwable) }
interface LanWebSocketTransport { fun connect(request: LanSocketRequest, listener: LanSocketListener): LanSocket }

sealed interface LanSignalEvent {
    data object Waiting : LanSignalEvent
    data class Peers(val computers: List<LanComputer>) : LanSignalEvent
    data class PeerOnline(val sessionId: String, val computer: LanComputer? = null) : LanSignalEvent
    data class Offer(val sessionId: String, val sdp: String) : LanSignalEvent
    data class Ice(val sessionId: String, val ice: LanIceCandidate) : LanSignalEvent
    data class PeerOffline(val sessionId: String?, val cancelled: Boolean = false) : LanSignalEvent
    data class Error(val code: String) : LanSignalEvent
}

class OkHttpLanWebSocketTransport(private val client: OkHttpClient) : LanWebSocketTransport {
    override fun connect(request: LanSocketRequest, listener: LanSocketListener): LanSocket {
        val socket = client.newWebSocket(
            Request.Builder().url(request.url).header("Authorization", request.authorization).build(),
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) = listener.onOpen()
                override fun onMessage(webSocket: WebSocket, text: String) = listener.onMessage(text)
                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = listener.onClosed()
                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = listener.onFailure(t)
            },
        )
        return object : LanSocket {
            override fun send(text: String) = socket.send(text)
            override fun close() { socket.close(1000, "lan.leave") }
        }
    }
}

class LanSignalingClient(
    private val session: StoredSession,
    private val transport: LanWebSocketTransport,
    private val scope: CoroutineScope,
    private val reconnectDelayMillis: Long = 800,
) : LanSignalSource {
    private val mutableEvents = MutableSharedFlow<LanSignalEvent>(extraBufferCapacity = 128)
    override val events: SharedFlow<LanSignalEvent> = mutableEvents
    private val directory = MutableStateFlow(LanDiscovery())
    val discovery = directory.asStateFlow()
    @Volatile private var socket: LanSocket? = null
    @Volatile private var sessionId: String? = null
    @Volatile private var generation = 0L
    @Volatile private var closed = false
    private var manual = false
    private var reconnectJob: Job? = null

    fun start() {
        if (closed || socket != null) return
        connect()
    }

    private fun ready(): Boolean = send("lan.ready", null, JSONObject().apply {
        put("discovery", true)
        if (manual) put("manual", true)
    })

    @Synchronized
    fun select(deviceId: String): Boolean {
        if (closed || sessionId != null || directory.value.peers.none { it.id == deviceId }) return false
        return send("lan.select", null, JSONObject().put("device_id", deviceId))
    }

    @Synchronized
    fun switchComputer() {
        if (closed) return
        manual = true
        reconnectJob?.cancel()
        generation++
        sessionId = null
        socket?.close()
        socket = null
        directory.value = LanDiscovery()
        mutableEvents.tryEmit(LanSignalEvent.Waiting)
        connect()
    }

    override fun sendAnswer(sdp: String): Boolean = sendSession("lan.answer", JSONObject().put("sdp", sdp))
    override fun sendIce(candidate: LanIceCandidate): Boolean {
        if (!isHostCandidate(candidate.candidate) || candidate.sdpMLineIndex < 0) return false
        val data = JSONObject()
            .put("candidate", candidate.candidate)
            .put("sdp_mid", candidate.sdpMid ?: JSONObject.NULL)
            .put("sdp_mline_index", candidate.sdpMLineIndex)
        return sendSession("lan.ice", data)
    }
    override fun markConnected(): Boolean = sendSession("lan.connected", JSONObject())
    override fun restartSession(): Boolean {
        if (closed || socket == null) return false
        if (sessionId != null && !sendSession("lan.leave", JSONObject())) return false
        sessionId = null
        directory.value = LanDiscovery()
        return ready()
    }

    @Synchronized
    fun close() {
        if (closed) return
        closed = true
        reconnectJob?.cancel()
        if (sessionId != null) sendSession("lan.leave", JSONObject())
        generation += 1
        socket?.close()
        socket = null
        sessionId = null
    }

    @Synchronized
    private fun connect() {
        if (closed || socket != null) return
        val currentGeneration = ++generation
        val listener = object : LanSocketListener {
            override fun onOpen() = synchronized(this@LanSignalingClient) {
                if (!isCurrent(currentGeneration)) return@synchronized
                if (!ready()) mutableEvents.tryEmit(LanSignalEvent.Error("LAN_SIGNAL_SEND_FAILED"))
                Unit
            }
            override fun onMessage(text: String) = synchronized(this@LanSignalingClient) {
                if (!isCurrent(currentGeneration)) return@synchronized
                runCatching { parseEvent(text) }.onSuccess { event ->
                    if (event == null) return@onSuccess
                    when (event) {
                        is LanSignalEvent.Peers -> {
                            directory.value = directory.value.copy(peers = event.computers, supported = true)
                            return@onSuccess
                        }
                        is LanSignalEvent.PeerOnline -> {
                            sessionId = event.sessionId
                            directory.value = directory.value.copy(target = event.computer, sessionId = sessionId)
                        }
                        is LanSignalEvent.PeerOffline -> if (event.sessionId == sessionId) {
                            sessionId = null
                            directory.value = LanDiscovery(supported = directory.value.supported)
                            if (directory.value.supported) {
                                manual = true
                                if (event.cancelled) ready()
                            }
                        }
                        else -> Unit
                    }
                    mutableEvents.tryEmit(event)
                }.onFailure { mutableEvents.tryEmit(LanSignalEvent.Error("LAN_SIGNAL_INVALID")) }
                Unit
            }
            override fun onClosed() = disconnect(currentGeneration)
            override fun onFailure(error: Throwable) = disconnect(currentGeneration)
        }
        socket = transport.connect(LanSocketRequest(webSocketUrl(session.serverAddress), "Bearer ${session.masterToken}"), listener)
    }

    @Synchronized
    private fun disconnect(currentGeneration: Long) {
        if (!isCurrent(currentGeneration)) return
        generation += 1
        socket = null
        sessionId = null
        directory.value = LanDiscovery()
        mutableEvents.tryEmit(LanSignalEvent.Waiting)
        if (!closed) reconnectJob = scope.launch { delay(reconnectDelayMillis); if (!closed && socket == null) connect() }
    }

    private fun sendSession(type: String, data: JSONObject): Boolean {
        val id = sessionId ?: return false
        return send(type, id, data)
    }

    private fun send(type: String, id: String?, data: JSONObject): Boolean {
        val timestamp = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply {
            timeZone = TimeZone.getTimeZone("UTC")
        }.format(Date())
        val value = JSONObject().put("type", type).put("timestamp", timestamp).put("data", data)
        if (id != null) value.put("session_id", id)
        return socket?.send(value.toString()) == true
    }

    private fun isCurrent(value: Long) = !closed && value == generation
}

internal fun webSocketUrl(serverAddress: String): String = when {
    serverAddress.startsWith("https://") -> "wss://${serverAddress.removePrefix("https://").trimEnd('/')}/ws"
    serverAddress.startsWith("http://") -> "ws://${serverAddress.removePrefix("http://").trimEnd('/')}/ws"
    else -> throw IllegalArgumentException("LAN_SERVER_ADDRESS_INVALID")
}

internal fun isHostCandidate(candidate: String): Boolean = Regex("(?:^|\\s)typ\\s+host(?:\\s|$)").containsMatchIn(candidate)

private fun JSONObject.asComputer() = LanComputer(
    id = getString("id").also { require(it.isNotBlank()) },
    name = optString("name").ifBlank { "电脑" },
    temporary = getBoolean("temporary"),
    kind = optString("kind", "web"),
)

private fun parseEvent(text: String): LanSignalEvent? {
    val value = JSONObject(text)
    val keys = value.keys().asSequence().toSet()
    if (keys != setOf("event_id", "type", "timestamp", "data")) throw IllegalArgumentException()
    value.getString("event_id")
    val type = value.getString("type")
    value.getString("timestamp")
    if (!type.startsWith("lan.")) return null
    val payload = value.getJSONObject("data")
    val data = payload.optJSONObject("data") ?: JSONObject()
    val id = payload.optString("session_id").takeIf(String::isNotBlank)
    return when (type) {
        "lan.peers" -> {
            val peers = data.optJSONArray("peers")
            LanSignalEvent.Peers(if (peers == null) emptyList() else List(peers.length()) {
                peers.getJSONObject(it).asComputer()
            }.distinctBy { it.id })
        }
        "lan.peer_online" -> LanSignalEvent.PeerOnline(requireNotNull(id), data.takeIf { it.has("id") }?.asComputer())
        "lan.offer" -> LanSignalEvent.Offer(requireNotNull(id), data.getString("sdp"))
        "lan.ice" -> {
            val sdpMid = if (data.isNull("sdp_mid")) null else data.getString("sdp_mid")
            val sdpMLineIndex = data.getInt("sdp_mline_index")
            if (sdpMLineIndex < 0 || (sdpMid != null && sdpMid.isBlank())) throw IllegalArgumentException()
            LanSignalEvent.Ice(requireNotNull(id), LanIceCandidate(data.getString("candidate"), sdpMid, sdpMLineIndex))
        }
        "lan.peer_offline", "lan.cancelled" -> LanSignalEvent.PeerOffline(id, cancelled = type == "lan.cancelled")
        "lan.error" -> LanSignalEvent.Error(payload.getString("code"))
        else -> throw IllegalArgumentException()
    }
}
