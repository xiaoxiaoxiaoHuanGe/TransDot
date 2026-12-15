package com.transdot.transferassistant.data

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
