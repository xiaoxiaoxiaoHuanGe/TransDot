package com.transdot.transferassistant.ui

import com.transdot.transferassistant.data.TimelineMessage

// Wire timestamps are UTC. RFC3339 omits trailing zeros, so a shorter
// fraction sorts *before* its extension despite 'Z' sorting after digits.
private val timelineOrder = Comparator<TimelineMessage> { left, right ->
    val a = left.createdAt
    val b = right.createdAt
    val last = minOf(a.length, b.length) - 1
    when {
        a == b -> left.id.compareTo(right.id)
        last >= 0 && a.length != b.length && (a[last] == 'Z' || b[last] == 'Z') &&
            a.regionMatches(0, b, 0, last) -> a.length.compareTo(b.length)
        else -> a.compareTo(b)
    }
}

internal fun applyMessage(
    current: List<TimelineMessage>,
    message: TimelineMessage,
    allowInsert: Boolean,
): List<TimelineMessage> {
    val existing = current.indexOfFirst { it.id == message.id }
    if (existing >= 0) {
        val previous = current[existing]
        if (previous.revision > message.revision || previous == message) return current
        return current.toMutableList().apply { this[existing] = message }
    }
    if (!allowInsert) return current
    val index = if (current.isEmpty() || timelineOrder.compare(current.last(), message) < 0) {
        current.size
    } else {
        current.binarySearch(message, timelineOrder).inv()
    }
    return buildList(current.size + 1) {
        for (i in 0 until index) add(current[i])
        add(message)
        for (i in index until current.size) add(current[i])
    }
}

// A snapshot defines the visible IDs, order and attachment state. Never
// reintroduce a missing entry when preserving a newer text revision.
internal fun reconcilePage(
    current: List<TimelineMessage>,
    page: List<TimelineMessage>,
): List<TimelineMessage> {
    if (current.isEmpty() || page.isEmpty()) return page
    if (current == page) return current
    val edits = current.asSequence().filter { it.type == "text" && it.revision > 0 }
        .associateBy { it.id }
    if (edits.isEmpty()) return page
    return page.map { item ->
        val edit = edits[item.id]
        if (edit != null && item.type == "text" && edit.revision > item.revision) {
            item.copy(textContent = edit.textContent, revision = edit.revision, editedAt = edit.editedAt)
        } else item
    }
}

internal fun mergeTimeline(
    current: List<TimelineMessage>,
    incoming: List<TimelineMessage>,
): List<TimelineMessage> {
    if (incoming.isEmpty()) return current
    if (incoming.size == 1) return applyMessage(current, incoming.first(), allowInsert = true)
    // Only index the incoming page, never the full message history.
    val pending = HashMap<String, TimelineMessage>(incoming.size)
    for (item in incoming) {
        if ((pending[item.id]?.revision ?: -1) <= item.revision) pending[item.id] = item
    }
    var changes: MutableList<TimelineMessage>? = null
    for ((index, old) in current.withIndex()) {
        val item = pending.remove(old.id) ?: continue
        if (old.revision > item.revision || old == item) continue
        if (changes == null) changes = current.toMutableList()
        changes[index] = item
    }
    val kept = changes ?: current
    if (pending.isEmpty()) return kept
    val fresh = pending.values.sortedWith(timelineOrder)
    return buildList(kept.size + fresh.size) {
        var j = 0
        for (item in kept) {
            while (j < fresh.size && timelineOrder.compare(fresh[j], item) < 0) add(fresh[j++])
            add(item)
        }
        while (j < fresh.size) add(fresh[j++])
    }
}
