package com.transdot.transferassistant.data

import org.junit.Assert.assertEquals
import org.junit.Test

class FileNamingTest {
    private fun message(
        name: String = "image.png",
        mime: String = "image/png",
        id: String = "aa12bc34-2584-4a89-a1a1-be061e321abc",
        time: String = "2026-12-30T09:35:17.456789Z",
    ) = TimelineMessage(
        "msg", "image", null, "desktop", "windows", null, time, null,
        FileAttachment(id, name, mime, 42, "available", null, null, "/download", null),
    )

    @Test
    fun clipboardNameIsStablePerAttachmentAndDoesNotChangeTheOriginal() {
        val first = message()
        val second = message(id = "bb12bc34-2584-4a89-a1a1-be061e321abc")
        val name = "TransDot_20261230_093517_aa12bc34.png"
        assertEquals(name, first.fileForDownload?.originalFilename)
        assertEquals(name, first.copy().fileForDownload?.originalFilename)
        assertEquals("TransDot_20261230_093517_bb12bc34.png", second.fileForDownload?.originalFilename)
        assertEquals("image.png", first.file?.originalFilename)
        assertEquals("TransDot_20261230_093517_aa12bc34 (1).png", allocateDocumentName(name, setOf(name)))
    }

    @Test
    fun handlesNumberedImagesAndMissingExtensionsWithoutChangingFormat() {
        val stem = "TransDot_20261230_093517_aa12bc34"
        assertEquals("$stem.JPG", message("IMAGE (2).JPG", "image/jpeg").fileForDownload?.originalFilename)
        assertEquals("$stem.webp", message("image(1).webp", "application/octet-stream").fileForDownload?.originalFilename)
        assertEquals("$stem.png", message("image").fileForDownload?.originalFilename)
        assertEquals("TransDot_aa12bc34.png", message(time = "invalid").fileForDownload?.originalFilename)
    }

    @Test
    fun keepsMeaningfulNamesAndOtherFileTypes() {
        for (name in listOf("截图 01.png", "image-edit.png", "IMG_0421.JPG", "image.png.exe")) {
            assertEquals(name, message(name).fileForDownload?.originalFilename)
        }
        assertEquals("image.pdf", message("image.pdf", "application/pdf").fileForDownload?.originalFilename)
        assertEquals("image", message("image", "text/plain").fileForDownload?.originalFilename)
    }

    @Test
    fun allocatesSuffixBeforeExtension() {
        assertEquals("report (2).pdf", allocateDocumentName("report.pdf", setOf("report.pdf", "report (1).pdf")))
        assertEquals("archive (1)", allocateDocumentName("archive", setOf("archive")))
    }
}
