package com.transdot.transferassistant.data

import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.Response

// The cancellation hook stays registered throughout the body read, even if the
// network is stalled. The IO worker closes both streams before returning.
internal suspend fun Call.consumeDownload(consume: (Response, () -> Unit) -> Unit) =
    withContext(Dispatchers.IO) {
        suspendCancellableCoroutine<Unit> { continuation ->
            continuation.invokeOnCancellation { cancel() }
            try {
                execute().use { response ->
                    consume(response) {
                        if (!continuation.isActive) throw CancellationException("已取消下载")
                    }
                }
                continuation.resume(Unit)
            } catch (failure: Exception) {
                continuation.resumeWithException(failure)
            }
        }
    }

internal fun copyDownload(
    input: InputStream,
    output: OutputStream,
    expected: Long,
    ensureActive: () -> Unit,
    progress: (Long, Long) -> Unit,
) {
    val buffer = ByteArray(64 * 1024)
    val reporter = TransferProgress(expected) { progress(it, expected) }
    var copied = 0L
    while (true) {
        ensureActive()
        val count = input.read(buffer)
        if (count < 0) break
        ensureActive()
        if (expected >= 0 && count > expected - copied) throw IOException("下载文件大小不符")
        output.write(buffer, 0, count)
        copied += count
        reporter.report(copied)
    }
    ensureActive()
    if (expected >= 0 && copied != expected) throw IOException("下载内容不完整")
    output.flush()
    reporter.report(copied, finished = true)
}

/** Coalesce UI work only. Reads, cancellation and integrity checks still run for every buffer. */
internal class TransferProgress(private val total: Long, private val notify: (Long) -> Unit) {
    private var lastBytes = -1L
    private var lastTick = 0L
    private var lastPercent = -1

    fun report(bytes: Long, finished: Boolean = false) {
        if (bytes == lastBytes) return
        val now = System.nanoTime()
        val percent = if (total > 0) (bytes.toDouble() / total * 100).toInt() else -1
        if (!finished && lastBytes >= 0L) {
            if (now - lastTick < 80_000_000L || (percent >= 0 && percent == lastPercent)) return
        }
        lastBytes = bytes
        lastTick = now
        lastPercent = percent
        notify(bytes)
    }
}
