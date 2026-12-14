package com.transdot.transferassistant.data

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okio.Buffer
import org.junit.Assert.*
import org.junit.Test

class AttachmentBodyTest {
    @Test fun namedHtmlUsesFilePartAndByteLengthOnlyForNewTickets() {
        val bytes = "<p>中文</p>".toByteArray()
        val original = bytes.toRequestBody("text/html".toMediaType())
        fun build(format: String) = Request.Builder().url("https://example.org/")
            .putAttachment(original, format, "中文.html").build()
        val req = build("multipart")
        assertEquals("PUT", req.method)
        assertEquals(bytes.size.toString(), req.header("X-File-Size"))
        val form = req.body as MultipartBody
        assertTrue(form.contentLength() > bytes.size)
        assertEquals(1, form.size)
        assertEquals("form-data; name=\"file\"; filename=\"中文.html\"", form.part(0).headers?.get("Content-Disposition"))
        val sink = Buffer()
        form.part(0).body.writeTo(sink)
        assertArrayEquals(bytes, sink.readByteArray())
        val legacy = build("")
        assertNull(legacy.header("X-File-Size"))
        assertSame(original, legacy.body)
    }
}
