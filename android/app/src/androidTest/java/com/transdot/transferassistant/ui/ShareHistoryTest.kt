package com.transdot.transferassistant.ui

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.transdot.transferassistant.data.StoredSession
import com.transdot.transferassistant.ui.theme.ThemeMode
import com.transdot.transferassistant.ui.theme.TransferAssistantTheme
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ShareHistoryTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()

    @Test fun chooseOneTemporaryDeviceAndSendOnlySelectedIds() {
        ServerSocket(0, 2, InetAddress.getByName("127.0.0.1")).use { server ->
            val sent = AtomicReference<String>()
            val notice = AtomicReference<String>()
            val worker = thread(isDaemon = true) {
                repeat(2) {
                    server.accept().use { client ->
                        client.soTimeout = 8000
                        val input = client.getInputStream().bufferedReader()
                        val request = input.readLine()
                        var length = 0
                        while (true) {
                            val header = input.readLine() ?: break
                            if (header.isEmpty()) break
                            if (header.startsWith("Content-Length:", true)) length = header.substringAfter(':').trim().toInt()
                        }
                        val json = if (request.startsWith("GET /api/v1/devices/browsers ")) {
                            """{"devices":[{"id":"permanent","display_name":"Trusted","created_at":"2025","authorization_mode":"trusted"},{"id":"visitor","display_name":"Guest","created_at":"2025","authorization_mode":"temporary","authorization_expires_at":"2030-12-01T10:00:00Z"}]}"""
                        } else {
                            check(request.startsWith("POST /api/v1/history/share "))
                            sent.set(buildString { repeat(length) { append(input.read().toChar()) } })
                            """{"added":2}"""
                        }
                        client.getOutputStream().write(("HTTP/1.1 200 OK\r\nContent-Length: ${json.length}\r\nConnection: close\r\nContent-Type: application/json\r\n\r\n$json").toByteArray())
                    }
                }
            }
            val session = StoredSession("http://127.0.0.1:${server.localPort}","test","dummy")
            rule.setContent {
                TransferAssistantTheme(ThemeMode.Light) {
                    ShareHistoryDialog(session,listOf("one","three"),{}) { notice.set(it) }
                }
            }
            rule.waitUntil(12000) { rule.onAllNodesWithText("Guest").fetchSemanticsNodes().isNotEmpty() }
            rule.onNodeWithText("Trusted").assertDoesNotExist()
            rule.onNodeWithText("确认共享").assertIsNotEnabled()
            rule.onNodeWithText("Guest").performClick()
            rule.onNodeWithText("确认共享").assertIsEnabled().performClick()
            rule.waitUntil(12000) { notice.get() != null }
            worker.join(2000)
            val data = JSONObject(sent.get())
            assertEquals("visitor",data.getString("device_id"))
            assertEquals("""["one","three"]""", data.getJSONArray("message_ids").toString())
        }
    }
}
