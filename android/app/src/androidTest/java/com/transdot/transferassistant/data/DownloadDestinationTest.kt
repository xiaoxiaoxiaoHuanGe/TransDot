package com.transdot.transferassistant.data

import android.content.ContentResolver
import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import android.content.pm.ProviderInfo
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.CancellationSignal
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.DocumentsProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.UUID

// The resolver is local to the test process. No provider is registered with Android.
@RunWith(AndroidJUnit4::class)
@SdkSuppress(minSdkVersion = 29)
class DownloadDestinationTest {
    private val attachment = FileAttachment(
        id = "example", originalFilename = "资料.txt", mimeType = "text/plain", sizeBytes = 8L,
        status = "available", expiresAt = null, expiredReason = null,
        downloadUrl = "/example", thumbnailUrl = null,
    )

    @Test
    fun clipboardPicturesInOneSecondSaveSeparatelyAndRetryFindsTheRightFile() = withFolder { manager, folder ->
        fun picture(id: String) = requireNotNull(TimelineMessage(
            id, "image", null, "device", "windows", null, "2026-12-30T09:35:17.123Z", null,
            attachment.copy(id = id, originalFilename = "image.png", mimeType = "image/png"),
        ).fileForDownload)

        val old = folder.seed("image.png", "previous")
        val first = picture("aa12bc34-2584-4a89-a1a1-be061e321abc")
        val second = picture("bb12bc34-2584-4a89-a1a1-be061e321abc")
        val a = (manager.prepare(first, "owner", false) as DownloadPlan.New).document
        folder.write(a.uri, "first")
        val b = (manager.prepare(second, "owner", false) as DownloadPlan.New).document
        folder.write(b.uri, "second")
        assertEquals("TransDot_20261230_093517_aa12bc34.png", a.name)
        assertEquals("TransDot_20261230_093517_bb12bc34.png", b.name)
        val retry = manager.prepare(first, "owner", false) as DownloadPlan.Existing
        assertEquals(a.uri, retry.document.uri)
        val copy = (manager.prepare(first, "owner", true) as DownloadPlan.New).document
        assertEquals("TransDot_20261230_093517_aa12bc34 (1).png", copy.name)
        assertEquals("first", folder.read(a.uri))
        assertEquals("second", folder.read(b.uri))
        assertEquals("previous", folder.read(old))
    }

    @Test
    fun detectsExistingFileBeforeCreatingAnything() = withFolder { manager, folder ->
        val uri = folder.seed("资料.txt", "original")
        val existing = manager.prepare(attachment, "owner", false) as DownloadPlan.Existing
        assertEquals(uri, existing.document.uri)
        assertEquals("资料.txt", existing.document.name)
        assertEquals(8L, existing.document.size)
        assertEquals(1, folder.count)
        assertEquals("original", folder.read(uri))
    }

    @Test
    fun pickerNeverOverwritesExistingDocumentAndRemembersOnlyThisOwner() = withFolder { manager, folder ->
        manager.clearDefaultTree()
        val owner = "owner"
        val saved = folder.seed("自定义名称.txt", "other")
        assertEquals(DownloadPlan.Pick(false), manager.prepare(attachment, owner, false))
        val existing = manager.picked(attachment, saved) as DownloadPlan.Existing
        assertEquals("自定义名称.txt", existing.document.name)
        assertEquals(5L, existing.document.size)
        manager.rememberSave(attachment, owner, saved)
        val remembered = manager.prepare(attachment, owner, false) as DownloadPlan.Existing
        assertEquals(saved, remembered.document.uri)
        assertEquals(DownloadPlan.Pick(false), manager.prepare(attachment, "other-owner", false))
        assertEquals(DownloadPlan.Pick(false), manager.prepare(attachment, owner, true))
        assertEquals("other", folder.read(saved))
        folder.deleteDocument(DocumentsContract.getDocumentId(saved))
        assertEquals(DownloadPlan.Pick(false), manager.prepare(attachment, owner, false))
    }

    @Test
    fun discardingPartialCopyPreservesOriginalAndPreviousCopy() = withFolder { manager, folder ->
        val original = folder.seed("资料.txt", "original")
        val previous = folder.seed("资料 (1).txt", "previous")
        val copy = (manager.prepare(attachment, "owner", true) as DownloadPlan.New).document
        assertEquals("资料 (2).txt", copy.name)
        assertNotEquals(original, copy.uri)
        folder.write(copy.uri, "part")
        assertEquals("part", folder.read(copy.uri))
        assertTrue(manager.discard(copy.uri))
        assertFalse(folder.exists(copy.uri))
        assertEquals(2, folder.count)
        assertEquals("original", folder.read(original))
        assertEquals("previous", folder.read(previous))
    }

    @Test
    fun cancellationMakesOriginalNameAvailableAgain() = withFolder { manager, folder ->
        val first = (manager.prepare(attachment, "owner", false) as DownloadPlan.New).document
        folder.write(first.uri, "half")
        assertTrue(manager.discard(first.uri))
        assertEquals(0, folder.count)
        val retry = (manager.prepare(attachment, "owner", false) as DownloadPlan.New).document
        assertEquals("资料.txt", retry.name)
        assertNotEquals(first.uri, retry.uri)
    }

    private fun withFolder(test: (DownloadDestinationManager, TestFolder) -> Unit) {
        val target = InstrumentationRegistry.getInstrumentation().targetContext
        check(target.packageName == "com.transdot.transferassistant.debug")
        val id = UUID.randomUUID().toString()
        val folder = TestFolder(target.cacheDir, target.packageName + ".testfolder." + id)
        val resolver = ContentResolver.wrap(folder)
        val settings = mutableSetOf<String>()
        val isolated = object : ContextWrapper(target) {
            override fun getApplicationContext(): Context = this
            override fun getContentResolver(): ContentResolver = resolver
            override fun getSharedPreferences(name: String, mode: Int): SharedPreferences {
                val key = "download-test-$id-$name"
                settings.add(key)
                return super.getSharedPreferences(key, mode)
            }

            override fun revokeUriPermission(uri: Uri, modeFlags: Int) {
                check(uri.authority == folder.testAuthority)
            }
        }
        try {
            folder.attachInfo(isolated, ProviderInfo().apply {
                authority = folder.testAuthority
                exported = true
                grantUriPermissions = true
                readPermission = "android.permission.MANAGE_DOCUMENTS"
                writePermission = readPermission
            })
            val preferences = AppPreferences(isolated)
            preferences.setDefaultSaveTree(folder.tree)
            test(DownloadDestinationManager(isolated, preferences), folder)
        } finally {
            folder.cleanup()
            settings.forEach { target.deleteSharedPreferences(it) }
        }
    }

    private class TestFolder(private val cache: File, val testAuthority: String) : DocumentsProvider() {
        private data class Entry(val name: String, val mime: String, val file: File)
        private val documents = mutableMapOf<String, Entry>()
        val tree: Uri = DocumentsContract.buildTreeDocumentUri(testAuthority, "root")
        val count get() = documents.size

        fun seed(name: String, content: String): Uri {
            val id = createDocument("root", "text/plain", name)
            documents.getValue(id).file.writeText(content)
            return DocumentsContract.buildDocumentUriUsingTree(tree, id)
        }

        fun write(uri: Uri, content: String) {
            requireNotNull(context?.contentResolver?.openOutputStream(uri, "w")).use {
                it.write(content.toByteArray())
            }
        }

        fun exists(uri: Uri) = documents.containsKey(DocumentsContract.getDocumentId(uri))
        fun read(uri: Uri) = documents.getValue(DocumentsContract.getDocumentId(uri)).file.readText()
        fun cleanup() = documents.values.forEach { it.file.delete() }

        override fun onCreate() = true
        override fun isChildDocument(parentDocumentId: String, documentId: String) =
            parentDocumentId == "root" && documentId in documents

        override fun createDocument(parentDocumentId: String, mimeType: String, displayName: String): String {
            check(parentDocumentId == "root")
            check(documents.values.none { it.name == displayName })
            val file = File.createTempFile("download-test-", ".tmp", cache)
            documents[file.name] = Entry(displayName, mimeType, file)
            return file.name
        }

        override fun openDocument(documentId: String, mode: String, signal: CancellationSignal?): ParcelFileDescriptor =
            ParcelFileDescriptor.open(documents.getValue(documentId).file, ParcelFileDescriptor.parseMode(mode))

        override fun deleteDocument(documentId: String) {
            check(documents.getValue(documentId).file.delete())
            documents.remove(documentId)
        }

        override fun queryRoots(projection: Array<out String>?): Cursor = MatrixCursor(arrayOf("root_id"))

        override fun queryDocument(documentId: String, projection: Array<out String>?) =
            rows(projection, documents.filterKeys { it == documentId })

        override fun queryChildDocuments(parentDocumentId: String, projection: Array<out String>?, sortOrder: String?): Cursor {
            check(parentDocumentId == "root")
            return rows(projection, documents)
        }

        private fun rows(projection: Array<out String>?, selected: Map<String, Entry>): Cursor {
            val columns = projection ?: arrayOf(
                Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_SIZE, Document.COLUMN_MIME_TYPE,
            )
            return MatrixCursor(columns).apply {
                for ((key, entry) in selected) {
                    addRow(columns.map {
                        when (it) {
                            Document.COLUMN_DOCUMENT_ID -> key
                            Document.COLUMN_DISPLAY_NAME -> entry.name
                            Document.COLUMN_SIZE -> entry.file.length()
                            Document.COLUMN_MIME_TYPE -> entry.mime
                            Document.COLUMN_FLAGS -> Document.FLAG_SUPPORTS_DELETE or Document.FLAG_SUPPORTS_WRITE
                            else -> null
                        }
                    })
                }
            }
        }
    }
}
