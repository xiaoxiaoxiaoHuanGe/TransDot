package com.transdot.transferassistant.ui

import android.graphics.Bitmap
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.border
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.ui.text.intl.Locale as ComposeLocale
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.BiasAbsoluteAlignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.transdot.transferassistant.R
import com.transdot.transferassistant.data.FileAttachment
import com.transdot.transferassistant.data.TimelineMessage
import com.transdot.transferassistant.data.UploadProgress
import com.transdot.transferassistant.ui.components.AppIconButton
import com.transdot.transferassistant.ui.theme.AppSpacing
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone

@Composable
internal fun MessageBubble(
    message: TimelineMessage,
    own: Boolean,
    highlighted: Boolean,
    onCopy: () -> Unit,
    onLongPress: () -> Unit,
    onDownload: () -> Unit,
    selecting: Boolean = false,
    selected: Boolean = false,
    onToggle: () -> Unit = {},
) {
    val alignment = if (own) Alignment.End else Alignment.Start
    val colors = MaterialTheme.colorScheme
    val textMessage = message.type == "text"
    val normalAction = if (selecting) Modifier else Modifier
        .clip(messageShape(own))
        .combinedClickable(
            onClickLabel = if (textMessage) "复制文字" else "复制文件名",
            onClick = onCopy,
            onLongClickLabel = "选择消息",
            onLongClick = onLongPress,
        )
    val rowAction = if (selecting) Modifier
        .clip(MaterialTheme.shapes.medium)
        .background(if (selected) colors.primaryContainer.copy(alpha = .55f) else Color.Transparent)
        .selectionGestures(selected, onToggle, onLongPress)
        .padding(horizontal = AppSpacing.tiny) else Modifier

    Row(Modifier.fillMaxWidth().then(rowAction), verticalAlignment = Alignment.CenterVertically) {
        if (selecting) {
            SelectionMark(selected)
            Spacer(Modifier.width(AppSpacing.small))
        }
        Column(Modifier.weight(1f), horizontalAlignment = alignment) {
            MessageMeta(message)
            if (textMessage) {
                Surface(
                    modifier = Modifier.widthIn(max = 340.dp).then(normalAction),
                    shape = messageShape(own),
                    color = when {
                        highlighted -> colors.tertiaryContainer
                        own -> colors.primary
                        else -> colors.surfaceContainer
                    },
                    contentColor = when {
                        highlighted -> colors.onTertiaryContainer
                        own -> colors.onPrimary
                        else -> colors.onSurface
                    },
                    shadowElevation = if (highlighted) 3.dp else 0.dp,
                ) {
                    Row(
                        Modifier.heightIn(min = 48.dp)
                            .padding(horizontal = AppSpacing.medium, vertical = AppSpacing.small),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(AppSpacing.medium),
                    ) {
                        Column(Modifier.weight(1f, fill = false)) {
                            Text(message.textContent.orEmpty(), style = MaterialTheme.typography.bodyLarge)
                            if (message.editedAt != null) Text("已编辑", style = MaterialTheme.typography.labelSmall)
                        }
                        if (!selecting) {
                            Icon(
                                painter = painterResource(R.drawable.ic_copy),
                                contentDescription = null,
                                modifier = Modifier.size(17.dp),
                                tint = LocalContentColor.current.copy(alpha = .8f),
                            )
                        }
                    }
                }
            } else {
                FileCard(requireNotNull(message.file), own, onDownload, selecting, normalAction)
            }
        }
    }
}

@Composable
private fun FileCard(
    file: FileAttachment,
    own: Boolean,
    onDownload: () -> Unit,
    selecting: Boolean,
    modifier: Modifier = Modifier,
) {
    Surface(
        modifier = Modifier.widthIn(min = 280.dp, max = 340.dp).then(modifier),
        shape = messageShape(own),
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = .7f)),
    ) {
        Row(Modifier.padding(AppSpacing.medium), verticalAlignment = Alignment.CenterVertically) {
            Box(
                Modifier.size(44.dp).background(MaterialTheme.colorScheme.primaryContainer, RoundedCornerShape(12.dp)),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    fileExtension(file.originalFilename),
                    color = MaterialTheme.colorScheme.onPrimaryContainer,
                    style = MaterialTheme.typography.labelSmall,
                )
            }
            Column(Modifier.weight(1f).padding(horizontal = AppSpacing.medium)) {
                Text(file.originalFilename, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.titleSmall)
                Text(
                    remember(file, ComposeLocale.current, TimeZone.getDefault().id) { "${formatBytes(file.sizeBytes)} · ${fileStatus(file)}" },
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    style = MaterialTheme.typography.labelSmall,
                )
            }
            if (!selecting && file.status == "available") {
                AppIconButton(
                    iconRes = R.drawable.ic_download,
                    contentDescription = "下载 ${file.originalFilename}",
                    onClick = onDownload,
                    tint = MaterialTheme.colorScheme.primary,
                )
            }
        }
    }
}

@Composable
internal fun ImageGroup(
    messages: List<TimelineMessage>,
    own: Boolean,
    highlighted: Boolean,
    loadImage: suspend (TimelineMessage, Boolean) -> Bitmap?,
    onOpen: (Int) -> Unit,
    onCopy: () -> Unit,
    selectedIds: Set<String>,
    selecting: Boolean,
    onToggle: (String) -> Unit,
    onToggleAlbum: () -> Unit,
    onLongPress: (String) -> Unit,
) {
    val visible = if (selecting) messages else messages.take(6)
    Row(Modifier.fillMaxWidth(), horizontalArrangement = if (own) Arrangement.End else Arrangement.Start) {
        Column(Modifier.widthIn(max = 350.dp), horizontalAlignment = if (own) Alignment.End else Alignment.Start) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                MessageMeta(messages.first(), Modifier.weight(1f, fill = false))
                if (!selecting) {
                    AppIconButton(R.drawable.ic_copy, "复制图片文件名", onCopy)
                } else if (messages.size > 1) {
                    val groupSelected = messages.all { it.id in selectedIds }
                    TextButton(onClick = onToggleAlbum) { Text(if (groupSelected) "取消整组" else "选择整组") }
                }
            }
            Surface(shape = messageShape(own), shadowElevation = if (highlighted) 6.dp else 1.dp) {
                Column(Modifier.padding(3.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    visible.chunked(2).forEachIndexed { rowIndex, row ->
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(3.dp)) {
                            row.forEachIndexed { columnIndex, message ->
                                val index = rowIndex * 2 + columnIndex
                                key(message.id) {
                                    ImageTile(
                                        message = message,
                                        modifier = Modifier.weight(1f),
                                        loadImage = loadImage,
                                        onOpen = { onOpen(index) },
                                        more = if (!selecting && index == 5) messages.size - 6 else 0,
                                        selecting = selecting,
                                        selected = message.id in selectedIds,
                                        onToggle = { onToggle(message.id) },
                                        onLongPress = { onLongPress(message.id) },
                                    )
                                }
                            }
                            if (row.size == 1 && messages.size > 1) Spacer(Modifier.weight(1f))
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ImageTile(
    message: TimelineMessage,
    modifier: Modifier,
    loadImage: suspend (TimelineMessage, Boolean) -> Bitmap?,
    onOpen: () -> Unit,
    more: Int,
    selecting: Boolean,
    selected: Boolean,
    onToggle: () -> Unit,
    onLongPress: () -> Unit,
) {
    val aspect = if (message.batchId == null) 1.3f else 1f
    val preview by produceState<Pair<Bitmap?, PreviewCrop>?>(null, message.id, message.file?.thumbnailUrl, aspect) {
        value = null
        val image = loadImage(message, false)
        val crop = if (image == null) PreviewCrop(false, null) else withContext(Dispatchers.Default) {
            previewCrop(image, message.file?.id ?: message.id, aspect)
        }
        value = image to crop
    }
    val bitmap = preview?.first
    val crop = preview?.second
    val bias = (crop?.position ?: .5f) * 2 - 1
    val gesture = if (selecting) Modifier.selectionGestures(selected, onToggle, onLongPress)
        else Modifier.combinedClickable(
            onClick = onOpen,
            onClickLabel = "预览图片",
            onLongClick = onLongPress,
            onLongClickLabel = "选择图片",
        )
    Box(
        modifier.aspectRatio(aspect)
            .clip(RoundedCornerShape(12.dp))
            .border(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = .35f), RoundedCornerShape(12.dp))
            .then(gesture)
            .semantics { contentDescription = message.file?.originalFilename ?: "图片" },
    ) {
        if (bitmap != null) {
            Image(
                bitmap.asImageBitmap(),
                contentDescription = null,
                modifier = Modifier.fillMaxSize(),
                contentScale = if (crop?.position == null) ContentScale.Fit else ContentScale.Crop,
                alignment = if (crop?.vertical == true) BiasAbsoluteAlignment(0f, bias) else BiasAbsoluteAlignment(bias, 0f),
            )
        } else {
            Box(
                Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surfaceContainerHigh),
                contentAlignment = Alignment.Center,
            ) {
                if (preview == null) CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp)
                else Text("暂无预览", style = MaterialTheme.typography.labelSmall)
            }
        }
        if (message.file?.status != "available") {
            Surface(
                Modifier.align(Alignment.BottomCenter).padding(6.dp),
                shape = RoundedCornerShape(8.dp),
                color = MaterialTheme.colorScheme.scrim.copy(alpha = .7f),
            ) {
                Text("原图已过期", Modifier.padding(6.dp), color = Color.White, style = MaterialTheme.typography.labelSmall)
            }
        }
        if (more > 0) {
            Box(
                Modifier.fillMaxSize().background(Color.Black.copy(alpha = .58f)),
                contentAlignment = Alignment.Center,
            ) {
                Text("+${more + 1}", color = Color.White, fontSize = 28.sp, fontWeight = FontWeight.Bold)
            }
        }
        if (selecting) {
            if (selected) Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.scrim.copy(alpha = .28f)))
            SelectionMark(selected, Modifier.align(Alignment.TopStart).padding(AppSpacing.small))
        }
    }
}

private fun Modifier.selectionGestures(
    selected: Boolean,
    onToggle: () -> Unit,
    onRange: () -> Unit,
) = this
    .semantics { toggleableState = ToggleableState(selected) }
    .combinedClickable(
        role = Role.Checkbox,
        onClickLabel = if (selected) "取消选择" else "选中",
        onClick = onToggle,
        onLongClickLabel = "选中到这里的所有消息",
        onLongClick = onRange,
    )

@Composable
private fun SelectionMark(selected: Boolean, modifier: Modifier = Modifier) {
    val colors = MaterialTheme.colorScheme
    Box(
        modifier.size(24.dp)
            .background(if (selected) colors.primary else colors.surface, CircleShape)
            .border(1.5.dp, if (selected) colors.primary else colors.outline, CircleShape),
        contentAlignment = Alignment.Center,
    ) {
        if (selected) Icon(painterResource(R.drawable.ic_check), null, Modifier.size(18.dp), tint = colors.onPrimary)
    }
}

@Composable
private fun MessageMeta(message: TimelineMessage, modifier: Modifier = Modifier) {
    val timestamp = remember(message.createdAt, ComposeLocale.current, TimeZone.getDefault().id) {
        formatMessageTime(message.createdAt)
    }
    Text(
        "${timelineSourceLabel(message.sourceDeviceType, message.sourceDeviceName)}  ·  $timestamp",
        modifier.padding(horizontal = AppSpacing.small, vertical = 3.dp),
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        style = MaterialTheme.typography.labelSmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

internal fun timelineSourceLabel(sourceDeviceType: String, sourceDeviceName: String?): String =
    sourceDeviceName?.trim()?.takeIf(String::isNotEmpty)
        ?: if (sourceDeviceType == "android_master") "Android" else "浏览器"

@Composable
internal fun UploadCard(
    upload: UploadProgress,
    onRetry: () -> Unit,
    onDismiss: () -> Unit,
    retryEnabled: Boolean = true,
) {
    val failed = upload.state == "failed"
    Surface(Modifier.fillMaxWidth().padding(start = 56.dp), shape = MaterialTheme.shapes.medium, tonalElevation = 2.dp) {
        Column(Modifier.padding(AppSpacing.medium), verticalArrangement = Arrangement.spacedBy(if (failed) 0.dp else AppSpacing.small)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(upload.filename, Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.titleSmall)
                if (failed) {
                    TextButton(onClick = onDismiss) { Text("移除", color = MaterialTheme.colorScheme.onSurfaceVariant) }
                    if (upload.canRetry) TextButton(onClick = onRetry, enabled = retryEnabled) { Text("重试") }
                }
            }
            Text(
                when (upload.state) {
                    "queued" -> "等待上传"
                    "preparing" -> "准备上传"
                    "complete" -> "上传完成"
                    "failed" -> upload.error ?: "上传失败"
                    else -> if (upload.bytesSent == upload.totalBytes) "等待服务器确认" else "上传中 ${(upload.bytesSent * 100 / upload.totalBytes.coerceAtLeast(1)).toInt()}%"
                },
                style = MaterialTheme.typography.labelSmall,
                color = if (failed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
            )
            if (!failed && upload.state != "queued") {
                LinearProgressIndicator(
                    progress = { if (upload.totalBytes > 0) upload.bytesSent.toFloat() / upload.totalBytes else 0f },
                    modifier = Modifier.fillMaxWidth().height(5.dp).clip(CircleShape),
                )
            }
        }
    }
}

@Composable
internal fun MessageComposer(
    draft: String,
    sending: Boolean,
    errorMessage: String?,
    onDraftChange: (String) -> Unit,
    onSend: () -> Unit,
    onPhoto: () -> Unit,
    onFile: () -> Unit = {},
    editing: TimelineMessage? = null,
    onCancelEdit: () -> Unit = {},
) {
    val focusManager = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    val focusRequester = remember { FocusRequester() }
    var field by remember(editing?.id) {
        mutableStateOf(TextFieldValue(draft, selection = TextRange(draft.length)))
    }
    val value = if (field.text == draft) field else TextFieldValue(draft, selection = TextRange(draft.length))
    val byteCount = remember(draft) { draft.toByteArray().size }
    val canSend = !sending && draft.isNotBlank() && byteCount <= MAX_TEXT_BYTES

    LaunchedEffect(editing?.id) {
        if (editing != null) {
            focusRequester.requestFocus()
            keyboard?.show()
        }
    }
    fun submit() {
        if (!canSend) return
        onSend()
        focusManager.clearFocus()
    }
    Surface(color = MaterialTheme.colorScheme.surface, shadowElevation = 1.dp) {
        Column(Modifier.fillMaxWidth().navigationBarsPadding().imePadding().padding(horizontal = AppSpacing.medium, vertical = 9.dp)) {
            if (editing != null) {
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(AppSpacing.small),
                ) {
                    Icon(painterResource(R.drawable.ic_edit), null, Modifier.size(20.dp), tint = MaterialTheme.colorScheme.primary)
                    Column(Modifier.weight(1f)) {
                        Text("正在编辑", color = MaterialTheme.colorScheme.primary, style = MaterialTheme.typography.labelLarge)
                        Text(
                            editing.textContent.orEmpty().take(100),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                    TextButton(
                        onClick = { focusManager.clearFocus(); onCancelEdit() },
                        enabled = !sending,
                    ) { Text("取消") }
                }
            }
            AnimatedVisibility(errorMessage != null) {
                Text(
                    errorMessage.orEmpty(),
                    Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.errorContainer, RoundedCornerShape(12.dp)).padding(AppSpacing.small),
                    color = MaterialTheme.colorScheme.onErrorContainer,
                    style = MaterialTheme.typography.labelMedium,
                )
            }
            Row(
                Modifier.fillMaxWidth().padding(top = if (errorMessage != null) AppSpacing.small else 0.dp),
                verticalAlignment = Alignment.Bottom,
                horizontalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                TextField(
                    value = value,
                    onValueChange = { next ->
                        field = next
                        if (next.text != draft) onDraftChange(next.text)
                    },
                    modifier = Modifier.weight(1f).heightIn(min = 48.dp, max = 132.dp).focusRequester(focusRequester),
                    readOnly = sending && editing != null,
                    minLines = 1,
                    maxLines = 5,
                    placeholder = { Text("输入消息…") },
                    keyboardOptions = KeyboardOptions(imeAction = if (editing != null) ImeAction.Done else ImeAction.Send),
                    keyboardActions = KeyboardActions(onSend = { submit() }, onDone = { submit() }),
                    isError = byteCount > MAX_TEXT_BYTES,
                    shape = RoundedCornerShape(20.dp),
                    colors = TextFieldDefaults.colors(
                        focusedContainerColor = MaterialTheme.colorScheme.surfaceContainer,
                        unfocusedContainerColor = MaterialTheme.colorScheme.surfaceContainer,
                        disabledContainerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
                        focusedIndicatorColor = Color.Transparent,
                        unfocusedIndicatorColor = Color.Transparent,
                        errorIndicatorColor = Color.Transparent,
                    ),
                )
                if (editing == null) {
                    AppIconButton(iconRes = R.drawable.ic_photo, contentDescription = "选择图片", onClick = onPhoto)
                    AppIconButton(iconRes = R.drawable.ic_file, contentDescription = "选择文件", onClick = onFile)
                }
                if (draft.isNotBlank() || editing != null) {
                    Button(
                        onClick = ::submit,
                        enabled = canSend,
                        modifier = Modifier.heightIn(min = 48.dp),
                        shape = RoundedCornerShape(13.dp),
                    ) {
                        if (sending) CircularProgressIndicator(Modifier.size(19.dp), strokeWidth = 2.dp)
                        else Text(if (editing != null) "保存" else "发送")
                    }
                }
            }
            if (byteCount > 90 * 1024) {
                Text(
                    "${(byteCount + 1023) / 1024} / 100 KB",
                    modifier = Modifier.fillMaxWidth().padding(top = 3.dp, end = 59.dp),
                    textAlign = TextAlign.End,
                    color = if (byteCount > MAX_TEXT_BYTES) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                    style = MaterialTheme.typography.labelSmall,
                )
            }
        }
    }
}

internal fun formatMessageTime(value: String): String = runCatching {
    val parser = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US).apply { timeZone = TimeZone.getTimeZone("UTC") }
    val parsed = requireNotNull(parser.parse(value.take(19)))
    SimpleDateFormat("MM-dd HH:mm", Locale.getDefault()).format(parsed)
}.getOrElse { value.take(16).replace('T', ' ') }

private fun messageShape(own: Boolean) = RoundedCornerShape(
    topStart = 20.dp,
    topEnd = 20.dp,
    bottomStart = if (own) 20.dp else 6.dp,
    bottomEnd = if (own) 6.dp else 20.dp,
)

private fun fileExtension(value: String) = value.substringAfterLast('.', "FILE").uppercase().take(5)

private fun formatBytes(bytes: Long) = when {
    bytes < 1024 -> "$bytes B"
    bytes < 1024 * 1024 -> String.format(Locale.getDefault(), "%.1f KB", bytes / 1024.0)
    else -> String.format(Locale.getDefault(), "%.1f MB", bytes / 1024.0 / 1024.0)
}

internal fun fileStatus(file: FileAttachment): String = when (file.status) {
    "available" -> file.expiresAt?.takeIf { it.isNotBlank() }?.let { "${formatMessageTime(it)} 到期" } ?: "可下载"
    "uploading" -> "上传中"
    "failed" -> "上传失败"
    "deleted" -> "已删除"
    else -> "已过期"
}

private const val MAX_TEXT_BYTES = 100 * 1024
