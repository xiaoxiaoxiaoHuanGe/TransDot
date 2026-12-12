package com.transdot.transferassistant.ui

import android.net.Uri
import com.transdot.transferassistant.data.ClaimedSession
import com.transdot.transferassistant.data.MessageContext
import com.transdot.transferassistant.data.MessagePage
import com.transdot.transferassistant.data.RealtimeConnection
import com.transdot.transferassistant.data.SessionStore
import com.transdot.transferassistant.data.StoredSession
import com.transdot.transferassistant.data.TimelineEvent
import com.transdot.transferassistant.data.TimelineMessage
import com.transdot.transferassistant.data.TimelineRealtimeListener
import com.transdot.transferassistant.data.TimelineRepository
import com.transdot.transferassistant.data.UploadProgress
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class TimelineViewModelTest {
    @Test
    fun cancellingEditRestoresDraftAndRealtimeUpdatesText() = runTest(dispatcher.scheduler) {
        val original = message("message-1", "original", "android_master")
        val repository = FakeTimelineRepository(original)
        val model = TimelineViewModel(repository, FakeSessionStore())
        model.start()
        dispatcher.scheduler.advanceUntilIdle()
        model.updateDraft("unsent draft")
        model.beginEdit(original)
        assertEquals("original", model.uiState.value.draft)
        model.updateDraft("changed")
        model.cancelEdit()
        assertEquals("unsent draft", model.uiState.value.draft)
        repository.emit(TimelineEvent.Updated(original.copy(textContent = "remote edit", revision = 1)))
        dispatcher.scheduler.advanceUntilIdle()
        assertEquals("remote edit", model.uiState.value.messages.first().textContent)
        model.stop()
    }
    private val dispatcher = StandardTestDispatcher()

    @Before
    fun setUp() {
        Dispatchers.setMain(dispatcher)
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    @Test
    fun realtimeOpeningDuringInitialLoadFetchesMessagesFromBeforeSubscription() = runTest(dispatcher.scheduler) {
        val firstResponse = CompletableDeferred<Unit>()
        val repository = FakeTimelineRepository(message("message-1", "initial", "windows_browser"), firstResponse)
        val model = TimelineViewModel(repository, FakeSessionStore())
        model.start()
        dispatcher.scheduler.runCurrent()

        // The first snapshot has already been taken, but the socket isn't subscribed yet.
        repository.current += message("message-2", "in the gap", "windows_browser")
        repository.openRealtime()
        dispatcher.scheduler.runCurrent()
        firstResponse.complete(Unit)
        dispatcher.scheduler.advanceUntilIdle()

        assertEquals(listOf("message-1", "message-2"), model.uiState.value.messages.map { it.id })
        assertEquals(2, repository.listCalls)
        model.stop()
    }

    @Test
    fun deviceReplacementPreventsPendingPostConnectRefresh() = runTest(dispatcher.scheduler) {
        val firstResponse = CompletableDeferred<Unit>()
        val repository = FakeTimelineRepository(message("message-1", "initial", "windows_browser"), firstResponse)
        val model = TimelineViewModel(repository, FakeSessionStore())
        model.start()
        dispatcher.scheduler.runCurrent()
        repository.openRealtime()
        repository.emit(TimelineEvent.DeviceReplaced)
        dispatcher.scheduler.runCurrent()
        firstResponse.complete(Unit)
        dispatcher.scheduler.advanceUntilIdle()

        assertTrue(model.uiState.value.credentialInvalid)
        assertEquals(TimelineConnectionState.Offline, model.uiState.value.connectionState)
        assertEquals(1, repository.listCalls)
    }

    @Test
    fun realtimeSendDeleteSearchAndLocateReconcileState() = runTest(dispatcher.scheduler) {
        val initial = message("message-1", "from server", "android_master")
        val repository = FakeTimelineRepository(initial)
        val viewModel = TimelineViewModel(repository, FakeSessionStore())

        viewModel.start()
        dispatcher.scheduler.advanceUntilIdle()
        repository.openRealtime()
        dispatcher.scheduler.advanceUntilIdle()

        assertEquals(listOf("message-1"), viewModel.uiState.value.messages.map(TimelineMessage::id))
        assertEquals(TimelineConnectionState.Connected, viewModel.uiState.value.connectionState)

        val realtime = message("message-2", "from windows", "windows_browser")
        repository.emit(TimelineEvent.Created(realtime))
        dispatcher.scheduler.advanceUntilIdle()
        assertEquals(listOf("message-1", "message-2"), viewModel.uiState.value.messages.map(TimelineMessage::id))

        viewModel.updateDraft("new android text")
        viewModel.sendText()
        dispatcher.scheduler.advanceUntilIdle()
        assertEquals("new android text", repository.sentText)
        assertEquals("", viewModel.uiState.value.draft)
        assertTrue(viewModel.uiState.value.messages.any { it.id == "message-sent" })

        viewModel.openSearch()
        viewModel.updateSearchQuery("windows")
        viewModel.search()
        dispatcher.scheduler.advanceUntilIdle()
        assertEquals(listOf("message-2"), viewModel.uiState.value.searchResults.map(TimelineMessage::id))
        viewModel.locate("message-2")
        dispatcher.scheduler.advanceUntilIdle()
        assertFalse(viewModel.uiState.value.searchOpen)
        assertEquals("message-2", viewModel.uiState.value.highlightedMessageId)

        val sent = viewModel.uiState.value.messages.first { it.id == "message-sent" }
        viewModel.requestDelete(listOf(realtime, sent))
        viewModel.confirmDelete()
        dispatcher.scheduler.advanceUntilIdle()
        assertEquals(listOf("message-2", "message-sent"), repository.deletedIDs)
        assertFalse(viewModel.uiState.value.messages.any { it.id == "message-2" })
        assertFalse(viewModel.uiState.value.messages.any { it.id == "message-sent" })

        viewModel.stop()
        assertTrue(repository.connectionClosed)
    }

    @Test
    fun retryUploadContainsOnlyFilesThatDidNotComplete() = runTest(dispatcher.scheduler) {
        val repository = RetryTimelineRepository()
        val viewModel = TimelineViewModel(repository, FakeSessionStore())
        val files = listOf(Uri.EMPTY, Uri.EMPTY)

        viewModel.uploadFiles(files)
        dispatcher.scheduler.advanceUntilIdle()

        assertEquals(1, viewModel.uiState.value.retryUploadUris.size)
        viewModel.retryUpload()
        dispatcher.scheduler.advanceUntilIdle()
        assertEquals(listOf(2, 1), repository.uploadBatchSizes)
    }

    @Test
    fun deviceRealtimeEventRequestsDeviceListRefresh() = runTest(dispatcher.scheduler) {
        val repository = FakeTimelineRepository(message("message-1", "hello", "windows_browser"))
        val viewModel = TimelineViewModel(repository, FakeSessionStore())
        viewModel.start()
        dispatcher.scheduler.advanceUntilIdle()
        repository.emit(TimelineEvent.DeviceListChanged("browser-1", "办公室电脑"))
        dispatcher.scheduler.advanceUntilIdle()
        assertEquals(1, viewModel.uiState.value.deviceListRevision)
        assertEquals("办公室电脑", viewModel.uiState.value.messages.single().sourceDeviceName)
    }

    private class FakeTimelineRepository(
        initial: TimelineMessage,
        private val firstResponse: CompletableDeferred<Unit>? = null,
    ) : TimelineRepository {
        var current = listOf(initial)
        var listCalls = 0
        private var listener: TimelineRealtimeListener? = null
        var sentText: String? = null
        val deletedIDs = mutableListOf<String>()
        var connectionClosed = false

        override suspend fun list(session: StoredSession, before: String?): MessagePage {
            val snapshot = MessagePage(current, null)
            if (++listCalls == 1) firstResponse?.await()
            return snapshot
        }

        override suspend fun sendText(session: StoredSession, text: String): TimelineMessage {
            sentText = text
            return message("message-sent", text, "android_master").also { current = current + it }
        }

        override suspend fun delete(session: StoredSession, messageId: String) {
            deletedIDs += messageId
            current = current.filterNot { it.id == messageId }
        }

        override suspend fun search(session: StoredSession, query: String) =
            current.filter { it.textContent?.contains(query) == true }

        override suspend fun context(session: StoredSession, messageId: String) =
            MessageContext(messageId, current)

        override fun connect(session: StoredSession, listener: TimelineRealtimeListener): RealtimeConnection {
            this.listener = listener
            return object : RealtimeConnection {
                override fun close() {
                    connectionClosed = true
                }
            }
        }

        fun openRealtime() = listener?.onOpen() ?: Unit
        fun emit(event: TimelineEvent) {
            when (event) {
                is TimelineEvent.Created -> current = (current + event.message).distinctBy(TimelineMessage::id)
                is TimelineEvent.Deleted -> current = current.filterNot { it.id == event.messageId }
                else -> Unit
            }
            listener?.onEvent(event)
        }
    }

    private class RetryTimelineRepository : TimelineRepository {
        val uploadBatchSizes = mutableListOf<Int>()

        override suspend fun list(session: StoredSession, before: String?) = MessagePage(emptyList(), null)
        override suspend fun sendText(session: StoredSession, text: String) = error("unused")
        override suspend fun delete(session: StoredSession, messageId: String) = Unit
        override suspend fun search(session: StoredSession, query: String) = emptyList<TimelineMessage>()
        override suspend fun context(session: StoredSession, messageId: String) = MessageContext(messageId, emptyList())
        override fun connect(session: StoredSession, listener: TimelineRealtimeListener) = object : RealtimeConnection { override fun close() = Unit }

        override suspend fun upload(session: StoredSession, uris: List<Uri>, progress: (UploadProgress) -> Unit): List<TimelineMessage> {
            uploadBatchSizes += uris.size
            progress(UploadProgress("upload-1", "first", 1, 1, "complete", sourceUri = uris.first(), sourceIndex = 0))
            if (uploadBatchSizes.size == 1) error("second file failed")
            return emptyList()
        }
    }

    private class FakeSessionStore : SessionStore {
        override fun load() = StoredSession(
            serverAddress = "https://transfer.example.com",
            deviceId = "master-1",
            masterToken = "master-token",
        )

        override fun prepare() = Unit
        override fun save(session: ClaimedSession) = Unit
    }

    private companion object {
        fun message(id: String, text: String, sourceType: String) = TimelineMessage(
            id = id,
            type = "text",
            batchId = null,
            sourceDeviceId = if (sourceType == "android_master") "master-1" else "browser-1",
            sourceDeviceType = sourceType,
            textContent = text,
            createdAt = "2026-08-12T10:00:${id.takeLast(1).filter(Char::isDigit).ifEmpty { "0" }}.000000000Z",
            metadataExpiresAt = null,
        )
    }
}
