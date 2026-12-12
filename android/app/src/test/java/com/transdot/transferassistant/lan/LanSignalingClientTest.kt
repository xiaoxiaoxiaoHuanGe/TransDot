package com.transdot.transferassistant.lan

import com.transdot.transferassistant.data.StoredSession
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class LanSignalingClientTest {
    @Test
    fun remoteCancelRestartsDiscoveryWithoutImplicitSelection() = runTest {
        val transport = FakeSocketTransport()
        val client = LanSignalingClient(session(), transport, backgroundScope)
        client.start(); transport.open()
        transport.message("""{"event_id":"e","type":"lan.peers","timestamp":"t","data":{"data":{"peers":[]}}}""")
        transport.message("""{"event_id":"e","type":"lan.peer_online","timestamp":"t","data":{"session_id":"session","data":{}}}""")
        transport.message("""{"event_id":"e","type":"lan.cancelled","timestamp":"t","data":{"session_id":"session"}}""")
        assertEquals(listOf("lan.ready", "lan.ready"), transport.sentTypes())
        assertTrue(org.json.JSONObject(transport.sent.last()).getJSONObject("data").getBoolean("manual"))
        assertEquals(null, client.discovery.value.sessionId)
    }

    @Test
    fun discoversPeersSelectsByDeviceIdAndSwitchesViaANewManualSocket() = runTest {
        val transport = FakeSocketTransport()
        val client = LanSignalingClient(session(), transport, backgroundScope)
        client.start(); transport.open()
        val guest = """{"id":"guest","name":"书房电脑","temporary":true,"kind":"web"}"""
        transport.message("""{"event_id":"e","type":"lan.peers","timestamp":"t","data":{"session_id":"","data":{"peers":[$guest,{"id":"desk","name":"桌面","temporary":false,"kind":"desktop"}]}}}""")
        assertEquals(listOf("guest", "desk"), client.discovery.value.peers.map { it.id })
        assertTrue(client.discovery.value.peers.first().temporary)
        assertFalse(client.select("missing"))
        assertTrue(client.select("guest"))
        val selection = org.json.JSONObject(transport.sent.last())
        assertEquals("lan.select", selection.getString("type"))
        assertFalse(selection.has("session_id"))
        assertEquals("guest", selection.getJSONObject("data").getString("device_id"))
        transport.message("""{"event_id":"e","type":"lan.peer_online","timestamp":"t","data":{"session_id":"s","data":$guest}}""")
        assertEquals("书房电脑", client.discovery.value.target?.name)
        client.switchComputer()
        assertTrue(transport.sockets.first().closed)
        assertEquals(2, transport.sockets.size)
        transport.open()
        val ready = org.json.JSONObject(transport.sent.last()).getJSONObject("data")
        assertTrue(ready.getBoolean("manual"))
        assertTrue(ready.getBoolean("discovery"))
        assertEquals(null, client.discovery.value.target)
    }

    @Test
    fun authenticatesSendsReadyAndAcceptsServerSession() = runTest {
        val transport = FakeSocketTransport()
        val client = LanSignalingClient(session(), transport, backgroundScope, reconnectDelayMillis = 100)
        val events = mutableListOf<LanSignalEvent>()
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { client.events.toList(events) }

        client.start()
        assertEquals("wss://example.test/ws", transport.requests.single().url)
        assertEquals("Bearer token", transport.requests.single().authorization)
        transport.open()
        assertEquals("lan.ready", transport.sentTypes().single())
        assertTrue(org.json.JSONObject(transport.sent.single()).getJSONObject("data").optBoolean("discovery"))
        assertFalse(client.sendAnswer("answer-before-session"))

        transport.message("""{"event_id":"e1","type":"lan.peer_online","timestamp":"2026-08-20T00:00:00Z","data":{"session_id":"server-session","data":{}}}""")
        assertTrue(events.last() is LanSignalEvent.PeerOnline)
        transport.message("""{"event_id":"e2","type":"lan.offer","timestamp":"2026-08-20T00:00:00Z","data":{"session_id":"server-session","data":{"sdp":"browser-offer"}}}""")
        assertEquals("browser-offer", (events.last() as LanSignalEvent.Offer).sdp)
        assertTrue(client.sendAnswer("android-answer"))
        assertEquals("lan.answer", transport.sentTypes().last())
    }

    @Test
    fun sendsOnlyHostIceAndNeverLeaksFileMetadata() = runTest {
        val transport = FakeSocketTransport()
        val client = LanSignalingClient(session(), transport, backgroundScope)
        client.start(); transport.open()
        transport.message("""{"event_id":"e1","type":"lan.peer_online","timestamp":"2026-08-20T00:00:00Z","data":{"session_id":"s","data":{}}}""")

        val host = LanIceCandidate("candidate:1 1 UDP 1 phone.local 5000 typ host", "0", 0)
        assertTrue(client.sendIce(host))
        assertFalse(client.sendIce(LanIceCandidate("candidate:2 1 UDP 1 203.0.113.2 5001 typ srflx", "0", 0)))
        client.markConnected()

        val captured = transport.sent.joinToString("\n")
        assertFalse(captured.contains("filename", ignoreCase = true))
        assertFalse(captured.contains("sha256", ignoreCase = true))
        assertFalse(captured.contains("file_offer", ignoreCase = true))
        val ice = org.json.JSONObject(transport.sent[1]).getJSONObject("data")
        assertEquals("0", ice.getString("sdp_mid"))
        assertEquals(0, ice.getInt("sdp_mline_index"))
        assertEquals(listOf("lan.ready", "lan.ice", "lan.connected"), transport.sentTypes())
    }

    @Test
    fun parsesCompleteRemoteIceCandidate() = runTest {
        val transport = FakeSocketTransport()
        val client = LanSignalingClient(session(), transport, backgroundScope)
        val events = mutableListOf<LanSignalEvent>()
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { client.events.toList(events) }
        client.start(); transport.open()
        transport.message("""{"event_id":"e1","type":"lan.peer_online","timestamp":"2026-08-20T00:00:00Z","data":{"session_id":"s","data":{}}}""")
        transport.message("""{"event_id":"e2","type":"lan.ice","timestamp":"2026-08-20T00:00:00Z","data":{"session_id":"s","data":{"candidate":"candidate typ host","sdp_mid":"0","sdp_mline_index":0}}}""")

        assertEquals(LanIceCandidate("candidate typ host", "0", 0), (events.last() as LanSignalEvent.Ice).ice)
    }

    @Test
    fun staleOfflineDoesNotClearReplacementSession() = runTest {
        val transport = FakeSocketTransport()
        val client = LanSignalingClient(session(), transport, backgroundScope)
        client.start(); transport.open()
        transport.message("""{"event_id":"e1","type":"lan.peer_online","timestamp":"2026-08-20T00:00:00Z","data":{"session_id":"old","data":{}}}""")
        transport.message("""{"event_id":"e2","type":"lan.peer_online","timestamp":"2026-08-20T00:00:00Z","data":{"session_id":"new","data":{}}}""")
        transport.message("""{"event_id":"e3","type":"lan.peer_offline","timestamp":"2026-08-20T00:00:00Z","data":{"session_id":"old","data":{}}}""")

        assertTrue(client.sendAnswer("current-answer"))
    }

    @Test
    fun reportsStructuredErrorsReconnectsWaitingAndLeavesOnClose() = runTest {
        val transport = FakeSocketTransport()
        val client = LanSignalingClient(session("http://192.168.1.5:3366"), transport, backgroundScope, reconnectDelayMillis = 100)
        val events = mutableListOf<LanSignalEvent>()
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { client.events.toList(events) }
        client.start(); transport.open()
        transport.message("""{"event_id":"e1","type":"lan.peer_online","timestamp":"2026-08-20T00:00:00Z","data":{"session_id":"s","data":{}}}""")
        transport.message("""{"event_id":"e2","type":"lan.error","timestamp":"2026-08-20T00:00:00Z","data":{"code":"LAN_SESSION_BUSY"}}""")
        assertEquals("LAN_SESSION_BUSY", (events.last() as LanSignalEvent.Error).code)

        transport.closed()
        assertTrue(events.last() is LanSignalEvent.Waiting)
        advanceTimeBy(101)
        assertEquals(2, transport.requests.size)
        assertEquals("ws://192.168.1.5:3366/ws", transport.requests.last().url)
        transport.open()
        transport.message("""{"event_id":"e3","type":"lan.peer_online","timestamp":"2026-08-20T00:00:00Z","data":{"session_id":"new-s","data":{}}}""")
        assertTrue(client.restartSession())
        assertEquals(listOf("lan.ready", "lan.ready", "lan.leave", "lan.ready"), transport.sentTypes())
        transport.message("""{"event_id":"e4","type":"lan.peer_online","timestamp":"2026-08-20T00:00:00Z","data":{"session_id":"restart-s","data":{}}}""")
        client.close()
        assertEquals("lan.leave", transport.sentTypes().last())
        assertTrue(transport.sockets.last().closed)
    }

    private fun session(address: String = "https://example.test") = StoredSession(address, "android", "token")
}

private class FakeSocketTransport : LanWebSocketTransport {
    val requests = mutableListOf<LanSocketRequest>()
    val sockets = mutableListOf<FakeLanSocket>()
    val sent get() = sockets.flatMap { it.sent }
    private var listener: LanSocketListener? = null

    override fun connect(request: LanSocketRequest, listener: LanSocketListener): LanSocket {
        requests += request
        this.listener = listener
        return FakeLanSocket().also(sockets::add)
    }

    fun open() = listener!!.onOpen()
    fun message(value: String) = listener!!.onMessage(value)
    fun closed() = listener!!.onClosed()
    fun sentTypes() = sent.map { org.json.JSONObject(it).getString("type") }
}

private class FakeLanSocket : LanSocket {
    val sent = mutableListOf<String>()
    var closed = false
    override fun send(text: String): Boolean = sent.add(text)
    override fun close() { closed = true }
}
