package com.transdot.transferassistant.data

import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.net.InetSocketAddress
import java.util.concurrent.LinkedBlockingQueue

class PairingRepositoryTest {
    private val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
    private val repository = NetworkPairingRepository(allowCleartext = true)
    private val session = StoredSession("http://127.0.0.1:${server.address.port}", "master-1", "test-token")
    private val credential = PairingCredential.Code("538219")
    private val approvals = LinkedBlockingQueue<JSONObject>()
    @Volatile private var info = """{"capabilities":["pairing_authorization_v1"]}"""

    @Before
    fun startServer() {
        server.createContext("/api/v1/instance/info") { exchange ->
            val bytes = info.toByteArray()
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.createContext("/api/v1/pairing/approve") { exchange ->
            approvals.add(JSONObject(exchange.requestBody.bufferedReader().use { it.readText() }))
            val bytes = """{"status":"approved"}""".toByteArray()
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.start()
    }

    @After
    fun stopServer() = server.stop(0)

    @Test
    fun ordinaryApprovalIsExplicitlyTemporary() = runBlocking {
        repository.approve(session, credential, false)
        val body = approvals.remove()
        assertEquals("538219", body.getString("pairing_code"))
        assertEquals("temporary", body.optString("authorization_mode"))
    }

    @Test
    fun trustedQrSendsTheModeWithItsSession() = runBlocking {
        repository.approve(session, PairingCredential.QR("session-1", "test-secret"), false, PairingAuthorization.Trusted)
        val body = approvals.remove()
        assertEquals("session-1", body.getString("session_id"))
        assertEquals("trusted", body.getString("authorization_mode"))
    }

    @Test
    fun downgradedServerCannotSilentlyApproveAOneHourRequestAsPermanent() = runBlocking {
        assertTrue(repository.supportsAuthorization(session))
        info = """{"capabilities":["history_access_v1"]}"""
        assertTrue(runCatching { repository.approve(session, credential, false) }.isFailure)
        assertTrue(approvals.isEmpty())
    }

    @Test
    fun explicitOldServerApprovalOnlySendsLegacyFields() = runBlocking {
        info = """{"capabilities":["multi_browser_v1"]}"""
        assertFalse(repository.supportsAuthorization(session))
        repository.approve(session, credential, false, PairingAuthorization.Legacy)
        val body = approvals.remove()
        assertFalse(body.has("authorization_mode"))
        assertEquals("538219", body.getString("pairing_code"))
    }
}
