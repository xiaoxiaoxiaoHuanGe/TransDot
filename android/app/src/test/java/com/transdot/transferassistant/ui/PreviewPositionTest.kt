package com.transdot.transferassistant.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class PreviewPositionTest {
    @Test fun preservesContentInAndOutsideTheCenter() {
        fun sample(vararg rows: Int) = IntArray(48 * 48) { if (it / 48 in rows && it % 48 < 25) 0 else -1 }
        assertEquals(0f, previewPosition(sample(1, 3), true, .25f))
        assertEquals(1f, previewPosition(sample(45), true, .25f))
        assertEquals(null, previewPosition(sample(1, 45), true, .25f))
        assertEquals(.5f, previewPosition(sample(1, 22), true, .25f))
        assertEquals(0f, previewPosition(sample(0, 1, 2, 3, 4, 5, 12, 13), true, .05f))
        assertEquals(null, previewPosition(sample(), true, .25f))
        assertEquals(.5f, previewPosition(sample(0), false, .25f))
    }
}
