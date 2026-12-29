package com.transdot.transferassistant.ui

import android.net.Uri
import com.transdot.transferassistant.data.ClaimedSession
import com.transdot.transferassistant.data.MessageContext
import com.transdot.transferassistant.data.MessagePage
import com.transdot.transferassistant.data.RealtimeConnection
import com.transdot.transferassistant.data.SessionStore
import com.transdot.transferassistant.data.StoredSession
import com.transdot.transferassistant.data.TimelineEvent
import com.transdot.transferassistant.data.TimelineFailure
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
    fun deferredSharePreservesTheDraftRestoredAfterEditing() {
        assertEquals("分享文字", appendSharedText("", "分享文字"))
        assertEquals("原草稿\n分享文字", appendSharedText("原草稿", "分享文字"))
        assertEquals("原草稿\n  新内容", appendSharedText("原草稿\n", "  新内容"))
    }

    @Test
    fun editCannotReplaceAnUnfinishedEditAndSavingRestoresTheOriginalDraft() = runTest(dispatcher.scheduler) {
        val first = message("msg-1", "第一条", "windows_browser")
        val second = message("msg-2", "第二条", "android_master")
        val repo = FakeTimelineRepository(first).apply { current = listOf(first, second) }
        val vm = TimelineViewModel(repo, FakeSessionStore())
        vm.start()
        dispatcher.scheduler.advanceUntilIdle()
        vm.updateDraft("还没发送")
        vm.beginEdit(first)
        vm.updateDraft("改过的第一条")
        vm.beginEdit(second)
        assertEquals(first.id, vm.uiState.value.editing?.id)
        assertEquals("改过的第一条", vm.uiState.value.draft)
        vm.sendText()
        dispatcher.scheduler.advanceUntilIdle()
        assertEquals("还没发送", vm.uiState.value.draft)
        assertEquals("改过的第一条", vm.uiState.value.messages.first().textContent)
        assertEquals(null, vm.uiState.value.editing)
        vm.stop()
    }

    @Test
    fun reconnectRespectsSnapshotMembershipWithoutRollingBackAnEdit() = runTest(dispatcher.scheduler) {
        val old = message("note", "初始内容", "windows_browser").copy(revision = 1)
        val newer = old.copy(textContent = "实时修改", revision = 3)
        val repo = FakeTimelineRepository(old)
        val vm = TimelineViewModel(repo, FakeSessionStore())
        vm.start()
        dispatcher.scheduler.advanceUntilIdle()
        repo.emit(TimelineEvent.Updated(newer))
        dispatcher.scheduler.advanceUntilIdle()
        vm.stop()
        repo.current = listOf(old)
        vm.start()
        dispatcher.scheduler.advanceUntilIdle()
        assertEquals(listOf(newer), vm.uiState.value.messages)
        vm.stop()
        repo.current = emptyList()
        vm.start()
        dispatcher.scheduler.advanceUntilIdle()
        assertTrue(vm.uiState.value.messages.isEmpty())
        vm.stop()
    }

    @Test
    fun ordersNanosecondEventsAndOverlappingPagesWithoutLosingRevisions() {
        fun at(id: String, time: String) = message(id, id, "android_master")
            .copy(createdAt = "2026-08-10T10:00:${time}Z", revision = 2)
        val first = at("z", "00")
        val second = at("y", "00.000000001")
        val third = at("x", "00.1")
        val fourth = at("a", "00.100000001")
        val ordered = listOf(first, second, third, fourth)
        val merged = mergeTimeline(listOf(second, third), listOf(fourth, first, second.copy(revision = 1)))
        assertEquals(ordered, merged)
        assertEquals(ordered, mergeTimeline(listOf(first, third, fourth), listOf(second)))
        assertTrue(merged === mergeTimeline(merged, listOf(second)))
    }

    @Test
    fun lateCreationAndEditNeverReplaceANewerRevision() = runTest(dispatcher.scheduler) {
        val latest = message("existing", "最新", "windows_browser").copy(revision = 4)
        val repo = FakeTimelineRepository(latest)
        val vm = TimelineViewModel(repo, FakeSessionStore())
        vm.start()
        dispatcher.scheduler.advanceUntilIdle()
        val old = latest.copy(textContent = "旧版", revision = 1)
        repo.emit(TimelineEvent.Created(old))
        repo.emit(TimelineEvent.Updated(old))
        dispatcher.scheduler.advanceUntilIdle()
        assertEquals(listOf(latest), vm.uiState.value.messages)
        val newer = latest.copy(textContent = "最新修改", revision = 5)
        repo.emit(TimelineEvent.Updated(newer))
        dispatcher.scheduler.advanceUntilIdle()
        assertEquals(listOf(newer), vm.uiState.value.messages)
        vm.stop()
    }

    @Test
    fun remoteRemovalDuringEditingKeepsOriginalDraftAndUnsavedChanges() = runTest(dispatcher.scheduler) {
        val first = message("msg-1", "原文", "windows_browser")
        val repo = FakeTimelineRepository(first)
        val vm = TimelineViewModel(repo, FakeSessionStore())
        vm.start()
        dispatcher.scheduler.advanceUntilIdle()
        vm.updateDraft("之前的草稿")
        vm.beginEdit(first)
        vm.updateDraft("编辑未保存")
        repo.emit(TimelineEvent.Deleted(first.id))
        dispatcher.scheduler.advanceUntilIdle()
        assertEquals(null, vm.uiState.value.editing)
        assertEquals("之前的草稿\n编辑未保存", vm.uiState.value.draft)
        vm.stop()
    }

    @Test
    fun deletingDeduplicatesAndRequiresConfirmationAndCanRetryAfterPartialSuccess() = runTest(dispatcher.scheduler) {
        val first = message("msg-1", "第一条", "windows_browser")
        val second = message("msg-2", "第二条", "android_master")
        val repo = FakeTimelineRepository(first).apply {
            current = listOf(first, second)
            failOnce = second.id
        }
        val vm = TimelineViewModel(repo, FakeSessionStore())
        vm.start()
        dispatcher.scheduler.advanceUntilIdle()
        vm.requestDelete(listOf(first))
        vm.cancelDelete()
        vm.confirmDelete()
        dispatcher.scheduler.advanceUntilIdle()
        assertTrue(repo.deletedIDs.isEmpty())
        vm.requestDelete(listOf(first, first, second))
        assertEquals(listOf(first, second), vm.uiState.value.deleteTargets)
        assertTrue(repo.deletedIDs.isEmpty())
        vm.confirmDelete()
        vm.confirmDelete()
        dispatcher.scheduler.advanceUntilIdle()
        assertEquals(listOf(second), vm.uiState.value.messages)
        assertEquals(listOf(second), vm.uiState.value.deleteTargets)
        assertTrue(vm.uiState.value.errorMessage != null)
        vm.confirmDelete()
        dispatcher.scheduler.advanceUntilIdle()
        assertEquals(listOf(first.id, second.id, second.id), repo.deletedIDs)
        assertTrue(vm.uiState.value.deleteTargets.isEmpty())
        assertEquals(null, vm.uiState.value.errorMessage)
        vm.stop()
    }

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
        assertTrue("An invalidated device must not display an old response", model.uiState.value.messages.isEmpty())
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
    fun onlyOversizedFilesLoseRetryWhenPreflightRejectsWholeBatch() = runTest(dispatcher.scheduler) {
        val repo = RetryTimelineRepository(sizes = listOf(123L, 314_572_801L, 314_572_800L))
        val vm = TimelineViewModel(repo, FakeSessionStore())
        vm.uploadFiles(listOf(Uri.EMPTY, Uri.EMPTY, Uri.EMPTY))
        dispatcher.scheduler.advanceUntilIdle()
        val state = vm.uiState.value
        assertEquals(listOf(true, false, true), state.uploads.map { it.canRetry })
        assertEquals(2, state.retryUploadUris.size)
        assertTrue(state.uploads[1].error.orEmpty().contains("300 MiB"))
    }

    @Test
    fun oversizedUploadCanBeDismissedWithoutBlockingQueuedItems() = runTest(dispatcher.scheduler) {
        val repo = RetryTimelineRepository(TimelineFailure.Invalid("413", canRetry = false))
        val vm = TimelineViewModel(repo, FakeSessionStore())
        vm.uploadFiles(listOf(Uri.EMPTY, Uri.EMPTY, Uri.EMPTY))
        dispatcher.scheduler.advanceUntilIdle()
        val (failed, waiting) = vm.uiState.value.uploads
        assertFalse(failed.canRetry)
        assertTrue(waiting.canRetry)
        vm.retryUpload(failed.uploadId)
        vm.dismissUpload(failed.uploadId)
        assertEquals(listOf(waiting), vm.uiState.value.uploads)
        assertEquals(listOf(3), repo.uploadBatchSizes)
    }

    @Test
    fun failureOnlyKeepsUnsentItemsAndMarksInterruptedCardsAsFailed() = runTest(dispatcher.scheduler) {
        val repository = RetryTimelineRepository()
        val vm = TimelineViewModel(repository, FakeSessionStore())
        vm.uploadFiles(listOf(Uri.EMPTY, Uri.EMPTY, Uri.EMPTY))
        dispatcher.scheduler.advanceUntilIdle()
        val state = vm.uiState.value
        assertFalse(state.isUploading)
        assertEquals(2, state.uploads.size)
        assertTrue(state.uploads.all { it.state == "failed" })
        assertEquals("示例.html", state.uploads.first().filename)
        assertTrue(state.uploads.first().error.orEmpty().contains("403"))
        assertEquals(2, state.retryUploadUris.size)
    }

    @Test
    fun removeOnlyTheChosenFailedUploadAndIgnoreLateProgress() = runTest(dispatcher.scheduler) {
        val repository = RetryTimelineRepository()
        val vm = TimelineViewModel(repository, FakeSessionStore())
        vm.updateDraft("草稿")
        vm.uploadFiles(listOf(Uri.EMPTY, Uri.EMPTY, Uri.EMPTY))
        dispatcher.scheduler.advanceUntilIdle()
        val (failed, waiting) = vm.uiState.value.uploads
        vm.dismissUpload(failed.uploadId)
        vm.dismissUpload(failed.uploadId)
        repository.lastProgress?.invoke(failed.copy(state = "uploading"))
        assertEquals(listOf(waiting), vm.uiState.value.uploads)
        assertEquals(1, vm.uiState.value.retryUploadUris.size)
        vm.retryUpload(failed.uploadId)
        assertEquals(listOf(3), repository.uploadBatchSizes)
        vm.retryUpload(waiting.uploadId)
        dispatcher.scheduler.advanceUntilIdle()
        assertEquals(listOf(3, 1), repository.uploadBatchSizes)
        assertTrue(vm.uiState.value.uploads.isEmpty())
        assertTrue(vm.uiState.value.retryUploadUris.isEmpty())
        assertEquals("草稿", vm.uiState.value.draft)
    }

    @Test
    fun retryOneItemAndKeepUnrelatedFailuresUntilDismissed() = runTest(dispatcher.scheduler) {
        val repository = RetryTimelineRepository()
        val vm = TimelineViewModel(repository, FakeSessionStore())
        vm.uploadFiles(listOf(Uri.EMPTY, Uri.EMPTY, Uri.EMPTY))
        dispatcher.scheduler.advanceUntilIdle()
        val (failed, waiting) = vm.uiState.value.uploads
        val stale = repository.lastProgress
        vm.retryUpload(waiting.uploadId)
        stale?.invoke(failed.copy(state = "complete"))
        dispatcher.scheduler.advanceUntilIdle()
        assertEquals(listOf(3, 1), repository.uploadBatchSizes)
        assertEquals(listOf(failed), vm.uiState.value.uploads)
        vm.dismissUpload(failed.uploadId)
        assertTrue(vm.uiState.value.uploads.isEmpty())
        assertTrue(vm.uiState.value.retryUploadUris.isEmpty())
        assertEquals(null, vm.uiState.value.errorMessage)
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
        var failOnce: String? = null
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

        override suspend fun edit(session: StoredSession, message: TimelineMessage, text: String): TimelineMessage {
            val updated = message.copy(textContent = text, revision = message.revision + 1)
            current = current.map { if (it.id == message.id) updated else it }
            return updated
        }

        override suspend fun delete(session: StoredSession, messageId: String) {
            deletedIDs += messageId
            if (failOnce == messageId) {
                failOnce = null
                throw TimelineFailure.Server("暂时无法删除")
            }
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

    private class RetryTimelineRepository(
        val rejection: TimelineFailure = TimelineFailure.Server("服务器请求失败（HTTP 403）。"),
        val sizes: List<Long> = emptyList(),
    ) : TimelineRepository {
        val uploadBatchSizes = mutableListOf<Int>()
        var lastProgress: ((UploadProgress) -> Unit)? = null

        override suspend fun list(session: StoredSession, before: String?) = MessagePage(emptyList(), null)
        override suspend fun sendText(session: StoredSession, text: String) = error("unused")
        override suspend fun delete(session: StoredSession, messageId: String) = Unit
        override suspend fun search(session: StoredSession, query: String) = emptyList<TimelineMessage>()
        override suspend fun context(session: StoredSession, messageId: String) = MessageContext(messageId, emptyList())
        override fun connect(session: StoredSession, listener: TimelineRealtimeListener) = object : RealtimeConnection { override fun close() = Unit }

        override suspend fun upload(session: StoredSession, uris: List<Uri>, progress: (UploadProgress) -> Unit): List<TimelineMessage> {
            uploadBatchSizes += uris.size
            lastProgress = progress
            if (sizes.isNotEmpty()) {
                sizes.forEachIndexed { index, size ->
                    progress(UploadProgress("id-$index", "file", 0, size, "queued", sourceIndex = index))
                }
                throw TimelineFailure.Invalid("单个文件不能超过 300 MiB。", canRetry = false)
            }
            progress(UploadProgress("upload-1", "first", 1, 1, "complete", sourceUri = uris.first(), sourceIndex = 0))
            if (uploadBatchSizes.size == 1) {
                progress(UploadProgress("upload-2", "示例.html", 1, 1, "uploading", sourceUri = uris[1], sourceIndex = 1))
                throw rejection
            }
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
