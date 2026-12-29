package com.transdot.transferassistant.ui

import android.net.Uri
import android.os.Build
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.sizeIn
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Button
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Surface
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.transdot.transferassistant.R
import com.transdot.transferassistant.lan.LanDiscovery
import com.transdot.transferassistant.lan.LanComputer
import com.transdot.transferassistant.ui.components.AppStatusPanel
import com.transdot.transferassistant.ui.components.AppTopBar
import com.transdot.transferassistant.ui.components.StatusTone
import com.transdot.transferassistant.ui.theme.AppSpacing

@Composable
fun LanTransferScreen(
    state: LanTransferUiState,
    receiveFolderLabel: String?,
    discovery: LanDiscovery,
    onSelectComputer: (String) -> Boolean,
    onSwitchComputer: () -> Unit,
    onFilesSelected: (List<Uri>, String) -> Unit,
    onReceiveFolderSelected: (Uri?) -> Unit,
    onRetry: (String, String?) -> Unit,
    onCancel: (String) -> Unit,
    onReconnect: () -> Unit,
    onClearError: () -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val updateModel = LocalAppUpdate.current
    val busy = state.items.any { it.status == LanTransferStatus.Transferring || it.status == LanTransferStatus.Queued }
    androidx.compose.runtime.SideEffect { updateModel?.lanBusy = busy }
    androidx.compose.runtime.DisposableEffect(updateModel) { onDispose { updateModel?.lanBusy = false } }
    var exitRequested by rememberSaveable { mutableStateOf(false) }
    fun leave() { if (busy) exitRequested = true else onBack() }
    BackHandler { leave() }
    if (exitRequested) AlertDialog(
        onDismissRequest = { exitRequested = false },
        title = { Text("结束快传？") },
        text = { Text("未完成的传输将取消。") },
        confirmButton = { TextButton(onClick = onBack) { Text("结束快传") } },
        dismissButton = { TextButton(onClick = { exitRequested = false }) { Text("继续传输") } },
    )
    var pickerSession by rememberSaveable { mutableStateOf<String?>(null) }
    var localError by rememberSaveable { mutableStateOf<String?>(null) }
    val filePicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        if (uris.isNotEmpty()) {
            val session = pickerSession
            if (session != null && session == discovery.sessionId) onFilesSelected(uris, session)
            else localError = "LAN_PEER_CHANGED"
        }
        pickerSession = null
    }
    val folderPicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        if (uri != null) runCatching { onReceiveFolderSelected(uri) }
            .onSuccess { localError = null; onClearError() }
            .onFailure { localError = "DESTINATION_UNAVAILABLE" }
    }
    val connected = state.connection == LanConnectionStatus.Connected && discovery.sessionId != null
    val target = discovery.target
    val systemFolder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
    val folder = receiveFolderLabel ?: if (systemFolder) "下载 / TransDot" else "选择接收文件夹"
    val connectionText = when (state.connection) {
        LanConnectionStatus.Waiting -> if (discovery.peers.isEmpty()) "正在查找电脑" else "选择电脑"
        LanConnectionStatus.Connecting -> "正在直连…"
        LanConnectionStatus.Connected -> "已直连 · 文件不经过服务器"
        LanConnectionStatus.Failed -> "直连中断"
        LanConnectionStatus.Closed -> "连接已关闭"
    }
    val queue = remember(state.items, state.currentFileId) {
        state.items.sortedBy { item ->
            when {
                item.id == state.currentFileId -> 0
                item.status == LanTransferStatus.Queued -> 1
                else -> 2
            }
        }
    }
    Scaffold(
        modifier = modifier.fillMaxSize(),
        topBar = { AppTopBar("局域网快传", subtitle = connectionText, onBack = ::leave) },
    ) { padding ->
        LazyColumn(
            modifier = Modifier.fillMaxSize().padding(padding),
            contentPadding = PaddingValues(horizontal = AppSpacing.large, vertical = AppSpacing.medium),
            verticalArrangement = Arrangement.spacedBy(AppSpacing.medium),
        ) {
            if (discovery.sessionId != null) {
                item("connection") {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        ComputerLabel(target, Modifier.weight(1f))
                        if (discovery.supported) TextButton(enabled = !busy, onClick = {
                            localError = null
                            onClearError()
                            onSwitchComputer()
                        }) { Text("切换电脑") }
                    }
                }
            } else if (discovery.peers.isNotEmpty()) {
                items(discovery.peers, key = { "computer-" + it.id }) { computer ->
                    Surface(
                        onClick = {
                            onClearError()
                            localError = if (onSelectComputer(computer.id)) null else "LAN_PEER_OFFLINE"
                        },
                        shape = MaterialTheme.shapes.medium,
                        color = MaterialTheme.colorScheme.surfaceContainer,
                    ) {
                        Row(Modifier.fillMaxWidth().padding(AppSpacing.medium), verticalAlignment = Alignment.CenterVertically) {
                            ComputerLabel(computer, Modifier.weight(1f))
                            Text("连接", color = MaterialTheme.colorScheme.primary, style = MaterialTheme.typography.labelLarge)
                        }
                    }
                }
            } else if (state.connection == LanConnectionStatus.Waiting) {
                item("scan") {
                    Text("在同一局域网的电脑上打开快传。", color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
            item("actions") {
                Column(
                    modifier = Modifier.fillMaxWidth(),
                    verticalArrangement = Arrangement.spacedBy(AppSpacing.small),
                ) {
                    if (connected) Button(
                        onClick = {
                            pickerSession = discovery.sessionId
                            filePicker.launch(arrayOf("*/*"))
                        },
                        modifier = Modifier.fillMaxWidth().sizeIn(minHeight = 48.dp),
                    ) {
                        Icon(painterResource(R.drawable.ic_send), contentDescription = null, Modifier.size(20.dp))
                        Spacer(Modifier.width(AppSpacing.small))
                        Text(if (busy) "添加文件" else "选择文件")
                    }
                    OutlinedButton(
                        onClick = { folderPicker.launch(null) },
                        enabled = !busy,
                        modifier = Modifier.fillMaxWidth().sizeIn(minHeight = 48.dp),
                    ) {
                        Icon(painterResource(R.drawable.ic_download), contentDescription = null, Modifier.size(20.dp))
                        Spacer(Modifier.width(AppSpacing.small))
                        Text(if (receiveFolderLabel == null && !systemFolder) folder else "保存到 $folder", maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    if (systemFolder && receiveFolderLabel != null) TextButton(
                        onClick = { onReceiveFolderSelected(null); onClearError() }, enabled = !busy,
                        modifier = Modifier.align(Alignment.End),
                    ) { Text("恢复到下载目录") }
                }
            }
            (localError ?: state.error)?.let { error ->
                item("error") {
                    AppStatusPanel(StatusTone.Error, lanErrorTitle(error), lanErrorMessage(error))
                    TextButton(onClick = { localError = null; onClearError() }, modifier = Modifier.sizeIn(minHeight = 48.dp)) { Text("关闭提示") }
                }
            }
            if (state.connection == LanConnectionStatus.Failed) {
                item("retry") {
                    OutlinedButton(onClick = onReconnect, modifier = Modifier.fillMaxWidth().sizeIn(minHeight = 48.dp)) { Text("重新连接") }
                }
            }
            if (state.items.isNotEmpty()) {
                if (state.items.size > 1) item("summary") {
                    val completed = state.items.count { it.status == LanTransferStatus.Completed }
                    Text("已完成 $completed / ${state.items.size}", style = MaterialTheme.typography.labelLarge)
                }
                items(queue, key = { "file-" + it.id }, contentType = { "transfer" }) { item ->
                    LanTransferRow(
                        item = item,
                        active = state.currentFileId == item.id,
                        canRetry = connected,
                        onRetry = { onRetry(item.id, discovery.sessionId) },
                        onCancel = { onCancel(item.id) },
                    )
                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                }
            }
        }
    }
}

@Composable
private fun ComputerLabel(computer: LanComputer?, modifier: Modifier) {
    Row(modifier, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(AppSpacing.medium)) {
        Icon(painterResource(R.drawable.ic_monitor), null, Modifier.size(28.dp), tint = MaterialTheme.colorScheme.primary)
        Column(Modifier.weight(1f)) {
            Text(computer?.name ?: "电脑", style = MaterialTheme.typography.titleMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
            if (computer != null) Text(
                (if (computer.kind == "desktop") "桌面端" else "浏览器") + if (computer.temporary) " · 临时授权" else " · 长期信任",
                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

@Composable
private fun LanTransferRow(
    item: LanTransferItem,
    active: Boolean,
    canRetry: Boolean,
    onRetry: () -> Unit,
    onCancel: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(modifier.fillMaxWidth().padding(vertical = AppSpacing.small), verticalArrangement = Arrangement.spacedBy(AppSpacing.small)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top) {
            Icon(
                painterResource(if (item.direction == LanTransferDirection.Sending) R.drawable.ic_upload else R.drawable.ic_download),
                contentDescription = null,
                modifier = Modifier.padding(top = 2.dp).size(20.dp),
                tint = MaterialTheme.colorScheme.primary,
            )
            Spacer(Modifier.width(AppSpacing.medium))
            Column(Modifier.weight(1f)) {
                Text(item.name, style = MaterialTheme.typography.bodyLarge, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(
                    transferDetail(item),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            when {
                active || item.status == LanTransferStatus.Queued -> TextButton(onClick = onCancel, modifier = Modifier.sizeIn(minWidth = 48.dp, minHeight = 48.dp)) { Text("取消") }
                canRetry && item.direction == LanTransferDirection.Sending && item.status in setOf(LanTransferStatus.Failed, LanTransferStatus.Cancelled) ->
                    TextButton(onClick = onRetry, modifier = Modifier.sizeIn(minWidth = 48.dp, minHeight = 48.dp)) { Text("重试") }
            }
        }
        if (item.status == LanTransferStatus.Transferring) {
            LinearProgressIndicator(progress = { item.progress }, modifier = Modifier.fillMaxWidth(), gapSize = 0.dp)
        }
    }
}

internal fun transferDetail(item: LanTransferItem) = when (item.status) {
    LanTransferStatus.Queued -> "等待中 · ${formatBytes(item.size)}"
    LanTransferStatus.Transferring -> when {
        item.transferredBytes >= item.size -> "正在校验 · ${formatBytes(item.size)}"
        item.transferredBytes == 0L -> "准备中 · ${formatBytes(item.size)}"
        else -> "${(item.progress * 100).toInt().coerceAtMost(99)}% · ${formatBytes(item.transferredBytes)} / ${formatBytes(item.size)} · ${formatBytes(item.speedBytesPerSecond)}/s"
    }
    LanTransferStatus.Completed -> (if (item.direction == LanTransferDirection.Sending) "已发送" else "已保存") + " · ${formatBytes(item.size)}"
    LanTransferStatus.Failed -> lanErrorTitle(item.error.orEmpty())
    LanTransferStatus.Cancelled -> "已取消"
}

private fun lanErrorTitle(code: String) = when (code) {
    "DESTINATION_UNAVAILABLE" -> "接收文件夹不可用"
    "LAN_DIRECT_TIMEOUT" -> "8 秒内未能直连"
    "LAN_PEER_OFFLINE" -> "电脑已离线"
    "LAN_PEER_CHANGED" -> "连接已更换，文件未发送"
    "LAN_RECEIVE_OVERFLOW" -> "接收速度跟不上发送速度"
    "DESTINATION_WRITE_FAILED" -> "无法写入文件"
    "FILE_TOO_LARGE" -> "单个文件最多 2 GB"
    "SOURCE_CHANGED" -> "源文件大小已变化"
    "FILE_HASH_MISMATCH" -> "文件校验失败"
    "TOO_MANY_FILES" -> "一次最多选择 20 个文件"
    else -> "局域网传输失败"
}

private fun lanErrorMessage(code: String) = when (code) {
    "LAN_DIRECT_TIMEOUT", "LAN_PEER_OFFLINE", "LAN_DATA_CHANNEL_CLOSED" ->
        "请检查两端网络后重新连接。"
    "LAN_PEER_CHANGED" -> "请确认电脑后重新发送。"
    "DESTINATION_UNAVAILABLE", "DESTINATION_WRITE_FAILED" -> "请检查存储空间，或更换接收文件夹。"
    else -> "不会转为云端传输，请检查文件或重试。"
}

private fun formatBytes(bytes: Long): String = when {
    bytes >= 1024L * 1024 * 1024 -> "%.2f GB".format(bytes / (1024.0 * 1024 * 1024))
    bytes >= 1024L * 1024 -> "%.1f MB".format(bytes / (1024.0 * 1024))
    bytes >= 1024 -> "%.1f KB".format(bytes / 1024.0)
    else -> "$bytes B"
}
