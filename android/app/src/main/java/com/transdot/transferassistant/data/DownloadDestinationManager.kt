package com.transdot.transferassistant.data

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.OpenableColumns

data class DownloadDocument(val uri: Uri, val name: String, val size: Long?, val mimeType: String)

sealed interface DownloadPlan {
    data class Existing(val document: DownloadDocument) : DownloadPlan
    data class New(val document: DownloadDocument) : DownloadPlan
    data class Pick(val invalidFolder: Boolean) : DownloadPlan
}

interface DownloadDestinations {
    fun prepare(file: FileAttachment, owner: String, saveCopy: Boolean): DownloadPlan
    fun picked(file: FileAttachment, uri: Uri): DownloadPlan
    fun rememberSave(file: FileAttachment, owner: String, uri: Uri)
    fun discard(uri: Uri): Boolean
}

class DownloadDestinationManager(
    context: Context,
    private val preferences: AppPreferences,
) : DownloadDestinations {
    private val appContext = context.applicationContext
    private val resolver = appContext.contentResolver
    private val packageManager = appContext.packageManager

    fun persistDefaultTree(uri: Uri) {
        resolver.takePersistableUriPermission(
            uri,
            Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
        )
        preferences.setDefaultSaveTree(uri)
    }

    fun clearDefaultTree() = preferences.setDefaultSaveTree(null)

    // Only remember individual documents granted by the system save picker.
    // For a tree, query its current contents on every request, including files
    // saved by other apps. A matching name is not proof of matching content.
    private val recent by lazy { appContext.getSharedPreferences("recent_downloads", Context.MODE_PRIVATE) }
    private fun key(owner: String, file: FileAttachment) = "$owner/${file.id}"

    private fun describe(uri: Uri, file: FileAttachment): DownloadDocument? =
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { cursor ->
            if (!cursor.moveToFirst()) return@use null
            val name = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            val size = cursor.getColumnIndex(OpenableColumns.SIZE)
            DownloadDocument(
                uri, if (name >= 0) cursor.getString(name) ?: file.originalFilename else file.originalFilename,
                if (size >= 0 && !cursor.isNull(size)) cursor.getLong(size) else null,
                runCatching { resolver.getType(uri) }.getOrNull() ?: file.mimeType,
            )
        }

    override fun picked(file: FileAttachment, uri: Uri): DownloadPlan {
        // ACTION_CREATE_DOCUMENT grants a new document. Never truncate a
        // non-empty file even if a provider returns an existing URI instead.
        val document = describe(uri, file) ?: throw TimelineFailure.Invalid("无法确认保存位置，请重新选择。")
        return if ((document.size ?: 0L) > 0L) DownloadPlan.Existing(document) else DownloadPlan.New(document)
    }

    override fun rememberSave(file: FileAttachment, owner: String, uri: Uri) {
        if (preferences.load().defaultSaveTreeUri != null) return
        runCatching { resolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION) }
        val id = key(owner, file)
        val ids = recent.getString("order", "").orEmpty().split('|').filter { it.isNotBlank() && it != id } + id
        recent.edit().apply {
            ids.dropLast(64).forEach { remove(it) }
            putString("order", ids.takeLast(64).joinToString("|"))
            putString(id, uri.toString())
        }.apply()
    }

    override fun prepare(file: FileAttachment, owner: String, saveCopy: Boolean): DownloadPlan {
        val tree = preferences.load().defaultSaveTreeUri?.let(Uri::parse)
        if (tree == null) {
            if (!saveCopy) {
                val id = key(owner, file)
                recent.getString(id, null)?.let { stored ->
                    val doc = runCatching { describe(Uri.parse(stored), file) }.getOrNull()
                    if (doc != null) return DownloadPlan.Existing(doc)
                    recent.edit().remove(id).apply()
                }
            }
            return DownloadPlan.Pick(invalidFolder = false)
        }
        val parentId = DocumentsContract.getTreeDocumentId(tree)
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, parentId)
        val safeName = allocateDocumentName(file.originalFilename, emptySet())
        val existing = mutableSetOf<String>()
        val ids = mutableSetOf<String>()
        val projection = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID, OpenableColumns.DISPLAY_NAME,
            OpenableColumns.SIZE, DocumentsContract.Document.COLUMN_MIME_TYPE,
        )
        try {
            val result = resolver.query(children, projection, null, null, null) ?: return DownloadPlan.Pick(true)
            result.use { cursor ->
                val id = cursor.getColumnIndexOrThrow(projection[0])
                val name = cursor.getColumnIndexOrThrow(projection[1])
                val size = cursor.getColumnIndex(projection[2])
                val type = cursor.getColumnIndex(projection[3])
                while (cursor.moveToNext()) {
                    val docId = cursor.getString(id) ?: continue
                    ids.add(docId)
                    val display = cursor.getString(name) ?: continue
                    existing.add(display)
                    val mime = if (type >= 0) cursor.getString(type) else null
                    if (!saveCopy && display.equals(safeName, ignoreCase = true) && mime != DocumentsContract.Document.MIME_TYPE_DIR) {
                        val uri = DocumentsContract.buildDocumentUriUsingTree(tree, docId)
                        val length = if (size >= 0 && !cursor.isNull(size)) cursor.getLong(size) else null
                        return DownloadPlan.Existing(DownloadDocument(uri, display, length, mime ?: file.mimeType))
                    }
                }
                if (cursor.extras.getBoolean(DocumentsContract.EXTRA_LOADING)) {
                    throw TimelineFailure.Invalid("目录尚未加载完成，请稍后重试。")
                }
            }
        } catch (_: SecurityException) {
            return DownloadPlan.Pick(true)
        } catch (_: java.io.FileNotFoundException) {
            return DownloadPlan.Pick(true)
        }
        val name = allocateDocumentName(safeName, existing)
        val parent = DocumentsContract.buildDocumentUriUsingTree(tree, parentId)
        val created = try {
            DocumentsContract.createDocument(resolver, parent, file.mimeType.ifBlank { "application/octet-stream" }, name)
        } catch (_: SecurityException) {
            null
        } catch (_: java.io.FileNotFoundException) {
            null
        } ?: return DownloadPlan.Pick(true)
        if (DocumentsContract.getDocumentId(created) in ids) {
            throw TimelineFailure.Invalid("保存位置返回了已有文件，已停止下载以保留原件。")
        }
        val doc = runCatching { describe(created, file) }.getOrNull()
            ?: DownloadDocument(created, name, null, file.mimeType)
        return if ((doc.size ?: 0L) > 0) DownloadPlan.Existing(doc) else DownloadPlan.New(doc)
    }

    override fun discard(uri: Uri): Boolean = runCatching {
        if (uri.pathSegments.firstOrNull() == "tree" || DocumentsContract.isDocumentUri(appContext, uri)) DocumentsContract.deleteDocument(resolver, uri)
        else resolver.delete(uri, null, null) > 0
    }.getOrDefault(false)

    fun folderLabel(): String? = preferences.load().defaultSaveTreeUri?.let(Uri::parse)?.let { uri ->
        runCatching { DocumentsContract.getTreeDocumentId(uri).substringAfterLast(':') }.getOrNull()
            ?.takeIf(String::isNotBlank) ?: "已选择目录"
    }

    fun openFileIntent(uri: Uri, mimeType: String) = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(uri, mimeType.ifBlank { "application/octet-stream" })
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }

    fun systemFolderIntent(initialUri: Uri? = null): Intent? =
        (preferences.load().defaultSaveTreeUri?.let(Uri::parse) ?: initialUri)?.let { uri ->
            Intent(systemSaveLocationIntentSpec().action).apply {
                if (android.os.Build.VERSION.SDK_INT >= 26) putExtra(DocumentsContract.EXTRA_INITIAL_URI, uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
            }
        }

    fun cxFolderIntent(): Intent? {
        val tree = preferences.load().defaultSaveTreeUri?.let(Uri::parse) ?: return null
        val directory = runCatching {
            DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
        }.getOrNull() ?: return null
        val spec = cxSaveLocationIntentSpec()
        return Intent(spec.action).apply {
            setDataAndType(directory, spec.mimeType)
            setPackage(spec.packageName)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        }.takeIf { it.resolveActivity(packageManager) != null }
    }

}
