package com.transdot.transferassistant.ui

import com.transdot.transferassistant.data.FileAttachment
import com.transdot.transferassistant.data.TimelineMessage
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MessageSelectionTest {
    private fun message(id: String, type: String = "text", batch: String? = null) = TimelineMessage(
        id, type, batch, "device", "windows_browser",
        if (type == "text") "  $id " else null, "2026-12-12T00:00:00Z", null,
        file = if (type == "text") null else FileAttachment(
            id, "$id.jpg", "image/jpeg", 512L, "available", null, null, "/files/$id", null,
        ),
    )

    private val items = listOf(
        message("a"), message("b", "image", "album"), message("c", "image", "album"),
        message("d", "file"), message("e"),
    )
    private val ids = items.map { it.id }

    @Test
    fun longPressSelectsFirstItemThenBothDirectionsIncludeAllTypes() {
        val one = MessageSelection().through("b", ids)
        assertEquals(setOf("b"), one.ids)
        assertEquals("b", one.anchor)
        assertNull(one.editable(items))
        assertEquals(setOf("b", "c", "d", "e"), one.through("e", ids).ids)
        assertEquals(ids.toSet(), MessageSelection().through("e", ids).through("a", ids).ids)
    }

    @Test
    fun tappingChangesTheAnchorAndDeselectingLastExits() {
        val start = MessageSelection().through("a", ids)
        assertEquals("a", start.editable(items)?.id)
        val several = start.toggle("d")
        assertNull(several.editable(items))
        assertEquals(setOf("a", "d", "e"), several.through("e", ids).ids)
        assertEquals(start, several.toggle("d"))
        assertFalse(start.toggle("a").active)
    }

    @Test
    fun refreshedListPrunesMissingIdsAndNeverAutoSelectsNewMessages() {
        val selection = MessageSelection().all(ids)
        val kept = selection.retain(listOf("a", "c", "new"))
        assertEquals(setOf("a", "c"), kept.ids)
        assertTrue(kept.anchor in kept.ids)
        assertFalse(kept.retain(emptyList()).active)
        assertEquals(kept, kept.through("missing", ids))
        assertFalse(selection.all(ids).active)
    }

    @Test
    fun mixedAttachmentsAndSeparatePhotoRunsDoNotMergeOrDuplicateKeys() {
        val mixed = listOf(message("a", "file", "x"), message("b", "image", "x"),
            message("c", "image", "x"), message("d"), message("e", "image", "x"))
        val groups = groupMessages(mixed)
        assertEquals(listOf(1, 2, 1, 1), groups.map { it.messages.size })
        assertEquals(groups.size, groups.map { it.key }.distinct().size)
        assertEquals(mixed, groups.flatMap { it.messages })
    }

    @Test
    fun selectingAnEntireAlbumIncludesHiddenTilesAndLeavesOtherMessagesAlone() {
        val album = (1..12).map { message("image-$it", "image", "album") }
        val start = MessageSelection().toggle("text").toggle("image-3")
        val all = start.toggleAlbum(album)
        assertEquals(13, all.ids.size)
        assertEquals("image-12", all.anchor)
        assertEquals(setOf("text"), all.toggleAlbum(album).ids)
        assertFalse(MessageSelection().toggleAlbum(album).toggleAlbum(album).active)
    }

    @Test
    fun loadingAnEarlierPageKeepsTheSameAnchorAndCopiesTheLatestMessageRevision() {
        val selection = MessageSelection().toggle("d")
        val reloaded = listOf(message("before")) + items + message("after")
        val span = selection.through("b", reloaded.map { it.id })
        assertEquals(listOf("b", "c", "d"), span.ordered(reloaded).map { it.id })
        val changed = items.first().copy(textContent = "更新后的内容", revision = 2)
        assertEquals(changed, MessageSelection().toggle("a").editable(listOf(changed)))
    }

    @Test
    fun copyingUsesTimelineOrderAndPreservesWhitespaceEvenWhenSelectedInReverse() {
        val chosen = MessageSelection().through("e", ids).through("a", ids).ordered(items)
        assertEquals("  a \nb.jpg\nc.jpg\nd.jpg\n  e ", clipboardText(chosen))
        assertEquals("  a ", clipboardText(listOf(items.first())))
        assertEquals(3, chosen.count { it.type != "text" })
    }

    @Test
    fun confirmationReportsNumberOfSelectedMessagesAndAttachments() {
        assertEquals("删除 5 条消息？", deleteTitle(items))
        assertTrue(deleteExplanation(items).contains("3 个附件"))
        assertTrue(deleteExplanation(items).contains("无法撤销"))
        assertTrue(deleteExplanation(items.take(1)).contains("同步"))
        assertTrue(deleteExplanation(items.takeLast(1)).contains("无法撤销"))
        assertTrue(deleteExplanation(listOf(items.first(), items.last())).contains("不含附件"))
    }
}
