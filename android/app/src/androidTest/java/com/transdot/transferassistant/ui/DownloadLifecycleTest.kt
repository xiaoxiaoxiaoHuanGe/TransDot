package com.transdot.transferassistant.ui

import android.net.Uri
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.transdot.transferassistant.data.ClaimedSession
import com.transdot.transferassistant.data.DownloadDestinations
import com.transdot.transferassistant.data.DownloadDocument
import com.transdot.transferassistant.data.DownloadPlan
import com.transdot.transferassistant.data.FileAttachment
import com.transdot.transferassistant.data.MessageContext
import com.transdot.transferassistant.data.MessagePage
import com.transdot.transferassistant.data.SessionStore
import com.transdot.transferassistant.data.StoredSession
import com.transdot.transferassistant.data.TimelineMessage
import com.transdot.transferassistant.data.TimelineRealtimeListener
import com.transdot.transferassistant.data.TimelineRepository
import com.transdot.transferassistant.data.TransferNotifier
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

// Real Android Main and IO dispatchers, no real account, network or storage.
@RunWith(AndroidJUnit4::class)
class DownloadLifecycleTest {
    private val item = TimelineMessage(
        id = "file-message", type = "file", batchId = null, sourceDeviceId = "other",
        sourceDeviceType = "windows_browser", textContent = null, createdAt = "2026-12-15T00:00:00Z",
        metadataExpiresAt = null,
        file = FileAttachment("test-file", "文件.txt", "text/plain", 8L, "available", null, null, "/sample", null),
    )

    @Test
    fun rapidTapsStartOneTransferAndCancellationRemovesOnlyItsPartialFile() = exercise { model, io ->
        withContext(Dispatchers.Main) {
            model.download(item)
            model.download(item)
            model.download(item.copy(id = "different"))
        }
        model.uiState.first { it.downloadProgress == .5f }
        assertEquals(item.id, model.uiState.value.downloadMessageId)
        withContext(Dispatchers.Main) {
            model.cancelDownload()
            model.cancelDownload()
        }
        val end = model.uiState.first { it.downloadMessageId == null }
        assertEquals(1, io.created)
        assertEquals(1, io.started)
        assertEquals(listOf(io.uri(1)), io.discarded)
        assertTrue(io.notifications.isEmpty())
        assertEquals("已取消下载", end.downloadNotice)
        assertFalse(end.cancellingDownload)
        assertNull(end.errorMessage)
        assertNull(end.completedDownload)

        // A later transfer can commit successfully, and late cancel is a no-op.
        io.pause = false
        withContext(Dispatchers.Main) { model.download(item) }
        val done = model.uiState.first { it.downloadMessageId == null }
        withContext(Dispatchers.Main) { model.cancelDownload() }
        assertEquals(io.uri(2), done.completedDownload?.destination)
        assertNull(done.downloadNotice)
        assertEquals(listOf(true), io.notifications)
        assertEquals(listOf(io.uri(1)), io.discarded)
    }

    @Test
    fun cancellationWhileProviderCreatesFileStillDiscardsPendingUri() = exercise { model, io ->
        io.holdProvider = true
        withContext(Dispatchers.Main) { model.download(item) }
        try {
            assertTrue(io.entered.await(5, TimeUnit.SECONDS))
            withContext(Dispatchers.Main) { model.cancelDownload() }
        } finally {
            io.release.countDown()
        }
        val end = model.uiState.first { it.downloadMessageId == null }
        assertEquals(0, io.started)
        assertNull(end.completedDownload)
        assertEquals(listOf(io.uri(1)), io.discarded)
    }

    @Test
    fun unsuccessfulDeletionDoesNotReportASuccessfulCleanup() = exercise { model, io ->
        io.deleteAllowed = false
        withContext(Dispatchers.Main) { model.download(item) }
        model.uiState.first { it.downloadProgress == .5f }
        withContext(Dispatchers.Main) { model.cancelDownload() }
        val end = model.uiState.first { it.downloadMessageId == null }
        assertEquals(1, io.discarded.size)
        assertTrue(end.downloadNotice.orEmpty().contains("未能清理"))
        assertNull(end.completedDownload)
    }

    private fun exercise(test: suspend (TimelineViewModel, FakeTransfer) -> Unit) = runBlocking {
        check(InstrumentationRegistry.getInstrumentation().targetContext.packageName == "com.transdot.transferassistant.debug")
        val io = FakeTransfer()
        val model = withContext(Dispatchers.Main) { TimelineViewModel(io, io, notifier = io, destinations = io) }
        try {
            withTimeout(12_000) { test(model, io) }
        } finally {
            io.release.countDown()
            withContext(Dispatchers.Main) { model.cancelDownload() }
        }
    }

    private class FakeTransfer : DownloadDestinations, TimelineRepository, SessionStore, TransferNotifier {
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        var pause = true
        var holdProvider = false
        var deleteAllowed = true
        var created = 0
        var started = 0
        val discarded = mutableListOf<Uri>()
        val notifications = mutableListOf<Boolean>()
        fun uri(index: Int): Uri = Uri.parse("content://fixture.invalid/download/$index")
        override fun prepare(file: FileAttachment, owner: String, saveCopy: Boolean): DownloadPlan {
            val uri = uri(++created)
            if (holdProvider) {
                entered.countDown()
                check(release.await(8, TimeUnit.SECONDS))
            }
            return DownloadPlan.New(DownloadDocument(uri, file.originalFilename, 0L, file.mimeType))
        }

        override fun discard(uri: Uri): Boolean {
            discarded.add(uri)
            return deleteAllowed
        }

        override suspend fun download(session: StoredSession, message: TimelineMessage, destination: Uri, progress: (Long, Long) -> Unit) {
            started++
            progress(4, 8)
            if (pause) awaitCancellation()
            progress(8, 8)
        }

        override fun downloadFinished(filename: String, success: Boolean) { notifications.add(success) }
        override fun uploadFinished(successCount: Int, failureCount: Int) = error("unused")
        override fun picked(file: FileAttachment, uri: Uri) = error("unused")
        override fun rememberSave(file: FileAttachment, owner: String, uri: Uri) = error("unused")
        override fun load() = StoredSession("https://fixture.invalid", "fixture", "test")
        override fun prepare() = Unit
        override fun save(session: ClaimedSession) = error("unused")
        override suspend fun list(session: StoredSession, before: String?) = MessagePage(emptyList(), null)
        override suspend fun sendText(session: StoredSession, text: String) = error("unused")
        override suspend fun delete(session: StoredSession, messageId: String) = error("unused")
        override suspend fun search(session: StoredSession, query: String) = emptyList<TimelineMessage>()
        override suspend fun context(session: StoredSession, messageId: String) = MessageContext(messageId, emptyList())
        override fun connect(session: StoredSession, listener: TimelineRealtimeListener) = error("unused")
    }
}
