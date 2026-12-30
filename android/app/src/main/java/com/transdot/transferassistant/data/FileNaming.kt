package com.transdot.transferassistant.data

import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeParseException
import java.util.Locale

private val genericImage = Regex("""image(?: *\([0-9]+\))?(?:\.(jpe?g|png|webp|gif|bmp|heic|heif|avif))?""", RegexOption.IGNORE_CASE)
private val imageTime = DateTimeFormatter.ofPattern("yyyyMMdd_HHmmss", Locale.ROOT).withZone(ZoneOffset.UTC)
private val shortId = Regex("[0-9a-fA-F]{8}")

// Only the local destination changes. Keep the wire name for history, search and downloads.
internal val TimelineMessage.fileForDownload: FileAttachment?
    get() {
        val source = file ?: return null
        val name = imageSaveName(source.originalFilename, source.mimeType, source.id) {
            try {
                Instant.parse(createdAt)
            } catch (_: DateTimeParseException) {
                null
            }
        }
        return if (name == source.originalFilename) source else source.copy(originalFilename = name)
    }

internal fun imageSaveName(name: String, mime: String, id: String, timestamp: () -> Instant?): String {
    val match = genericImage.matchEntire(name.trim()) ?: return name
    val extension = match.groups[1]?.value ?: when (val type = mime.substringBefore(';').trim().lowercase()) {
        "image/jpeg" -> "jpg"
        "image/png", "image/webp", "image/gif", "image/bmp", "image/heic", "image/heif", "image/avif" ->
            type.substringAfter('/')
        else -> return name
    }
    // Use the same UTC name after a retry or time zone change. Never insert a raw peer ID.
    val tag = id.take(8).takeIf(shortId::matches) ?: id.hashCode().toUInt().toString(16)
    val time = timestamp()?.let { imageTime.format(it) + "_" }.orEmpty()
    return "TransDot_$time$tag.$extension"
}

fun allocateDocumentName(requestedName: String, existingNames: Set<String>): String {
    val safeName = requestedName.replace(Regex("[\\\\/:*?\"<>|]"), "_").trim().ifBlank { "download" }
    val names = existingNames.mapTo(hashSetOf()) { it.lowercase() }
    if (safeName.lowercase() !in names) return safeName
    val lastDot = safeName.lastIndexOf('.')
    val hasExtension = lastDot > 0
    val stem = if (hasExtension) safeName.substring(0, lastDot) else safeName
    val extension = if (hasExtension) safeName.substring(lastDot) else ""
    var suffix = 1
    while ("$stem ($suffix)$extension".lowercase() in names) suffix += 1
    return "$stem ($suffix)$extension"
}
