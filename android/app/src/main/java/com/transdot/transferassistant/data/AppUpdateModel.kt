package com.transdot.transferassistant.data

import android.app.Application
import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.transdot.transferassistant.BuildConfig
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

data class AppUpdateState(val badge: Boolean = false, val update: AppUpdate? = null, val checking: Boolean = false, val downloading: Boolean = false, val progress: Float = 0f, val ready: Boolean = false, val visible: Boolean = false, val error: String? = null, val notice: String? = null)

class AppUpdateModel(application: Application) : AndroidViewModel(application) {
    var timelineBusy = false
    var lanBusy = false
    val transferBusy get() = timelineBusy || lanBusy
    private val app = application
    private val prefs = app.getSharedPreferences("online_update", Context.MODE_PRIVATE)
    private val downloads by lazy { app.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager }
    private val http by lazy {
        OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS)
            .followSslRedirects(false).readTimeout(30, TimeUnit.SECONDS).callTimeout(10, TimeUnit.SECONDS).build()
    }
    private val state = MutableStateFlow(AppUpdateState())
    val uiState = state.asStateFlow()
    private val enqueueLock = Any()
    private var monitor: Job? = null
    private val apk get() = File(app.getExternalFilesDir(null), "updates/update.apk")

    private val key by lazy {
        app.resources.openRawResource(com.transdot.transferassistant.R.raw.update_public).bufferedReader().use { it.readText() }
    }
    private fun parse(raw: String): AppUpdate? {
        val payload = signedPayload(raw, key)
        val candidate = parseUpdateManifest(payload, Build.SUPPORTED_ABIS.toList(), Build.VERSION.SDK_INT, BuildConfig.VERSION_CODE.toLong())
        if (candidate == null && JSONObject(payload).getLong("versionCode") > BuildConfig.VERSION_CODE)
            error("新版本暂不支持此设备。")
        return candidate?.copy(manifest = raw, signed = true)
    }
    private fun notifyFor(update: AppUpdate) = shouldNotify(update.versionCode,
        prefs.getLong("skip", -1), prefs.getLong("later-${update.versionCode}", 0), System.currentTimeMillis())

    private val restore = viewModelScope.launch {
        val raw = withContext(Dispatchers.IO) { prefs.getString("manifest", null) }
        val update = withContext(Dispatchers.IO) { raw?.let { runCatching { parse(it) }.getOrNull() } }
        if (update != null) {
            state.value = state.value.copy(update = update, badge = notifyFor(update))
            if (prefs.getLong("download_id", -1) != -1L) observeDownload()
        } else if (raw != null || prefs.contains("download_id")) {
            cancelDownload()
            prefs.edit().remove("manifest").apply()
        }
    }

    fun defer(skip: Boolean) {
        val version = state.value.update?.versionCode ?: return
        if (skip) prefs.edit().putLong("skip", version).apply()
        else prefs.edit().putLong("later-$version", System.currentTimeMillis() + 72 * 3600_000L).apply()
        state.value = state.value.copy(visible = false, badge = false)
    }

    fun check(manual: Boolean = false) {
        if (!restore.isCompleted) {
            viewModelScope.launch { restore.join(); check(manual) }
            return
        }
        if (state.value.checking || state.value.downloading || state.value.ready) { if (manual) show(); return }
        val now = System.currentTimeMillis()
        val cached = state.value.update
        if (cached != null) state.value = state.value.copy(badge = notifyFor(cached))
        if (!manual && prefs.getLong("next", 0) - now in 1L..86_400_000L) return
        state.value = state.value.copy(checking = true, error = null, notice = null, visible = manual || state.value.visible)
        viewModelScope.launch {
            try {
                val update = withContext(Dispatchers.IO) {
                    val sources = listOf("$UPDATE_BASE/stable.json",
                        "https://raw.githubusercontent.com/$UPDATE_REPOSITORY/update-feed/android/stable.json")
                    var last: Exception? = null
                    for (source in sources) {
                        try {
                            val update = parse(getJson(source))
                            check(cached == null || (update != null && update.versionCode >= cached.versionCode))
                            return@withContext update
                        } catch (e: Exception) { last = e }
                    }
                    throw requireNotNull(last)
                }
                prefs.edit().putLong("next", System.currentTimeMillis() + nextCheckDelay(0))
                    .putInt("failures", 0).putString("manifest", update?.manifest).apply()
                state.value = state.value.copy(checking = false, update = update, badge = update?.let(::notifyFor) ?: false,
                    notice = if (update == null) "已是最新版本" else null)
            } catch (cancelled: kotlinx.coroutines.CancellationException) { throw cancelled }
            catch (e: Exception) {
                val failures = (prefs.getInt("failures", 0) + 1).coerceAtMost(5)
                prefs.edit().putLong("next", System.currentTimeMillis() + nextCheckDelay(failures)).putInt("failures", failures).apply()
                state.value = state.value.copy(checking = false, error = when (e.message) {
                    "新版本暂不支持此设备。", "更新清单签名不匹配。" -> e.message
                    else -> "暂时无法确认最新版本，请稍后重试。"
                })
            }
        }
    }

    private fun getJson(url: String): String {
        val request = Request.Builder().url(url).header("Accept", "application/json").header("User-Agent", "TransDot/${BuildConfig.VERSION_NAME}").build()
        return http.newCall(request).execute().use { response ->
            check(response.isSuccessful) { "GitHub 返回 HTTP ${response.code}，请稍后重试。" }
            val bytes = response.body.byteStream().use { input ->
                val output = java.io.ByteArrayOutputStream()
                val buffer = ByteArray(8192)
                while (true) { val n = input.read(buffer); if (n < 0) break; output.write(buffer, 0, n); require(output.size() <= 512 * 1024) { "更新信息过大。" } }
                output.toByteArray()
            }
            require(bytes.size <= 512 * 1024) { "更新信息过大。" }
            bytes.toString(Charsets.UTF_8)
        }
    }

    fun download(fallback: Boolean = false) {
        val update = state.value.update ?: return
        if (state.value.downloading || state.value.checking || state.value.ready || !update.signed) return
        state.value = state.value.copy(downloading = true, error = null, progress = 0f)
        monitor = viewModelScope.launch {
            runCatching {
                withContext(Dispatchers.IO) {
                    prefs.getLong("download_id", -1).takeIf { it != -1L }?.let { downloads.remove(it) }
                    apk.parentFile?.mkdirs(); apk.delete()
                    check(apk.parentFile!!.usableSpace > update.asset.size + 4 * 1024 * 1024) { "可用空间不足。" }
                    val url = if (fallback) update.asset.url else "$UPDATE_BASE/${update.versionName}/${update.asset.url.substringAfterLast('/')}"
                    val request = DownloadManager.Request(Uri.parse(url)).setTitle("TransDot ${update.versionName}")
                        .setDescription("下载应用更新").setMimeType("application/vnd.android.package-archive")
                        .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE)
                        .setDestinationUri(Uri.fromFile(apk))
                    synchronized(enqueueLock) {
                        coroutineContext.ensureActive()
                        val id = downloads.enqueue(request)
                        prefs.edit().putBoolean("fallback", fallback).putString("manifest", update.manifest).putLong("download_id", id).apply()
                    }
                }
            }.onSuccess { observeDownload() }.onFailure { if (it !is kotlinx.coroutines.CancellationException) state.value = state.value.copy(downloading = false, error = "无法开始下载：${it.message}") }
        }
    }

    private fun observeDownload() {
        monitor?.cancel()
        state.value = state.value.copy(downloading = true, ready = false, error = null)
        monitor = viewModelScope.launch {
            try {
                val id = prefs.getLong("download_id", -1)
                while (true) {
                    val complete = withContext(Dispatchers.IO) {
                        downloads.query(DownloadManager.Query().setFilterById(id)).use { cursor ->
                            check(cursor.moveToFirst()) { "下载记录已失效，请重新下载。" }
                            val status = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS))
                            check(status != DownloadManager.STATUS_FAILED) { "下载失败，请检查网络后重试。" }
                            val total = cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_TOTAL_SIZE_BYTES))
                            val bytes = cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR))
                            (status == DownloadManager.STATUS_SUCCESSFUL) to (if (total > 0) (bytes.toFloat() / total).coerceIn(0f,1f) else 0f)
                        }
                    }
                    state.value = state.value.copy(progress = complete.second)
                    if (complete.first) {
                        withContext(Dispatchers.IO) { verifyApk(requireNotNull(state.value.update)) }
                        state.value = state.value.copy(downloading = false, ready = true, progress = 1f)
                        break
                    }
                    delay(700)
                }
            } catch (cancelled: kotlinx.coroutines.CancellationException) { throw cancelled }
            catch (error: Exception) {
                val retry = !prefs.getBoolean("fallback", false)
                cancelDownload()
                if (retry) download(fallback = true)
                else state.value = state.value.copy(error = error.message ?: "更新包校验失败。")
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun verifyApk(update: AppUpdate) {
        require(apk.isFile && apk.length() == update.asset.size) { "更新包大小不符，请重新下载。" }
        val digest = MessageDigest.getInstance("SHA-256")
        apk.inputStream().use { input -> val buffer = ByteArray(65536); while (true) { val n = input.read(buffer); if (n < 0) break; digest.update(buffer, 0, n) } }
        require(digest.digest().joinToString("") { "%02x".format(it) } == update.asset.sha256) { "更新包校验失败，请重新下载。" }
        val archive = requireNotNull(app.packageManager.getPackageArchiveInfo(apk.path, PackageManager.GET_SIGNATURES)) { "更新包无法解析。" }
        val installed = app.packageManager.getPackageInfo(app.packageName, PackageManager.GET_SIGNATURES)
        require(archive.packageName == app.packageName) { "更新包应用标识不匹配。" }
        val version = if (Build.VERSION.SDK_INT >= 28) archive.longVersionCode else archive.versionCode.toLong()
        require(version == update.versionCode && version > BuildConfig.VERSION_CODE) { "更新包版本无效。" }
        val oldSignatures = installed.signatures?.map { it.toCharsString() }?.toSet().orEmpty()
        val newSignatures = archive.signatures?.map { it.toCharsString() }?.toSet().orEmpty()
        require(oldSignatures.isNotEmpty() && oldSignatures == newSignatures) { "更新包签名与当前安装版本不一致，无法覆盖升级。" }
    }

    fun install(context: Context) {
        if (!state.value.ready || state.value.checking) return
        val update = state.value.update ?: return
        state.value = state.value.copy(checking = true, error = null, notice = null)
        viewModelScope.launch {
            try {
                withContext(Dispatchers.IO) { verifyApk(update) }
            } catch (e: kotlinx.coroutines.CancellationException) { throw e }
            catch (e: Exception) {
                cancelDownload()
                state.value = state.value.copy(error = "安装包已失效，请重新下载。")
                return@launch
            } finally { state.value = state.value.copy(checking = false) }
            if (state.value.visible && context is android.app.Activity && !context.isFinishing && !context.isDestroyed)
                openInstaller(context)
        }
    }

    private fun openInstaller(context: Context) {
        if (transferBusy) { state.value = state.value.copy(error = "请先完成传输并处理草稿。"); return }
        runCatching {
            if (Build.VERSION.SDK_INT >= 26 && !context.packageManager.canRequestPackageInstalls()) {
                state.value = state.value.copy(notice = "请允许安装此来源的应用，返回后点击继续安装。")
                context.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}")))
            } else {
                val uri = FileProvider.getUriForFile(context, "${context.packageName}.updates", apk)
                context.startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
            }
        }.onFailure { state.value = state.value.copy(error = "无法打开安装界面：${it.message}") }
    }
    fun cancelDownload() {
        monitor?.cancel()
        val id = synchronized(enqueueLock) {
            prefs.getLong("download_id", -1).also { prefs.edit().remove("download_id").apply() }
        }
        if (id != -1L) runCatching { downloads.remove(id) }
        apk.delete()
        state.value = state.value.copy(downloading = false, ready = false, progress = 0f)
    }
    fun show() { state.value = state.value.copy(visible = true) }
    fun dismiss() { state.value = state.value.copy(visible = false) }
}
