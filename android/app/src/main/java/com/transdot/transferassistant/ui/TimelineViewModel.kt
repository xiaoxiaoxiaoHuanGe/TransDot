package com.transdot.transferassistant.ui

import android.graphics.Bitmap
import android.net.Uri
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import com.transdot.transferassistant.data.MessageContext
import com.transdot.transferassistant.data.RealtimeConnection
import com.transdot.transferassistant.data.SessionStore
import com.transdot.transferassistant.data.StoredSession
import com.transdot.transferassistant.data.TimelineEvent
import com.transdot.transferassistant.data.TimelineFailure
import com.transdot.transferassistant.data.TimelineMessage
import com.transdot.transferassistant.data.TimelineRealtimeListener
import com.transdot.transferassistant.data.TimelineRepository
import com.transdot.transferassistant.data.TransferNotifier
import com.transdot.transferassistant.data.UploadProgress
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

enum class TimelineConnectionState {
    Connecting,
    Connected,
    Offline,
}

internal fun appendSharedText(draft: String, shared: String): String =
    if (draft.isEmpty() || draft.endsWith('\n')) draft + shared else "$draft\n$shared"

data class CompletedDownload(val message: TimelineMessage, val destination: Uri)

data class TimelineUiState(
    val messages: List<TimelineMessage> = emptyList(),
    val nextBefore: String? = null,
    val draft: String = "",
    val editing: TimelineMessage? = null,
    val isInitialLoading: Boolean = true,
    val isLoadingOlder: Boolean = false,
    val isSending: Boolean = false,
    val connectionState: TimelineConnectionState = TimelineConnectionState.Connecting,
    val errorMessage: String? = null,
    val searchOpen: Boolean = false,
    val searchQuery: String = "",
    val searchResults: List<TimelineMessage> = emptyList(),
    val isSearching: Boolean = false,
    val highlightedMessageId: String? = null,
    val deleteTargets: List<TimelineMessage> = emptyList(),
    val isDeleting: Boolean = false,
    val credentialInvalid: Boolean = false,
    val uploads: List<UploadProgress> = emptyList(),
    val isUploading: Boolean = false,
    val retryUploadUris: Map<String, Uri> = emptyMap(),
    val uploadSucceeded: Boolean = false,
    val downloadMessageId: String? = null,
    val downloadProgress: Float? = null,
    val completedDownload: CompletedDownload? = null,
    val deviceListRevision: Int = 0,
)

class TimelineViewModel(
    private val repository: TimelineRepository,
    sessionStore: SessionStore,
    private val notifier: TransferNotifier = TransferNotifier.None,
) : ViewModel() {
    private val session: StoredSession? = sessionStore.load()
    private val mutableUiState = MutableStateFlow(
        TimelineUiState(
            errorMessage = if (session == null) "Android Master 凭据不可用。" else null,
            credentialInvalid = session == null,
        ),
    )
    val uiState: StateFlow<TimelineUiState> = mutableUiState.asStateFlow()

    private var savedDraft = ""
    fun beginEdit(message: TimelineMessage) {
        val state = mutableUiState.value
        if (state.isSending || state.editing != null || state.isDeleting || state.deleteTargets.isNotEmpty()) return
        val current = state.messages.firstOrNull { it.id == message.id && it.type == "text" } ?: return
        savedDraft = state.draft
        mutableUiState.update { it.copy(editing = current, draft = current.textContent.orEmpty(), errorMessage = null) }
    }
    fun cancelEdit() {
        if (mutableUiState.value.isSending || mutableUiState.value.editing == null) return
        mutableUiState.update { it.copy(editing = null, draft = savedDraft, errorMessage = null) }
        savedDraft = ""
    }
    private var started = false
    private var connection: RealtimeConnection? = null
    private var connectionGeneration = 0
    private var reconnectAttempt = 0
    private var reconnectJob: Job? = null
    private var refreshJob: Job? = null
    private var synchronizationInProgress = false
    private val bufferedEvents = mutableListOf<TimelineEvent>()
    private var nextUploadBatch = 0L

    fun start() {
        if (started || session == null) return
        started = true
        refreshLatest()
        connectRealtime()
    }

    fun stop() {
        if (!started) return
        started = false
        connectionGeneration += 1
        reconnectJob?.cancel()
        reconnectJob = null
        connection?.close()
        connection = null
        mutableUiState.update { it.copy(connectionState = TimelineConnectionState.Offline) }
    }

    fun updateDraft(value: String) {
        if (mutableUiState.value.isSending && mutableUiState.value.editing != null) return
        mutableUiState.update { it.copy(draft = value, errorMessage = null) }
    }

    fun sendText() {
        val activeSession = session ?: return
        val editing = mutableUiState.value.editing
        val content = mutableUiState.value.draft
        if (content.isBlank() || mutableUiState.value.isSending || content.toByteArray().size > MAX_TEXT_BYTES) return
        mutableUiState.update { it.copy(isSending = true, errorMessage = null) }
        viewModelScope.launch {
            runCatching { if (editing == null) repository.sendText(activeSession, content) else repository.edit(activeSession, editing, content) }
                .onSuccess { created ->
                    mutableUiState.update {
                        // A delete notification can arrive while the edit request is in flight.
                        if (editing != null && it.editing?.id != editing.id) return@update it.copy(isSending = false)
                        it.copy(
                            messages = mergeMessages(it.messages, listOf(created)),
                            draft = if (editing != null) savedDraft else if (it.draft == content) "" else it.draft,
                            editing = null,
                            searchResults = if (editing == null) it.searchResults else emptyList(),
                            isSending = false,
                        )
                    }
                    if (editing != null) savedDraft = ""
                }
                .onFailure { failure -> handleFailure(failure) { it.copy(isSending = false) } }
        }
    }

    fun uploadFiles(uris: List<Uri>) = startUpload(uris, emptySet())

    private fun startUpload(uris: List<Uri>, retrying: Set<String>) {
        val activeSession = session ?: return
        if (uris.isEmpty() || mutableUiState.value.isUploading) return
        // Local IDs exist before the server issues tickets, even on a rejected batch.
        val batch = ++nextUploadBatch
        val pending = uris.mapIndexed { index, uri ->
            UploadProgress("pending-$batch-$index", "文件 ${index + 1}", 0, 0, "queued", sourceUri = uri, sourceIndex = index)
        }
        val ids = pending.mapTo(mutableSetOf(), UploadProgress::uploadId)
        mutableUiState.update {
            it.copy(
                isUploading = true, uploadSucceeded = false, errorMessage = null,
                uploads = it.uploads.filterNot { item -> item.uploadId in retrying } + pending,
                retryUploadUris = it.retryUploadUris - retrying,
            )
        }
        viewModelScope.launch {
            runCatching {
                repository.upload(activeSession, uris) { progress ->
                    val id = pending.getOrNull(progress.sourceIndex ?: return@upload)?.uploadId ?: return@upload
                    mutableUiState.update { state ->
                        // Replace only an active item. A late callback cannot recreate a dismissed card.
                        if (!state.isUploading || id in state.retryUploadUris) return@update state
                        state.copy(uploads = state.uploads.map { if (it.uploadId == id) progress.copy(uploadId = id) else it })
                    }
                }
            }.onSuccess { created ->
                notifier.uploadFinished(created.size, 0)
                mutableUiState.update {
                    it.copy(
                        messages = mergeMessages(it.messages, created),
                        isUploading = false, uploadSucceeded = true,
                        uploads = it.uploads.filterNot { item -> item.uploadId in ids },
                    )
                }
            }.onFailure { failure ->
                if (failure is TimelineFailure.Unauthorized) {
                    handleFailure(failure)
                    return@onFailure
                }
                val unfinished = mutableUiState.value.uploads.filter { it.uploadId in ids && it.state != "complete" }
                val failed = unfinished.mapIndexed { index, item ->
                    val reason = if (item.state == "queued" && index > 0) "本批次中断，尚未发送"
                                 else item.error ?: failure.message ?: "上传失败"
                    item.copy(state = "failed", error = reason)
                }
                notifier.uploadFinished(uris.size - failed.size, failed.size)
                mutableUiState.update {
                    it.copy(
                        isUploading = false,
                        uploads = it.uploads.filterNot { item -> item.uploadId in ids } + failed,
                        retryUploadUris = it.retryUploadUris + failed.associate { item ->
                            item.uploadId to uris[requireNotNull(item.sourceIndex)]
                        },
                    )
                }
            }
        }
    }

    fun retryUpload(uploadId: String? = null) {
        val pending = mutableUiState.value.retryUploadUris.filterKeys { uploadId == null || it == uploadId }
        startUpload(pending.values.toList(), pending.keys)
    }

    fun dismissUpload(uploadId: String) {
        mutableUiState.update { state ->
            if (uploadId !in state.retryUploadUris) return@update state
            state.copy(
                uploads = state.uploads.filterNot { it.uploadId == uploadId },
                retryUploadUris = state.retryUploadUris - uploadId,
            )
        }
    }

    fun download(message: TimelineMessage, destination: Uri) {
        val activeSession = session ?: return
        if (mutableUiState.value.downloadMessageId != null) return
        mutableUiState.update { it.copy(downloadMessageId = message.id, downloadProgress = 0f, errorMessage = null) }
        viewModelScope.launch {
            runCatching {
                repository.download(activeSession, message, destination) { copied, total ->
                    mutableUiState.update { state ->
                        state.copy(downloadProgress = if (total > 0) copied.toFloat() / total else null)
                    }
                }
            }.onSuccess {
                notifier.downloadFinished(message.file?.originalFilename ?: "文件", true)
                mutableUiState.update {
                    it.copy(
                        downloadMessageId = null,
                        downloadProgress = null,
                        completedDownload = CompletedDownload(message, destination),
                    )
                }
            }.onFailure { failure ->
                notifier.downloadFinished(message.file?.originalFilename ?: "文件", false)
                handleFailure(failure) { it.copy(downloadMessageId = null, downloadProgress = null) }
            }
        }
    }

    fun clearCompletedDownload() {
        mutableUiState.update { it.copy(completedDownload = null) }
    }

    suspend fun loadImage(message: TimelineMessage, original: Boolean): Bitmap? {
        val activeSession = session ?: return null
        return runCatching { repository.loadImage(activeSession, message, original) }.getOrNull()
    }

    fun loadOlder() {
        val activeSession = session ?: return
        val before = mutableUiState.value.nextBefore ?: return
        if (mutableUiState.value.isLoadingOlder) return
        mutableUiState.update { it.copy(isLoadingOlder = true, errorMessage = null) }
        viewModelScope.launch {
            runCatching { repository.list(activeSession, before) }
                .onSuccess { page ->
                    mutableUiState.update {
                        it.copy(
                            messages = mergeMessages(page.messages, it.messages),
                            nextBefore = page.nextBefore,
                            isLoadingOlder = false,
                        )
                    }
                }
                .onFailure { failure -> handleFailure(failure) { it.copy(isLoadingOlder = false) } }
        }
    }

    fun requestDelete(messages: List<TimelineMessage>) {
        val state = mutableUiState.value
        if (messages.isEmpty() || state.isDeleting || state.editing != null || state.deleteTargets.isNotEmpty()) return
        val ids = messages.mapTo(mutableSetOf()) { it.id }
        val targets = state.messages.filter { it.id in ids }
        if (targets.isNotEmpty()) mutableUiState.update { it.copy(deleteTargets = targets, errorMessage = null) }
    }

    fun cancelDelete() {
        if (mutableUiState.value.isDeleting) return
        mutableUiState.update { it.copy(deleteTargets = emptyList(), errorMessage = null) }
    }

    fun confirmDelete() {
        val activeSession = session ?: return
        val targets = mutableUiState.value.deleteTargets
        if (targets.isEmpty()) return
        if (mutableUiState.value.isDeleting) return
        mutableUiState.update { it.copy(isDeleting = true, errorMessage = null) }
        viewModelScope.launch {
            val deletedIds = mutableSetOf<String>()
            var failure: Throwable? = null
            for (target in targets) {
                runCatching { repository.delete(activeSession, target.id) }
                    .onSuccess { deletedIds += target.id }
                    .onFailure { error ->
                        if (error is TimelineFailure.NotFound) deletedIds += target.id else failure = error
                    }
                if (failure != null) break
            }
            mutableUiState.update {
                it.copy(
                    messages = it.messages.filterNot { message -> message.id in deletedIds },
                    searchResults = it.searchResults.filterNot { message -> message.id in deletedIds },
                    deleteTargets = it.deleteTargets.filterNot { target -> target.id in deletedIds },
                    isDeleting = false,
                )
            }
            failure?.let { error -> handleFailure(error) }
        }
    }

    fun openSearch() {
        mutableUiState.update { it.copy(searchOpen = true, errorMessage = null) }
    }

    fun closeSearch() {
        mutableUiState.update { it.copy(searchOpen = false) }
    }

    fun updateSearchQuery(value: String) {
        mutableUiState.update { it.copy(searchQuery = value, errorMessage = null) }
    }

    fun search() {
        val activeSession = session ?: return
        val query = mutableUiState.value.searchQuery.trim()
        if (query.isEmpty() || mutableUiState.value.isSearching) return
        mutableUiState.update { it.copy(isSearching = true, errorMessage = null) }
        viewModelScope.launch {
            runCatching { repository.search(activeSession, query) }
                .onSuccess { results ->
                    mutableUiState.update { it.copy(searchResults = results, isSearching = false) }
                }
                .onFailure { failure -> handleFailure(failure) { it.copy(isSearching = false) } }
        }
    }

    fun locate(messageId: String) {
        val activeSession = session ?: return
        viewModelScope.launch {
            runCatching { repository.context(activeSession, messageId) }
                .onSuccess(::showContext)
                .onFailure(::handleFailure)
        }
    }

    fun clearHighlight() {
        mutableUiState.update { it.copy(highlightedMessageId = null) }
    }

    fun clearError() {
        mutableUiState.update { it.copy(errorMessage = null, credentialInvalid = false) }
    }

    private fun showContext(context: MessageContext) {
        mutableUiState.update {
            it.copy(
                messages = context.messages,
                nextBefore = null,
                highlightedMessageId = context.targetMessageId,
                searchOpen = false,
            )
        }
    }

    private fun refreshLatest() {
        val activeSession = session ?: return
        if (refreshJob?.isActive == true) return
        refreshJob = viewModelScope.launch {
            synchronizationInProgress = true
            bufferedEvents.clear()
            runCatching { repository.list(activeSession) }
                .onSuccess { page ->
                    mutableUiState.update {
                        it.copy(
                            messages = page.messages,
                            nextBefore = page.nextBefore,
                            isInitialLoading = false,
                            errorMessage = null,
                        )
                    }
                }
                .onFailure { failure ->
                    handleFailure(failure) { it.copy(isInitialLoading = false) }
                }
            synchronizationInProgress = false
            bufferedEvents.toList().also { bufferedEvents.clear() }.forEach(::applyRealtimeEvent)
        }
    }

    private fun connectRealtime() {
        val activeSession = session ?: return
        if (!started) return
        connection?.close()
        val generation = ++connectionGeneration
        mutableUiState.update { it.copy(connectionState = TimelineConnectionState.Connecting) }
        connection = repository.connect(activeSession, object : TimelineRealtimeListener {
            override fun onOpen() = dispatch(generation) {
                reconnectAttempt = 0
                mutableUiState.update { it.copy(connectionState = TimelineConnectionState.Connected) }
                // An in-flight snapshot may predate the subscription. Reconcile once after it finishes.
                refreshJob?.join()
                if (started && generation == connectionGeneration && mutableUiState.value.connectionState == TimelineConnectionState.Connected) {
                    refreshLatest()
                }
            }

            override fun onEvent(event: TimelineEvent) = dispatch(generation) {
                if (synchronizationInProgress) bufferedEvents += event else applyRealtimeEvent(event)
            }

            override fun onClosed() = dispatch(generation) {
                mutableUiState.update { it.copy(connectionState = TimelineConnectionState.Offline) }
                scheduleReconnect()
            }

            override fun onFailure(failure: TimelineFailure) = dispatch(generation) {
                if (failure is TimelineFailure.Unauthorized) {
                    markCredentialInvalid(failure.message.orEmpty())
                } else {
                    mutableUiState.update { it.copy(connectionState = TimelineConnectionState.Offline) }
                    scheduleReconnect()
                }
            }
        })
    }

    private fun dispatch(generation: Int, action: suspend () -> Unit) {
        viewModelScope.launch {
            if (started && generation == connectionGeneration) action()
        }
    }

    private fun scheduleReconnect() {
        if (!started || reconnectJob?.isActive == true) return
        val delayMillis = (800L * (1L shl reconnectAttempt.coerceAtMost(4))).coerceAtMost(10_000L)
        reconnectAttempt += 1
        reconnectJob = viewModelScope.launch {
            delay(delayMillis)
            if (started) connectRealtime()
        }
    }

    private fun applyRealtimeEvent(event: TimelineEvent) {
        when (event) {
            is TimelineEvent.Updated -> mutableUiState.update { state ->
                state.copy(messages = state.messages.map { if (it.id == event.message.id) event.message else it }, searchResults = emptyList())
            }
            TimelineEvent.HistoryChanged -> mutableUiState.update { it.copy(deviceListRevision = it.deviceListRevision + 1) }
            is TimelineEvent.Created -> mutableUiState.update {
                it.copy(messages = mergeMessages(it.messages, listOf(event.message)))
            }
            is TimelineEvent.Deleted -> {
                val interrupted = mutableUiState.value.editing?.id == event.messageId
                mutableUiState.update {
                    val recovered = when {
                        !interrupted -> it.draft
                        it.draft == it.editing?.textContent || it.draft.isEmpty() -> savedDraft
                        savedDraft.isEmpty() -> it.draft
                        else -> savedDraft + "\n" + it.draft
                    }
                    it.copy(
                        messages = it.messages.filterNot { message -> message.id == event.messageId },
                        deleteTargets = it.deleteTargets.filterNot { message -> message.id == event.messageId },
                        editing = if (interrupted) null else it.editing,
                        draft = recovered,
                        errorMessage = if (interrupted) "正在编辑的消息已被删除，草稿已保留。" else it.errorMessage,
                        searchResults = it.searchResults.filterNot { message -> message.id == event.messageId },
                    )
                }
                if (interrupted) savedDraft = ""
            }
            is TimelineEvent.FileExpired -> mutableUiState.update { state ->
                state.copy(messages = state.messages.map { message ->
                    if (message.id == event.messageId && message.file != null) {
                        message.copy(file = message.file.copy(status = "expired", expiredReason = "ttl"))
                    } else message
                })
            }
            TimelineEvent.DeviceReplaced -> markCredentialInvalid("此设备已被替换。")
            is TimelineEvent.DeviceListChanged -> mutableUiState.update { state ->
                val renamedMessages = if (event.deviceID != null && event.displayName != null) {
                    state.messages.map { message ->
                        if (message.sourceDeviceId == event.deviceID) message.copy(sourceDeviceName = event.displayName) else message
                    }
                } else state.messages
                val renamedSearchResults = if (event.deviceID != null && event.displayName != null) {
                    state.searchResults.map { message ->
                        if (message.sourceDeviceId == event.deviceID) message.copy(sourceDeviceName = event.displayName) else message
                    }
                } else state.searchResults
                state.copy(
                    messages = renamedMessages,
                    searchResults = renamedSearchResults,
                    deviceListRevision = state.deviceListRevision + 1,
                )
            }
            TimelineEvent.Unknown -> Unit
        }
    }

    private fun handleFailure(failure: Throwable, update: (TimelineUiState) -> TimelineUiState = { it }) {
        if (failure is TimelineFailure.Conflict) refreshLatest()
        if (failure is TimelineFailure.Unauthorized) {
            markCredentialInvalid(failure.message.orEmpty())
            return
        }
        mutableUiState.update {
            update(it).copy(errorMessage = failure.message ?: "请求失败，请稍后重试。")
        }
    }

    private fun markCredentialInvalid(message: String) {
        started = false
        connectionGeneration += 1
        reconnectJob?.cancel()
        connection?.close()
        connection = null
        mutableUiState.update {
            it.copy(
                credentialInvalid = true,
                connectionState = TimelineConnectionState.Offline,
                errorMessage = message,
                isSending = false,
                isLoadingOlder = false,
                isSearching = false,
                isDeleting = false,
                isUploading = false,
                downloadMessageId = null,
                downloadProgress = null,
            )
        }
    }

    override fun onCleared() {
        stop()
        super.onCleared()
    }

    class Factory(
        private val repository: TimelineRepository,
        private val sessionStore: SessionStore,
        private val notifier: TransferNotifier = TransferNotifier.None,
    ) : ViewModelProvider.Factory {
        @Suppress("UNCHECKED_CAST")
        override fun <T : ViewModel> create(modelClass: Class<T>): T {
            require(modelClass.isAssignableFrom(TimelineViewModel::class.java))
            return TimelineViewModel(repository, sessionStore, notifier) as T
        }
    }

    private companion object {
        const val MAX_TEXT_BYTES = 100 * 1024

        fun mergeMessages(current: List<TimelineMessage>, incoming: List<TimelineMessage>): List<TimelineMessage> =
            (current + incoming)
                .associateBy(TimelineMessage::id)
                .values
                .sortedWith(compareBy(TimelineMessage::createdAt, TimelineMessage::id))
    }
}
