package com.transdot.transferassistant.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.TimeUnit

data class HistoryAccess(val deviceId: String, val displayName: String, val createdAt: String, val allowed: Boolean, val status: String, val requestedAt: String?)

class HistoryRepository {
    private val client = OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS).callTimeout(30, TimeUnit.SECONDS).build()
    suspend fun list(session: StoredSession): List<HistoryAccess> = withContext(Dispatchers.IO) {
        val json = request(session, "/api/v1/history/browsers")
        val items = json.getJSONArray("devices")
        (0 until items.length()).map { index -> items.getJSONObject(index).let { value ->
            HistoryAccess(value.getString("device_id"), value.getString("display_name"), value.getString("created_at"), value.getBoolean("allowed"), value.getString("status"), value.optString("requested_at").takeUnless { it.isBlank() || it == "null" })
        } }
    }
    suspend fun decide(session: StoredSession, id: String, decision: String): Unit = withContext(Dispatchers.IO) {
        val body = JSONObject().put("decision", decision).toString().toRequestBody("application/json".toMediaType())
        request(session, "/api/v1/history/browsers/${java.net.URLEncoder.encode(id,"UTF-8")}", body)
        Unit
    }
    suspend fun share(session: StoredSession, deviceId: String, ids: List<String>): Int = withContext(Dispatchers.IO) {
        val body = JSONObject().put("device_id", deviceId).put("message_ids", org.json.JSONArray(ids.distinct()))
            .toString().toRequestBody("application/json".toMediaType())
        request(session, "/api/v1/history/share", body, post = true).getInt("added")
    }

    private fun request(session: StoredSession, path: String, body: okhttp3.RequestBody? = null, post: Boolean = false): JSONObject {
        val builder = Request.Builder().url(session.serverAddress.trimEnd('/') + path).header("Authorization", "Bearer ${session.masterToken}")
        if (body != null) { if (post) builder.post(body) else builder.patch(body) }
        return client.newCall(builder.build()).execute().use { response ->
            if (post && !response.isSuccessful) error(when (response.code) {
                404 -> "请更新服务器后再共享。"
                409 -> "设备已失效或消息已删除，请重新选择。"
                400 -> "一次最多共享 500 条，请重新选择。"
                else -> "共享失败，请确认网络和授权后重试。"
            })
            check(response.isSuccessful) { if (response.code == 404) "当前服务器不支持历史权限，请更新服务器。" else "历史权限操作失败（HTTP ${response.code}）。" }
            JSONObject(response.body.string())
        }
    }
}
