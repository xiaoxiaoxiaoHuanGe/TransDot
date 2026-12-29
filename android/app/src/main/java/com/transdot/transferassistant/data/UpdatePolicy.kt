package com.transdot.transferassistant.data

import org.json.JSONObject
import java.net.URI
import okio.ByteString.Companion.decodeBase64

const val UPDATE_REPOSITORY = "xiaoxiaoxiaoHuanGe/TransDot"
data class UpdateAsset(val abi: String, val url: String, val size: Long, val sha256: String, val minSdk: Int)
data class AppUpdate(val versionCode: Long, val versionName: String, val notes: String, val asset: UpdateAsset, val manifest: String, val signed: Boolean = false)

fun trustedUpdateUrl(value: String): Boolean = runCatching {
    val uri = URI(value)
    uri.scheme == "https" && uri.host == "github.com" && (uri.port == -1 || uri.port == 443) && uri.userInfo == null &&
        uri.path.startsWith("/$UPDATE_REPOSITORY/releases/download/") && !uri.path.contains("/../")
}.getOrDefault(false)

fun parseUpdateManifest(raw: String, abis: List<String>, sdk: Int, installed: Long): AppUpdate? {
    val json = JSONObject(raw)
    val version = json.getLong("versionCode")
    if (version <= installed) return null
    val array = json.getJSONArray("assets")
    val assets = (0 until array.length()).map { index ->
        val item = array.getJSONObject(index)
        UpdateAsset(item.getString("abi"), item.getString("url"), item.getLong("size"), item.getString("sha256").lowercase(), item.getInt("minSdk"))
    }
    val asset = (abis + "universal").firstNotNullOfOrNull { abi -> assets.firstOrNull { it.abi == abi && it.minSdk <= sdk } } ?: return null
    require(trustedUpdateUrl(asset.url)) { "更新地址不属于项目正式发布源。" }
    require(asset.size in 1..(500L * 1024 * 1024)) { "更新包大小无效。" }
    require(asset.sha256.matches(Regex("[a-f0-9]{64}"))) { "更新包缺少有效校验值。" }
    return AppUpdate(version, json.getString("versionName"), json.optString("notes"), asset, raw)
}

internal const val UPDATE_BASE = "https://tdot.eyyy.top/updates/android"
internal fun nextCheckDelay(failures: Int): Long =
    if (failures == 0) 86_400_000L else (900_000L shl (failures - 1).coerceIn(0, 4))

internal fun shouldNotify(version: Long, skipped: Long, later: Long, now: Long) =
    version != skipped && now >= later

internal fun signedPayload(envelope: String, publicKey: String): String {
    require(envelope.length <= 10240)
    val json = JSONObject(envelope)
    val body = requireNotNull(json.getString("payload").decodeBase64()).toByteArray()
    val signature = requireNotNull(json.getString("signature").decodeBase64()).toByteArray()
    val key = java.security.KeyFactory.getInstance("RSA").generatePublic(
        java.security.spec.X509EncodedKeySpec(requireNotNull(publicKey.trim().decodeBase64()).toByteArray())
    )
    val verifier = java.security.Signature.getInstance("SHA256withRSA")
    verifier.initVerify(key)
    verifier.update(body)
    require(verifier.verify(signature)) { "更新清单签名不匹配。" }
    val raw = body.toString(Charsets.UTF_8)
    val data = JSONObject(raw)
    require(data.getInt("schema") == 1 && data.getString("platform") == "android")
    val version = data.getString("versionName")
    require(Regex("""\d+\.\d+\.\d+""").matches(version))
    val assets = data.getJSONArray("assets")
    for (i in 0 until assets.length()) {
        val item = assets.getJSONObject(i)
        val abi = item.getString("abi")
        require(abi in setOf("universal", "arm64-v8a"))
        require(item.getString("url") == "https://github.com/$UPDATE_REPOSITORY/releases/download/v$version/TransDot-v$version-$abi.apk")
    }
    return raw
}
