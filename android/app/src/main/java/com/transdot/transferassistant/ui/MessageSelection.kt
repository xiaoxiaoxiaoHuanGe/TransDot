package com.transdot.transferassistant.ui

import com.transdot.transferassistant.data.TimelineMessage

internal data class MessageSelection(
    val ids: Set<String> = emptySet(),
    val anchor: String? = null,
) {
    val active get() = ids.isNotEmpty()

    fun toggle(id: String): MessageSelection {
        if (id !in ids) return MessageSelection(ids + id, id)
        val remaining = ids - id
        return MessageSelection(remaining, anchor?.takeIf { it in remaining } ?: remaining.lastOrNull())
    }

    // Resolve endpoints by ID at gesture time: loading older records can move every list index.
    fun through(id: String, order: List<String>): MessageSelection {
        val end = order.indexOf(id)
        if (end < 0) return this
        val start = anchor?.let { order.indexOf(it) }?.takeIf { it >= 0 } ?: end
        val span = order.subList(minOf(start, end), maxOf(start, end) + 1)
        return MessageSelection(ids + span, id)
    }

    fun toggleAlbum(album: List<TimelineMessage>): MessageSelection {
        val group = album.map { it.id }
        if (!ids.containsAll(group)) return MessageSelection(ids + group, group.lastOrNull())
        val remaining = ids - group.toSet()
        return MessageSelection(remaining, anchor?.takeIf { it in remaining } ?: remaining.lastOrNull())
    }

    fun retain(order: List<String>): MessageSelection {
        val remaining = ids.intersect(order.toSet())
        return MessageSelection(remaining, anchor?.takeIf { it in remaining } ?: remaining.lastOrNull())
    }

    fun all(order: List<String>): MessageSelection =
        if (ids == order.toSet()) MessageSelection() else MessageSelection(order.toSet(), order.lastOrNull())

    fun ordered(messages: List<TimelineMessage>) =
        if (ids.isEmpty()) emptyList() else messages.filter { it.id in ids }

    fun editable(messages: List<TimelineMessage>): TimelineMessage? =
        ids.singleOrNull()?.let { id -> messages.firstOrNull { it.id == id && it.type == "text" } }
}

internal fun clipboardText(messages: List<TimelineMessage>) = messages.joinToString("\n") {
    if (it.type == "text") it.textContent.orEmpty() else it.file?.originalFilename.orEmpty()
}

internal fun deleteTitle(messages: List<TimelineMessage>) =
    if (messages.size > 1) "删除 ${messages.size} 条消息？" else "删除这条消息？"

internal fun deleteExplanation(messages: List<TimelineMessage>): String {
    val attachments = messages.count { it.type != "text" }
    val content = when {
        attachments > 0 -> "包含 ${attachments} 个附件，原文件和缩略图会一并删除。"
        messages.size > 1 -> "所选消息不含附件。"
        else -> ""
    }
    return content + "删除会同步到其他设备，无法撤销。"
}
