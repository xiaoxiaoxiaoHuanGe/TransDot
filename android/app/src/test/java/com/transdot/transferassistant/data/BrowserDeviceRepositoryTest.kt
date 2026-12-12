package com.transdot.transferassistant.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test
import java.time.ZoneId

class BrowserDeviceRepositoryTest {
    @Test
    fun parsesDeviceListAndNullLastSeen() {
        val response = parseBrowserDevicesResponse(
            """{"devices":[{"id":"browser-1","display_name":"Office","created_at":"2026-08-30T10:00:00Z","last_seen_at":null}],"active_count":1,"maximum_count":10}""",
        )
        assertEquals(1, response.devices.size)
        assertEquals("Office", response.devices.single().displayName)
        assertNull(response.devices.single().lastSeenAt)
        assertNull(browserAuthorizationLabel(response.devices.single()))
        assertEquals(10, response.maximumCount)
    }

    @Test
    fun parsingKeepsAuthorizationModeAndExpiryChangesVisible() {
        fun parse(mode: String, expiry: String) = parseBrowserDevicesResponse(
            """{"devices":[{"id":"browser-1","display_name":"Office","created_at":"2026-08-30T10:00:00Z","authorization_mode":"$mode","authorization_expires_at":$expiry}]}""",
        ).devices.single()
        val temporary = parse("temporary", "\"2026-08-30T11:00:00Z\"")
        assertEquals("临时 · 2026-08-30 19:00 到期", browserAuthorizationLabel(temporary, ZoneId.of("Asia/Shanghai")))
        val trusted = parse("trusted", "null")
        assertNull(trusted.authorizationExpiresAt)
        assertEquals("长期信任", browserAuthorizationLabel(trusted))
    }

    @Test
    fun formatsAuthorizationDateInLocalZone() {
        assertEquals(
            "2026-08-30 18:00",
            browserAuthorizedLabel("2026-08-30T10:00:00Z", ZoneId.of("Asia/Shanghai")),
        )
    }

    @Test
    fun oldServerSpaFallbackIsTreatedAsUnsupported() {
        assertThrows(BrowserDeviceFailure.Unsupported::class.java) {
            parseBrowserDevicesResponseOrUnsupported("<!doctype html><title>TransDot</title>")
        }
    }

    @Test
    fun formatsRecentUsageForNeverTodayAndOlderDates() {
        val utc = ZoneId.of("UTC")
        assertEquals("刚刚授权", browserLastSeenLabel(null, "2026-08-30T12:00:00Z", utc))
        assertEquals("今天 11:20", browserLastSeenLabel("2026-08-30T11:20:00Z", "2026-08-30T12:00:00Z", utc))
        assertEquals("2026-08-29", browserLastSeenLabel("2026-08-29T11:20:00Z", "2026-08-30T12:00:00Z", utc))
    }
}
