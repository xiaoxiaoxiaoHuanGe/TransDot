package com.transdot.transferassistant.ui

import android.Manifest
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.animation.core.tween
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.animateScrollBy
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.sizeIn
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.transdot.transferassistant.data.FileAttachment
import com.transdot.transferassistant.data.AppSettings
import com.transdot.transferassistant.data.DownloadDestinationManager
import com.transdot.transferassistant.data.SaveLocationChoice
import com.transdot.transferassistant.data.ServerProfileDisplayStatus
import com.transdot.transferassistant.data.ServerProfileSummary
import com.transdot.transferassistant.data.TimelineMessage
import com.transdot.transferassistant.data.fileForDownload
import com.transdot.transferassistant.data.UploadProgress
import com.transdot.transferassistant.data.activeServerStatusLines
import com.transdot.transferassistant.data.availableSaveLocationChoices
import com.transdot.transferassistant.data.serverProfileStatus
import com.transdot.transferassistant.data.serverProfileStatusLabel
import com.transdot.transferassistant.IncomingShare
import com.transdot.transferassistant.R
import com.transdot.transferassistant.ui.components.AppEmptyState
import com.transdot.transferassistant.ui.components.AppIconButton
import com.transdot.transferassistant.ui.components.AppStatusPanel
import com.transdot.transferassistant.ui.components.AppTopBar
import com.transdot.transferassistant.ui.components.StatusTone
import com.transdot.transferassistant.ui.theme.AppMotion
import com.transdot.transferassistant.ui.theme.AppSpacing
import com.transdot.transferassistant.ui.theme.ThemeMode
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone
import kotlin.math.roundToInt

internal data class ViewerState(val images: List<TimelineMessage>, val initialIndex: Int)
internal data class MessageGroup(val key: String, val messages: List<TimelineMessage>)
private const val ACTION_NOTICE_TOTAL_DURATION_MS = 1_500L
private const val ACTION_NOTICE_EXIT_DURATION_MS = AppMotion.fastMillis

internal data class ActionNotice(val id: Int, val message: String, val visible: Boolean = true)

@Composable
private fun ActionNoticeOverlay(notice: ActionNotice?, modifier: Modifier = Modifier) {
    AnimatedVisibility(
        visible = notice?.visible == true,
        modifier = modifier,
        enter = fadeIn(animationSpec = tween(durationMillis = AppMotion.fastMillis)),
        exit = fadeOut(animationSpec = tween(durationMillis = ACTION_NOTICE_EXIT_DURATION_MS)),
    ) {
        Surface(
            modifier = Modifier.wrapContentWidth().widthIn(max = 280.dp),
            shape = CircleShape,
            color = Color.Black.copy(alpha = 0.88f),
            contentColor = Color.White,
            tonalElevation = 0.dp,
            shadowElevation = 4.dp,
        ) {
            Text(
                text = notice?.message.orEmpty(),
                modifier = Modifier.padding(horizontal = 14.dp, vertical = 7.dp),
                color = Color.White,
                fontSize = 12.sp,
                lineHeight = 16.sp,
                fontWeight = FontWeight.SemiBold,
                textAlign = TextAlign.Center,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
fun TimelineScreen(
    onBeginEdit: (TimelineMessage) -> Unit = {},
    onCancelEdit: () -> Unit = {},
    state: TimelineUiState,
    browserDevicesState: BrowserDevicesUiState,
    ownDeviceId: String,
    themeMode: ThemeMode,
    appSettings: AppSettings,
    downloadDestinationManager: DownloadDestinationManager,
    serverProfiles: List<ServerProfileSummary>,
    activeProfileId: String,
    activeServerName: String,
    serverSwitchNotice: String?,
    incomingShare: IncomingShare?,
    onShareConsumed: () -> Unit,
    onServerSwitchNoticeConsumed: () -> Unit,
    onThemeModeChange: (ThemeMode) -> Unit,
    onDefaultSaveTreeChanged: (Uri?) -> Unit,
    onNotificationsChanged: (Boolean) -> Unit,
    onAddServer: suspend (String, String, String) -> Result<Unit>,
    onSwitchServer: suspend (String) -> Result<Unit>,
    onRenameServer: (String, String) -> Boolean,
    onDeleteServer: (String) -> Boolean,
    onDraftChange: (String) -> Unit,
    onSend: () -> Unit,
    onUpload: (List<Uri>) -> Unit,
    onRetryUpload: (String) -> Unit,
    onDismissUpload: (String) -> Unit,
    onDownload: (TimelineMessage) -> Unit,
    onDestinationPicked: (Uri?) -> Unit,
    onResolveConflict: (Boolean) -> Unit,
    onCancelDownload: () -> Unit,
    onClearDownloadNotice: () -> Unit,
    onDownloadResultConsumed: () -> Unit,
    loadImage: suspend (TimelineMessage, Boolean) -> Bitmap?,
    onLoadOlder: () -> Unit,
    onRequestDelete: (List<TimelineMessage>) -> Unit,
    onCancelDelete: () -> Unit,
    onConfirmDelete: () -> Unit,
    onOpenSearch: () -> Unit,
    onCloseSearch: () -> Unit,
    onSearchQueryChange: (String) -> Unit,
    onSearch: () -> Unit,
    onLocate: (String) -> Unit,
    onClearHighlight: () -> Unit,
    onClearError: () -> Unit,
    onPairWindows: () -> Unit,
    onRefreshBrowserDevices: () -> Unit,
    onRenameBrowserDevice: (String, String) -> Unit,
    onRevokeBrowserDevice: (String) -> Unit,
    onClearBrowserDeviceError: () -> Unit,
    onOpenLanTransfer: () -> Unit,
) {
    val updateModel = LocalAppUpdate.current
    androidx.compose.runtime.SideEffect { updateModel?.timelineBusy = state.isUploading || state.downloadMessageId != null || state.draft.isNotEmpty() || state.isSending || state.editing != null
    }
    androidx.compose.runtime.DisposableEffect(updateModel) { onDispose { updateModel?.timelineBusy = false } }
    val context = LocalContext.current
    var settingsSheet by remember { mutableStateOf(false) }
    var browserDevicesSheet by remember { mutableStateOf(false) }
    var viewer by remember { mutableStateOf<ViewerState?>(null) }
    var pickerOpen by rememberSaveable { mutableStateOf(false) }
    var pendingSaveLocationUri by remember { mutableStateOf<Uri?>(null) }
    var actionNotice by remember { mutableStateOf<ActionNotice?>(null) }
    var nextActionNoticeId by remember { mutableIntStateOf(0) }
    val showActionNotice: (String) -> Unit = { message ->
        nextActionNoticeId += 1
        actionNotice = ActionNotice(nextActionNoticeId, message)
    }

    LaunchedEffect(serverSwitchNotice) {
        val notice = serverSwitchNotice ?: return@LaunchedEffect
        showActionNotice(notice)
        onServerSwitchNoticeConsumed()
    }
    val photoPicker = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(20)) { uris ->
        if (uris.isNotEmpty()) onUpload(uris)
    }
    val filePicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        if (uris.isNotEmpty()) onUpload(uris.take(20))
    }
    val createDocument = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        pickerOpen = false
        onDestinationPicked(if (result.resultCode == Activity.RESULT_OK) result.data?.data else null)
    }
    LaunchedEffect(state.saveRequest) {
        val request = state.saveRequest ?: return@LaunchedEffect
        if (pickerOpen) return@LaunchedEffect
        val file = request.message.fileForDownload ?: return@LaunchedEffect
        if (request.invalidFolder) {
            onDefaultSaveTreeChanged(null)
            showActionNotice("默认目录不可用，请重新选择保存位置")
        }
        pickerOpen = true
        runCatching {
            createDocument.launch(Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = file.mimeType.ifBlank { "application/octet-stream" }
                putExtra(Intent.EXTRA_TITLE, file.originalFilename)
            })
        }.onFailure {
            pickerOpen = false
            onDestinationPicked(null)
            showActionNotice("无法打开系统文件管理器")
        }
    }
    LaunchedEffect(state.downloadNotice) {
        state.downloadNotice?.let {
            if (viewer == null) showActionNotice(it)
            else android.widget.Toast.makeText(context, it, android.widget.Toast.LENGTH_SHORT).show()
            onClearDownloadNotice()
        }
    }
    val chooseDefaultFolder = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        if (uri != null) {
            runCatching { onDefaultSaveTreeChanged(uri) }
                .onSuccess { showActionNotice("默认保存位置已更新") }
                .onFailure { showActionNotice(it.message ?: "无法保存目录权限") }
        }
    }
    val requestNotificationPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        onNotificationsChanged(granted)
        showActionNotice(if (granted) "传输通知已开启" else "未获得通知权限")
    }
    val changeNotifications: (Boolean) -> Unit = { enabled ->
        if (enabled && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            requestNotificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        } else onNotificationsChanged(enabled)
    }
    val requestDownload: (TimelineMessage) -> Unit = { message ->
        when {
            state.downloadMessageId != null -> android.widget.Toast.makeText(
                context, "已有下载任务，请先完成或取消", android.widget.Toast.LENGTH_SHORT,
            ).show()
            message.file?.status == "available" -> onDownload(message)
        }
    }

    LaunchedEffect(actionNotice?.id) {
        val currentNotice = actionNotice ?: return@LaunchedEffect
        delay(ACTION_NOTICE_TOTAL_DURATION_MS - ACTION_NOTICE_EXIT_DURATION_MS)
        if (actionNotice?.id != currentNotice.id) return@LaunchedEffect
        actionNotice = currentNotice.copy(visible = false)
        delay(ACTION_NOTICE_EXIT_DURATION_MS.toLong())
        if (actionNotice?.id == currentNotice.id) actionNotice = null
    }

    LaunchedEffect(incomingShare?.id, state.editing?.id, state.isSending) {
        if (state.editing != null || state.isSending) return@LaunchedEffect
        val shared = incomingShare ?: return@LaunchedEffect
        if (shared.files.isEmpty() && !shared.text.isNullOrBlank()) {
            onDraftChange(appendSharedText(state.draft, shared.text))
            onShareConsumed()
            showActionNotice(if (state.draft.isEmpty()) "分享文字已放入输入框" else "分享文字已追加到草稿")
        }
    }

    AnimatedContent(
        targetState = Pair(state.searchOpen, viewer != null),
        transitionSpec = { fadeIn() togetherWith fadeOut() },
        label = "timeline-navigation",
    ) { (searchOpen, viewerOpen) ->
        when {
            viewerOpen && viewer != null -> ImageViewer(
                state = requireNotNull(viewer),
                loadImage = loadImage,
                onDownload = requestDownload,
                downloadAction = {
                    if (state.downloadMessageId != null) DownloadProgress(state, onCancelDownload)
                },
                onBack = { viewer = null },
            )
            searchOpen -> SearchScreen(state, onCloseSearch, onSearchQueryChange, onSearch, onLocate)
            else -> TimelineHome(
                state = state,
                ownDeviceId = ownDeviceId,
                activeServerName = activeServerName,
                onDraftChange = onDraftChange,
                onSend = onSend,
                onLoadOlder = onLoadOlder,
                onRequestDelete = onRequestDelete,
                onOpenSearch = onOpenSearch,
                onPairWindows = onPairWindows,
                onOpenLanTransfer = onOpenLanTransfer,
                onOpenPhoto = { photoPicker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) },
                onOpenFile = { filePicker.launch(arrayOf("*/*")) },
                onBeginEdit = onBeginEdit,
                onCancelEdit = onCancelEdit,
                onOpenSettings = { settingsSheet = true },
                onOpenImages = { images, index -> viewer = ViewerState(images, index) },
                onDownload = requestDownload,
                onCancelDownload = onCancelDownload,
                loadImage = loadImage,
                onRetryUpload = onRetryUpload,
                onDismissUpload = onDismissUpload,
                onClearHighlight = onClearHighlight,
                actionNotice = actionNotice,
                onShowActionNotice = showActionNotice,
            )
        }
    }

    TimelineDeleteDialog(state, onCancelDelete, onConfirmDelete)
    if (state.credentialInvalid && state.errorMessage != null) {
        AlertDialog(
            onDismissRequest = onClearError,
            title = { Text("凭据已失效") },
            text = { Text("${state.errorMessage.orEmpty()}\n\n请切换服务器档案，或删除失效档案后重新连接。") },
            confirmButton = { TextButton(onClick = { onClearError(); settingsSheet = true }) { Text("管理服务器") } },
            dismissButton = { TextButton(onClick = onClearError) { Text("稍后") } },
        )
    }
    if (settingsSheet) {
        SettingsSheet(
            mode = themeMode,
            appSettings = appSettings,
            folderLabel = downloadDestinationManager.folderLabel(),
            serverProfiles = serverProfiles,
            activeProfileId = activeProfileId,
            connection = state.connectionState,
            transferBusy = state.isUploading || state.downloadMessageId != null,
            browserDeviceCount = browserDevicesState.devices.size,
            browserDeviceMaximum = browserDevicesState.maximumCount,
            browserDevicesSupported = browserDevicesState.supported,
            onChange = onThemeModeChange,
            onChooseDefaultFolder = { chooseDefaultFolder.launch(appSettings.defaultSaveTreeUri?.let(Uri::parse)) },
            onClearDefaultFolder = { onDefaultSaveTreeChanged(null) },
            onNotificationsChanged = changeNotifications,
            onAddServer = onAddServer,
            onSwitchServer = onSwitchServer,
            onRenameServer = onRenameServer,
            onDeleteServer = onDeleteServer,
            onOpenBrowserDevices = { settingsSheet = false; browserDevicesSheet = true },
            onDismiss = { settingsSheet = false },
        )
    }
    if (browserDevicesSheet) {
        BrowserDevicesSheet(
            state = browserDevicesState,
            onRefresh = onRefreshBrowserDevices,
            onRename = onRenameBrowserDevice,
            onRevoke = onRevokeBrowserDevice,
            onClearError = onClearBrowserDeviceError,
            onDismiss = { browserDevicesSheet = false },
        )
    }
    state.downloadConflict?.let { conflict ->
        DownloadConflictDialog(
            conflict = conflict,
            onOpen = {
                val doc = conflict.existing
                runCatching { context.startActivity(downloadDestinationManager.openFileIntent(doc.uri, doc.mimeType)) }
                    .onSuccess { onResolveConflict(false) }
                    .onFailure { android.widget.Toast.makeText(context, "无法打开已有文件，请检查文件或选择另存", android.widget.Toast.LENGTH_SHORT).show() }
            },
            onCopy = { onResolveConflict(true) },
            onCancel = { onResolveConflict(false) },
        )
    }
    state.completedDownload?.let { completed ->
        val attachment = completed.message.file
        AlertDialog(
            onDismissRequest = onDownloadResultConsumed,
            title = { Text("文件已保存") },
            text = { Text(completed.filename) },
            confirmButton = {
                TextButton(onClick = {
                    onDownloadResultConsumed()
                    runCatching { context.startActivity(downloadDestinationManager.openFileIntent(completed.destination, attachment?.mimeType.orEmpty())) }
                        .onFailure { showActionNotice("没有可打开此文件的应用") }
                }) { Text("打开文件") }
            },
            dismissButton = {
                Row {
                    TextButton(onClick = {
                        pendingSaveLocationUri = completed.destination
                        onDownloadResultConsumed()
                    }) { Text("查看保存位置") }
                    TextButton(onClick = onDownloadResultConsumed) { Text("完成") }
                }
            },
        )
    }
    pendingSaveLocationUri?.let { initialUri ->
        val cxIntent = remember(initialUri) { downloadDestinationManager.cxFolderIntent() }
        val choices = remember(cxIntent) {
            availableSaveLocationChoices(cxAvailable = cxIntent != null)
        }
        AlertDialog(
            onDismissRequest = { pendingSaveLocationUri = null },
            title = { Text("打开保存位置") },
            text = { Text("请选择用于查看该目录的文件管理器。") },
            confirmButton = {
                Column(horizontalAlignment = Alignment.End) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        TextButton(onClick = {
                            pendingSaveLocationUri = null
                            runCatching {
                                downloadDestinationManager.systemFolderIntent(initialUri)?.let(context::startActivity)
                                    ?: error("No system document browser")
                            }.onFailure { showActionNotice("当前系统不支持打开保存位置") }
                        }) { Text("系统文件管理器") }
                        if (SaveLocationChoice.CX in choices && cxIntent != null) {
                            TextButton(onClick = {
                                pendingSaveLocationUri = null
                                runCatching { context.startActivity(cxIntent) }
                                    .onFailure { showActionNotice("CX 文件管理器无法打开该目录") }
                            }) { Text("CX 文件管理器") }
                        }
                    }
                    TextButton(onClick = { pendingSaveLocationUri = null }) { Text("取消") }
                }
            },
            dismissButton = {},
        )
    }
    incomingShare?.takeIf { it.files.isNotEmpty() && state.editing == null && !state.isSending }?.let { shared ->
        val tooMany = shared.files.size > 20
        AlertDialog(
            onDismissRequest = onShareConsumed,
            title = { Text("发送到传输助手？") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(AppSpacing.small)) {
                    Text("共 ${shared.files.size} 个文件")
                    shared.files.take(5).forEach { file ->
                        Text("• ${file.displayName}", maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodyMedium)
                    }
                    if (shared.files.size > 5) Text("以及其他 ${shared.files.size - 5} 个文件", color = MaterialTheme.colorScheme.onSurfaceVariant)
                    if (!shared.text.isNullOrBlank()) Text("附带文字会放入输入框，可在上传后单独发送。", color = MaterialTheme.colorScheme.onSurfaceVariant)
                    if (tooMany) Text("一次最多发送 20 个文件，请减少选择数量。", color = MaterialTheme.colorScheme.error)
                }
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        onUpload(shared.files.map { it.uri })
                        shared.text?.takeIf(String::isNotBlank)?.let { onDraftChange(appendSharedText(state.draft, it)) }
                        onShareConsumed()
                        showActionNotice("已加入上传队列")
                    },
                    enabled = !state.isUploading && !tooMany,
                ) { Text(if (state.isUploading) "正在上传" else "发送") }
            },
            dismissButton = { TextButton(onClick = onShareConsumed) { Text("取消") } },
        )
    }
}

@Composable
internal fun TimelineDeleteDialog(state: TimelineUiState, onCancel: () -> Unit, onConfirm: () -> Unit) {
    val targets = state.deleteTargets
    if (targets.isEmpty()) return
    AlertDialog(
        onDismissRequest = { if (!state.isDeleting) onCancel() },
        title = { Text(deleteTitle(targets)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(AppSpacing.small)) {
                Text(deleteExplanation(targets))
                state.errorMessage?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            }
        },
        confirmButton = {
            TextButton(onClick = onConfirm, enabled = !state.isDeleting) {
                Text(
                    when {
                        state.isDeleting -> "删除中…"
                        state.errorMessage != null -> "重试删除"
                        else -> "确认删除"
                    },
                    color = if (state.isDeleting) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.error,
                )
            }
        },
        dismissButton = { TextButton(onClick = onCancel, enabled = !state.isDeleting) { Text("取消") } },
    )
}

@Composable
internal fun DownloadConflictDialog(
    conflict: DownloadConflict,
    onOpen: () -> Unit,
    onCopy: () -> Unit,
    onCancel: () -> Unit,
) {
    val doc = conflict.existing
    AlertDialog(
        onDismissRequest = onCancel,
        title = { Text("文件已存在") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(AppSpacing.small)) {
                Text(doc.name, style = MaterialTheme.typography.titleMedium)
                val expected = conflict.message.file?.sizeBytes
                if (doc.size != null && expected != null && doc.size != expected) {
                    Text("已有文件和待下载文件大小不同。另存会保留原件。")
                } else {
                    Text("可以打开已有文件，或另存一份，原文件不会被覆盖。")
                }
            }
        },
        confirmButton = { TextButton(onClick = onOpen) { Text("打开已有文件") } },
        dismissButton = {
            Row {
                TextButton(onClick = onCancel) { Text("取消") }
                TextButton(onClick = onCopy) { Text("另存一份") }
            }
        },
    )
}

@Composable
internal fun DownloadProgress(state: TimelineUiState, onCancel: () -> Unit, modifier: Modifier = Modifier) {
    Surface(modifier, shape = MaterialTheme.shapes.medium, tonalElevation = 6.dp) {
        Row(Modifier.padding(horizontal = AppSpacing.medium), verticalAlignment = Alignment.CenterVertically) {
            val progress = state.downloadProgress?.coerceIn(0f, 1f)
            if (progress == null || state.cancellingDownload) {
                CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
            } else {
                CircularProgressIndicator(progress = { progress }, modifier = Modifier.size(20.dp), strokeWidth = 2.dp)
            }
            Spacer(Modifier.width(AppSpacing.small))
            Text(when {
                state.cancellingDownload -> "正在取消…"
                progress == null -> "准备下载…"
                else -> "正在下载 ${(progress * 100).roundToInt()}%"
            }, style = MaterialTheme.typography.bodyMedium)
            Spacer(Modifier.width(AppSpacing.small))
            TextButton(onClick = onCancel, enabled = !state.cancellingDownload) { Text("取消下载") }
        }
    }
}

@Composable
internal fun TimelineHome(
    state: TimelineUiState,
    ownDeviceId: String,
    activeServerName: String,
    onDraftChange: (String) -> Unit,
    onSend: () -> Unit,
    onLoadOlder: () -> Unit,
    onRequestDelete: (List<TimelineMessage>) -> Unit,
    onOpenSearch: () -> Unit,
    onPairWindows: () -> Unit,
    onOpenLanTransfer: () -> Unit,
    onOpenPhoto: () -> Unit,
    onOpenFile: () -> Unit,
    onBeginEdit: (TimelineMessage) -> Unit,
    onCancelEdit: () -> Unit,
    onOpenSettings: () -> Unit,
    onOpenImages: (List<TimelineMessage>, Int) -> Unit,
    onDownload: (TimelineMessage) -> Unit,
    loadImage: suspend (TimelineMessage, Boolean) -> Bitmap?,
    onRetryUpload: (String) -> Unit,
    onDismissUpload: (String) -> Unit,
    onClearHighlight: () -> Unit,
    actionNotice: ActionNotice?,
    onShowActionNotice: (String) -> Unit,
    onCancelDownload: () -> Unit = {},
) {
    val listState = rememberLazyListState()
    val coroutineScope = rememberCoroutineScope()
    val context = LocalContext.current
    val groups = remember(state.messages) { groupMessages(state.messages) }
    var isFollowingLatest by remember { mutableStateOf(true) }
    var programmaticScroll by remember { mutableStateOf(false) }
    var unreadCount by remember { mutableIntStateOf(0) }
    var initialPositioned by remember { mutableStateOf(false) }
    var previousMessages by remember { mutableStateOf<List<TimelineMessage>>(emptyList()) }
    val focus = LocalFocusManager.current
    val order by remember(state.messages) {
        lazy(LazyThreadSafetyMode.NONE) { state.messages.map { it.id } }
    }
    var selection by rememberSaveable(ownDeviceId, stateSaver = MessageSelectionSaver) {
        mutableStateOf(MessageSelection())
    }
    val selected = remember(selection, state.messages) { selection.ordered(state.messages) }
    val selecting = selected.isNotEmpty()
    val masterSession = LocalHistorySession.current
    var shareSelection by remember(masterSession?.deviceId) { mutableStateOf<List<String>?>(null) }
    if (masterSession != null) shareSelection?.let { ids ->
        ShareHistoryDialog(masterSession, ids, onClose = { shareSelection = null }) { notice ->
            shareSelection = null
            selection = MessageSelection()
            onShowActionNotice(notice)
        }
    }
    var rangeHintShown by rememberSaveable { mutableStateOf(false) }
    fun clearSelection() { selection = MessageSelection() }
    fun selectThrough(id: String) {
        if (state.isDeleting || state.deleteTargets.isNotEmpty()) return
        if (state.editing != null || state.isSending) {
            onShowActionNotice(if (state.editing != null) "请先保存或取消编辑" else "正在发送，请稍候")
            return
        }
        if (!selecting) {
            focus.clearFocus()
            if (!rangeHintShown && order.size > 1) {
                onShowActionNotice("再长按一条，可选中整段")
                rangeHintShown = true
            }
        }
        selection = selection.through(id, order)
    }
    BackHandler(enabled = selecting || state.editing != null) {
        if (selecting) clearSelection() else onCancelEdit()
    }
    LaunchedEffect(state.messages, state.isInitialLoading) {
        if (selection.ids.isNotEmpty() && !state.isInitialLoading) selection = selection.retain(order)
    }
    var wasUploading by remember { mutableStateOf(false) }
    var wasDeleting by remember { mutableStateOf(false) }

    fun copyMessages(messages: List<TimelineMessage>) {
        val value = clipboardText(messages)
        if (value.isEmpty()) return
        runCatching {
            val clipboard = requireNotNull(context.getSystemService(ClipboardManager::class.java))
            clipboard.setPrimaryClip(ClipData.newPlainText("TransDot", value))
        }
            .onSuccess {
                val notice = when {
                    messages.all { it.type != "text" } -> if (messages.size == 1) "已复制文件名" else "已复制 ${messages.size} 个文件名"
                    messages.size == 1 -> "已复制"
                    messages.any { it.type != "text" } -> "已复制文字和文件名"
                    else -> "已复制 ${messages.size} 条消息"
                }
                onShowActionNotice(notice)
                if (selecting) clearSelection()
            }
            .onFailure { onShowActionNotice("复制失败，请减少选择数量后重试") }
    }

    LaunchedEffect(state.isUploading, state.uploadSucceeded) {
        if (wasUploading && state.uploadSucceeded) onShowActionNotice("文件上传完成")
        wasUploading = state.isUploading
    }
    LaunchedEffect(state.isDeleting, state.errorMessage) {
        if (wasDeleting && !state.isDeleting && state.deleteTargets.isEmpty() && state.errorMessage == null) {
            onShowActionNotice("消息已删除")
            clearSelection()
        }
        wasDeleting = state.isDeleting
    }

    suspend fun scrollToBottom(animated: Boolean) {
        val itemCount = snapshotFlow { listState.layoutInfo.totalItemsCount }.first { it > 0 }
        val lastIndex = itemCount - 1
        programmaticScroll = true
        isFollowingLatest = true
        try {
            if (animated) listState.animateScrollToItem(lastIndex) else listState.scrollToItem(lastIndex)
            val lastItem = listState.layoutInfo.visibleItemsInfo.lastOrNull { it.index == lastIndex }
            val remaining = lastItem?.let {
                it.offset + it.size - listState.layoutInfo.viewportEndOffset + listState.layoutInfo.afterContentPadding
            }?.coerceAtLeast(0) ?: 0
            if (remaining > 0) {
                if (animated) listState.animateScrollBy(remaining.toFloat()) else listState.scrollBy(remaining.toFloat())
            }
            unreadCount = 0
        } finally {
            programmaticScroll = false
        }
    }

    LaunchedEffect(listState) {
        snapshotFlow { Triple(listState.isScrollInProgress, !listState.canScrollForward, programmaticScroll) }
            .distinctUntilChanged()
            .collect { (scrolling, atBottom, automatic) ->
                if (scrolling && !automatic) isFollowingLatest = atBottom
                if (atBottom) {
                    isFollowingLatest = true
                    unreadCount = 0
                }
            }
    }
    LaunchedEffect(state.isInitialLoading, state.messages, state.highlightedMessageId) {
        if (state.isInitialLoading) return@LaunchedEffect
        val newest = state.messages.lastOrNull()
        val previous = previousMessages
        previousMessages = state.messages
        if (!initialPositioned) {
            initialPositioned = true
            if (newest != null) scrollToBottom(animated = false)
            return@LaunchedEffect
        }
        val previousID = previous.lastOrNull()?.id
        if (state.highlightedMessageId != null || newest == null || newest.id == previousID) return@LaunchedEffect

        // An append usually finds the previous tail on the second comparison.
        // Only build a set if reconnecting or deleting removed that anchor.
        val previousIndex = state.messages.indexOfLast { it.id == previousID }
        val newTail = if (previousIndex >= 0) {
            state.messages.subList(previousIndex + 1, state.messages.size)
        } else {
            val oldIDs = previous.mapTo(mutableSetOf()) { it.id }
            state.messages.filterNot { it.id in oldIDs }
        }
        if (newTail.isEmpty()) return@LaunchedEffect

        val hasOwnMessage = newTail.any { it.sourceDeviceId == ownDeviceId }
        if (selecting || state.editing != null) {
            if (!isFollowingLatest) unreadCount += newTail.count { it.sourceDeviceId != ownDeviceId }
        } else if (hasOwnMessage || isFollowingLatest) {
            scrollToBottom(animated = true)
        } else {
            unreadCount += newTail.count { it.sourceDeviceId != ownDeviceId }
        }
    }
    LaunchedEffect(state.highlightedMessageId) {
        val id = state.highlightedMessageId ?: return@LaunchedEffect
        val index = groups.indexOfFirst { group -> group.messages.any { it.id == id } }
        if (index >= 0) listState.animateScrollToItem(index + if (state.nextBefore != null) 1 else 0)
        delay(2_600)
        onClearHighlight()
    }
    Scaffold(
        contentWindowInsets = WindowInsets.safeDrawing,
        topBar = {
            if (selecting) {
                SelectionTopBar(
                    count = selected.size,
                    allSelected = selected.size == order.size,
                    moreAvailable = state.nextBefore != null,
                    onBack = ::clearSelection,
                    onSelectAll = { selection = selection.all(order) },
                    onEdit = selection.editable(state.messages)?.let { message ->
                        { clearSelection(); onBeginEdit(message) }
                    },
                )
            } else {
                Column {
                    TimelineTopBar(activeServerName, state.connectionState, onPairWindows, onOpenLanTransfer, onOpenSearch, onOpenSettings)
                    PendingHistoryNotice()
                }
            }
        },
        bottomBar = {
            if (selecting) {
                SelectionActions(
                    onCopy = { copyMessages(selected) },
                    onShare = if (masterSession == null) null else ({ shareSelection = selected.map { it.id } }),
                    onDelete = { onRequestDelete(selected) },
                    enabled = !state.isDeleting,
                )
            } else {
                MessageComposer(
                    state.draft, state.isSending, state.errorMessage, onDraftChange, onSend, onOpenPhoto, onOpenFile,
                    editing = state.editing, onCancelEdit = onCancelEdit,
                )
            }
        },
    ) { innerPadding ->
        Box(Modifier.fillMaxSize().padding(innerPadding)) {
            when {
                state.isInitialLoading -> LoadingTimeline()
                state.messages.isEmpty() && state.uploads.isEmpty() -> EmptyTimeline()
                else -> LazyColumn(
                    state = listState,
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(horizontal = AppSpacing.medium, vertical = AppSpacing.large),
                    verticalArrangement = Arrangement.spacedBy(AppSpacing.medium),
                ) {
                    if (state.nextBefore != null) {
                        item("older") {
                            Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                                OutlinedButton(onClick = onLoadOlder, enabled = !state.isLoadingOlder) {
                                    Text(if (state.isLoadingOlder) "加载中…" else "加载更早消息")
                                }
                            }
                        }
                    }
                    items(groups, key = MessageGroup::key, contentType = { it.messages.first().type }) { group ->
                        if (group.messages.first().type == "image") {
                            ImageGroup(
                                messages = group.messages,
                                own = group.messages.first().sourceDeviceId == ownDeviceId,
                                highlighted = group.messages.any { it.id == state.highlightedMessageId },
                                loadImage = loadImage,
                                onOpen = { onOpenImages(group.messages, it) },
                                onCopy = { copyMessages(group.messages) },
                                selectedIds = selection.ids,
                                selecting = selecting,
                                onToggle = { selection = selection.toggle(it) },
                                onToggleAlbum = { selection = selection.toggleAlbum(group.messages) },
                                onLongPress = ::selectThrough,
                            )
                        } else {
                            MessageBubble(
                                message = group.messages.first(),
                                own = group.messages.first().sourceDeviceId == ownDeviceId,
                                highlighted = group.messages.first().id == state.highlightedMessageId,
                                onCopy = { copyMessages(group.messages) },
                                selecting = selecting,
                                selected = group.key in selection.ids,
                                onToggle = { selection = selection.toggle(group.key) },
                                onLongPress = { selectThrough(group.key) },
                                onDownload = { onDownload(group.messages.first()) },
                            )
                        }
                    }
                    if (state.uploads.isNotEmpty()) {
                        items(state.uploads, key = UploadProgress::uploadId) { upload ->
                            UploadCard(
                                upload = upload,
                                onRetry = { onRetryUpload(upload.uploadId) },
                                onDismiss = { onDismissUpload(upload.uploadId) },
                                retryEnabled = !state.isUploading,
                            )
                        }
                    }
                }
            }
            if (state.downloadMessageId != null) {
                DownloadProgress(state, onCancelDownload, Modifier.align(Alignment.BottomCenter).padding(horizontal = AppSpacing.medium))
            }
            AnimatedVisibility(
                visible = !isFollowingLatest && !selecting && state.editing == null,
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .padding(bottom = if (state.downloadMessageId == null) AppSpacing.medium else 76.dp),
                enter = fadeIn(),
                exit = fadeOut(),
            ) {
                Surface(
                    onClick = { coroutineScope.launch { scrollToBottom(animated = true) } },
                    shape = CircleShape,
                    color = MaterialTheme.colorScheme.surfaceContainerHigh,
                    contentColor = MaterialTheme.colorScheme.primary,
                    shadowElevation = 8.dp,
                ) {
                    Row(
                        Modifier.padding(horizontal = if (unreadCount > 0) AppSpacing.medium else 13.dp, vertical = 11.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(AppSpacing.small),
                    ) {
                        Icon(
                            painter = painterResource(R.drawable.ic_arrow_down),
                            contentDescription = "跳到最新消息",
                            modifier = Modifier.size(20.dp),
                        )
                        if (unreadCount > 0) {
                            Text(
                                "${unreadCount.coerceAtMost(99)}${if (unreadCount > 99) "+" else ""} 条新消息",
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.SemiBold,
                            )
                        }
                    }
                }
            }
            val noticeBottomPadding = when {
                state.downloadMessageId != null && !isFollowingLatest -> 136.dp
                state.downloadMessageId != null || !isFollowingLatest -> 76.dp
                else -> AppSpacing.medium
            }
            ActionNoticeOverlay(
                notice = actionNotice,
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .padding(start = 24.dp, end = 24.dp, bottom = noticeBottomPadding),
            )
        }
    }
}

private val MessageSelectionSaver = listSaver<MessageSelection, String>(
    save = { listOf(it.anchor.orEmpty()) + it.ids },
    restore = { MessageSelection(it.drop(1).toSet(), it.firstOrNull()?.ifEmpty { null }) },
)

@Composable
internal fun TimelineTopBar(
    activeServerName: String,
    connection: TimelineConnectionState,
    onPairWindows: () -> Unit,
    onOpenLanTransfer: () -> Unit,
    onSearch: () -> Unit,
    onSettings: () -> Unit,
) {
    val statusLines = activeServerStatusLines(
        activeServerName,
        serverProfileStatus(
            isActive = true,
            isConnected = connection == TimelineConnectionState.Connected,
            isConnecting = connection == TimelineConnectionState.Connecting,
        ),
    )
    AppTopBar(title = "TransDot", subtitleLines = statusLines) {
        TextButton(onClick = onOpenLanTransfer, modifier = Modifier.sizeIn(minHeight = 48.dp)) {
            Icon(
                painter = painterResource(R.drawable.ic_send),
                contentDescription = null,
                modifier = Modifier.size(20.dp),
            )
            Spacer(Modifier.width(AppSpacing.tiny))
            Text("快传")
        }
        AppIconButton(
            iconRes = R.drawable.ic_qr_code,
            contentDescription = "添加浏览器",
            onClick = onPairWindows,
        )
        AppIconButton(
            iconRes = R.drawable.ic_search,
            contentDescription = "搜索消息",
            onClick = onSearch,
        )
        val update = LocalAppUpdate.current?.uiState?.collectAsStateWithLifecycle()?.value
        Box {
            val badge = update?.badge == true || update?.ready == true
            AppIconButton(
                iconRes = R.drawable.ic_settings,
                contentDescription = if (badge) "打开设置，有更新" else "打开设置",
                onClick = onSettings,
            )
            if (badge) Box(Modifier.align(Alignment.TopEnd).padding(5.dp).size(7.dp)
                .background(androidx.compose.material3.MaterialTheme.colorScheme.primary, androidx.compose.foundation.shape.CircleShape))
        }
    }
}

internal fun groupMessages(messages: List<TimelineMessage>): List<MessageGroup> {
    val result = ArrayList<MessageGroup>(messages.size)
    var first = 0
    while (first < messages.size) {
        val item = messages[first]
        var end = first + 1
        if (item.type == "image" && item.batchId != null) {
            while (end < messages.size) {
                val next = messages[end]
                if (next.type != "image" || next.batchId != item.batchId ||
                    next.sourceDeviceId != item.sourceDeviceId) break
                end++
            }
        }
        val group = if (end == first + 1) listOf(item) else messages.subList(first, end).toList()
        result.add(MessageGroup(item.id, group))
        first = end
    }
    return result
}
