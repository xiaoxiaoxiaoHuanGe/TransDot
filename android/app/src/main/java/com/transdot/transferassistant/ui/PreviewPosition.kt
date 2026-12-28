package com.transdot.transferassistant.ui

import android.graphics.Bitmap
import android.util.LruCache
import kotlin.math.abs
import kotlin.math.roundToInt

private const val SIDE = 48
private data class Key(val id: String, val aspect: Float)
internal data class PreviewCrop(val vertical: Boolean, val position: Float?)
private val positions = LruCache<Key, PreviewCrop>(256)

// Called on Dispatchers.Default. Retain coordinates only, never the bitmap.
internal fun previewCrop(bitmap: Bitmap, id: String, aspect: Float): PreviewCrop {
    val ratio = bitmap.width.toFloat() / bitmap.height / aspect
    val vertical = ratio < 1f
    val visible = minOf(ratio, 1f / ratio)
    if (visible >= .99f) return PreviewCrop(vertical, null)
    val key = Key(id, aspect)
    positions.get(key)?.let { return it }
    val pixels = IntArray(SIDE * SIDE)
    val sample = Bitmap.createScaledBitmap(bitmap, SIDE, SIDE, true)
    try {
        sample.getPixels(pixels, 0, SIDE, 0, 0, SIDE, SIDE)
    } finally {
        if (sample !== bitmap) sample.recycle()
    }
    return PreviewCrop(vertical, previewPosition(pixels, vertical, visible)).also { positions.put(key, it) }
}

// Return a fraction of the overflow, or null to show the entire thumbnail.
// Match web/src/preview.ts. Ignore JPEG noise and keep informative centers unchanged.
internal fun previewPosition(pixels: IntArray, vertical: Boolean, visible: Float): Float? {
    val center = pixels[SIDE * SIDE / 2 + SIDE / 2]
    val window = visible * SIDE
    val density = IntArray(SIDE)
    var first = SIDE
    var last = -1
    for (i in pixels.indices) {
        val color = pixels[i]
        if (abs((color and 255) - (center and 255)) < 24 &&
            abs((color shr 8 and 255) - (center shr 8 and 255)) < 24 &&
            abs((color shr 16 and 255) - (center shr 16 and 255)) < 24
        ) continue
        val axis = if (vertical) i / SIDE else i % SIDE
        if (abs(axis + .5f - SIDE / 2) < window * .45f) return .5f
        density[axis]++
        first = minOf(first, axis)
        last = maxOf(last, axis)
    }
    if (last < first) return null
    if (last - first + 1 > window * 1.25f) {
        // Fit both ends together. On one-sided long documents, show the densest strip.
        if (first < SIDE / 2 && last >= SIDE / 2) return null
        val span = maxOf(1, window.roundToInt())
        var total = 0
        var best = 0
        var start = 0
        for (i in density.indices) {
            total += density[i]
            if (i >= span) total -= density[i - span]
            if (total > best) {
                best = total
                start = maxOf(0, i + 1 - span)
            }
        }
        return start.toFloat() / (SIDE - span)
    }
    return ((first + last + 1 - window) / (2 * (SIDE - window))).coerceIn(0f, 1f)
}
