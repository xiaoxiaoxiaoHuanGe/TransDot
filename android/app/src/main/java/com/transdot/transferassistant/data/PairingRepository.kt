package com.transdot.transferassistant.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL

enum class PairingAuthorization(val wireValue: String?, val temporaryHours: Int? = null) {
    Temporary("temporary", 1),
    TwoHours("temporary", 2),
    ThreeHours("temporary", 3),
    Trusted("trusted"),
    Legacy(null),
}

enum class PairingSupport {
    Legacy, OneHour, SelectableHours;

    fun allows(mode: PairingAuthorization): Boolean = when (this) {
        Legacy -> mode == PairingAuthorization.Legacy
        OneHour -> mode == PairingAuthorization.Temporary || mode == PairingAuthorization.Trusted
        SelectableHours -> mode != PairingAuthorization.Legacy
    }
}

sealed interface PairingCredential {
    data class QR(
        val sessionId: String,
        val secret: String,
        val serverAddress: String = "",
        val instanceId: String = "",
        val deviceName: String = "浏览器设备",
    ) : PairingCredential
    data class Code(val value: String) : PairingCredential
}

sealed class PairingFailure(message: String, cause: Throwable? = null) : Exception(message, cause) {
    class ReplacementRequired : PairingFailure("当前已有一台 Windows，继续将使旧浏览器立即失效。")
    class BrowserLimitReached : PairingFailure("已达到浏览器上限，请先在设置的“已授权浏览器”中撤销一台设备。")
    class Invalid : PairingFailure("配对二维码或 6 位码无效。")
    class Expired : PairingFailure("配对会话已过期，请在电脑上生成新二维码。")
    class Unauthorized : PairingFailure("Android Master 凭据已失效。")
    class RateLimited : PairingFailure("尝试次数过多，请稍后再试。")
    class Network(cause: Throwable) : PairingFailure("无法连接服务器，请检查手机与服务器网络。", cause)
    class Server(message: String) : PairingFailure(message)
}

interface PairingRepository {
    suspend fun authorizationSupport(session: StoredSession): PairingSupport
    suspend fun approve(
        session: StoredSession,
        credential: PairingCredential,
        replaceExisting: Boolean,
        authorization: PairingAuthorization = PairingAuthorization.Temporary,
    )
    suspend fun reject(session: StoredSession, credential: PairingCredential)
}

class NetworkPairingRepository(
    private val allowCleartext: Boolean,
) : PairingRepository {
    override suspend fun authorizationSupport(session: StoredSession): PairingSupport = withContext(Dispatchers.IO) {
        val response = request(session, "/api/v1/instance/info")
        if (response.status == 404) return@withContext PairingSupport.Legacy
        if (response.status !in 200..299) throw mapFailure(response)
        // Older deployments serve the web client for unknown paths.
        if (response.body.trimStart().startsWith("<")) return@withContext PairingSupport.Legacy
        val info = runCatching { JSONObject(response.body) }.getOrNull()
            ?: throw PairingFailure.Server("无法确认服务器支持的授权方式。")
        val capabilities = info.optJSONArray("capabilities") ?: return@withContext PairingSupport.Legacy
        fun supports(name: String) = (0 until capabilities.length()).any { capabilities.optString(it) == name }
        when {
            !supports("pairing_authorization_v1") -> PairingSupport.Legacy
            supports("temporary_duration_v1") -> PairingSupport.SelectableHours
            else -> PairingSupport.OneHour
        }
    }

    override suspend fun approve(
        session: StoredSession,
        credential: PairingCredential,
        replaceExisting: Boolean,
        authorization: PairingAuthorization,
    ) = withContext(Dispatchers.IO) {
        if (credential is PairingCredential.QR && credential.serverAddress.isNotBlank()) {
            require(ServerAddress.normalize(credential.serverAddress, allowCleartext) == ServerAddress.normalize(session.serverAddress, allowCleartext)) {
                "该二维码属于另一台服务器。"
            }
            require(session.instanceId.isBlank() || credential.instanceId == session.instanceId) {
                "服务器已重置，请重新扫码连接服务器。"
            }
        }
        // Recheck at submission so a downgrade cannot change the selected duration.
        val support = authorizationSupport(session)
        if (!support.allows(authorization)) {
            throw PairingFailure.Server("服务器支持的授权方式已变化，请重新配对。")
        }
        val body = credentialBody(credential)
            .put("replace_existing", replaceExisting)
            .apply {
                authorization.wireValue?.let { put("authorization_mode", it) }
                if (support == PairingSupport.SelectableHours) {
                    authorization.temporaryHours?.let { put("temporary_hours", it) }
                }
            }
            .toString()
        val response = request(session, "/api/v1/pairing/approve", body)
        if (response.status !in 200..299) throw mapFailure(response)
        if (JSONObject(response.body).optString("status") != "approved") {
            throw PairingFailure.Server("服务器返回了无效的配对结果。")
        }
    }

    override suspend fun reject(session: StoredSession, credential: PairingCredential) = withContext(Dispatchers.IO) {
        val response = request(session, "/api/v1/pairing/reject", credentialBody(credential).toString())
        if (response.status !in 200..299) throw mapFailure(response)
    }

    private fun request(session: StoredSession, path: String, requestBody: String? = null): Response {
        val serverAddress = ServerAddress.normalize(session.serverAddress, allowCleartext)
        try {
            val connection = (URL("$serverAddress$path").openConnection() as HttpURLConnection).apply {
                requestMethod = if (requestBody == null) "GET" else "POST"
                connectTimeout = 10_000
                readTimeout = 15_000
                instanceFollowRedirects = false
                useCaches = false
                setRequestProperty("Accept", "application/json")
                if (requestBody != null) {
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json; charset=utf-8")
                    setRequestProperty("Authorization", "Bearer ${session.masterToken}")
                } else {
                    setRequestProperty("Cache-Control", "no-cache")
                }
            }
            return try {
                if (requestBody != null) connection.outputStream.use { it.write(requestBody.toByteArray(Charsets.UTF_8)) }
                val status = connection.responseCode
                val stream = if (status in 200..299) connection.inputStream else connection.errorStream
                Response(status, stream?.use(::readLimited).orEmpty())
            } finally {
                connection.disconnect()
            }
        } catch (failure: PairingFailure) {
            throw failure
        } catch (failure: IOException) {
            throw PairingFailure.Network(failure)
        } catch (failure: RuntimeException) {
            throw PairingFailure.Server("服务器响应无法解析。")
        }
    }

    private fun credentialBody(credential: PairingCredential): JSONObject = when (credential) {
        is PairingCredential.QR -> JSONObject()
            .put("session_id", credential.sessionId)
            .put("qr_secret", credential.secret)
        is PairingCredential.Code -> JSONObject()
            .put("pairing_code", credential.value.filter(Char::isDigit))
    }

    private fun mapFailure(response: Response): PairingFailure {
        val error = runCatching { JSONObject(response.body).optJSONObject("error") }.getOrNull()
        return pairingFailureForCode(error?.optString("code"), error?.optString("message").orEmpty().ifBlank {
            "服务器请求失败（HTTP ${response.status}）。"
        })
    }

    private fun readLimited(input: InputStream): String {
        val output = ByteArrayOutputStream()
        val buffer = ByteArray(4096)
        var total = 0
        while (true) {
            val read = input.read(buffer)
            if (read < 0) break
            total += read
            if (total > MAX_RESPONSE_BYTES) throw PairingFailure.Server("服务器响应过大。")
            output.write(buffer, 0, read)
        }
        return output.toString(Charsets.UTF_8.name())
    }

    private data class Response(val status: Int, val body: String)

    private companion object {
        const val MAX_RESPONSE_BYTES = 64 * 1024
    }
}

internal fun pairingFailureForCode(code: String?, fallbackMessage: String): PairingFailure = when (code) {
    "WINDOWS_REPLACEMENT_REQUIRED" -> PairingFailure.ReplacementRequired()
    "BROWSER_LIMIT_REACHED" -> PairingFailure.BrowserLimitReached()
    "PAIRING_INVALID" -> PairingFailure.Invalid()
    "PAIRING_EXPIRED" -> PairingFailure.Expired()
    "UNAUTHORIZED", "DEVICE_REVOKED" -> PairingFailure.Unauthorized()
    "RATE_LIMITED" -> PairingFailure.RateLimited()
    else -> PairingFailure.Server(fallbackMessage)
}
