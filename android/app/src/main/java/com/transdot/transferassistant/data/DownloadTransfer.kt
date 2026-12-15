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
    var copied = 0L
    while (true) {
        ensureActive()
        val count = input.read(buffer)
        if (count < 0) break
        ensureActive()
        if (expected >= 0 && count > expected - copied) throw IOException("下载文件大小不符")
        output.write(buffer, 0, count)
        copied += count
        progress(copied, expected)
    }
    ensureActive()
    if (expected >= 0 && copied != expected) throw IOException("下载内容不完整")
    output.flush()
}
