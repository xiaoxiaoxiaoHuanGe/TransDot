package com.transdot.transferassistant.data

import java.io.ByteArrayOutputStream
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import okhttp3.Request
import org.junit.Assert.*
import org.junit.Test

class DownloadTransferTest {
    @Test fun progressReportsTheFinalSizeWithoutNotifyingOnEverySmallWrite() {
        // A provider can return short reads, regardless of the requested buffer.
        val bytes = ByteArray(2 * 1024 * 1024) { it.toByte() }
        val input = object : java.io.ByteArrayInputStream(bytes) {
            override fun read(buffer: ByteArray, off: Int, len: Int) = super.read(buffer, off, minOf(len, 1024))
        }
        val output = ByteArrayOutputStream()
        val updates = mutableListOf<Long>()
        copyDownload(input, output, bytes.size.toLong(), {}) { size, _ -> updates.add(size) }
        assertArrayEquals(bytes, output.toByteArray())
        assertEquals(bytes.size.toLong(), updates.last())
        assertTrue(updates.zipWithNext().all { it.first < it.second })
        assertTrue("Received ${updates.size} callbacks", updates.size <= 102)
    }

    @Test fun duplicateNamesAreComparedCaseInsensitivelyAndCopiesAreNumbered() {
        assertEquals("plan (2).pdf", allocateDocumentName("plan.pdf", setOf("Plan.PDF", "plan (1).pdf")))
    }

    @Test fun shortAndLongDownloadsCannotBeReportedAsComplete() {
        for (n in listOf(1, 3)) {
            assertThrows(IOException::class.java) {
                copyDownload(ByteArray(n).inputStream(), ByteArrayOutputStream(), 2, {}, { _, _ -> })
            }
        }
        val out = ByteArrayOutputStream()
        copyDownload("ok".byteInputStream(), out, 2, {}, { _, _ -> })
        assertEquals("ok", out.toString())
    }

    @Test fun interruptionStopsBeforeAnotherWrite() {
        val out = ByteArrayOutputStream()
        val src = ByteArray(1024 * 1024)
        assertThrows(CancellationException::class.java) {
            copyDownload(src.inputStream(), out, src.size.toLong(), {
                if (out.size() > 0) throw CancellationException()
            }, { _, _ -> })
        }
        assertTrue(out.size() in 1 until src.size)
    }

    @Test fun cancellingDuringBlockedReadCancelsTheActualHttpCall() = runBlocking {
        val started = CompletableDeferred<Unit>()
        val client = OkHttpClient.Builder().addInterceptor { chain ->
            started.complete(Unit)
            val end = System.nanoTime() + 5_000_000_000L
            while (!chain.call().isCanceled() && System.nanoTime() < end) Thread.sleep(5)
            throw IOException("stopped")
        }.build()
        val call = client.newCall(Request.Builder().url("https://example.invalid/").build())
        val job = launch(Dispatchers.IO) { call.consumeDownload { _, _ -> fail("unexpected response") } }
        withTimeout(2000) { started.await(); job.cancelAndJoin() }
        assertTrue(call.isCanceled())
    }
}
