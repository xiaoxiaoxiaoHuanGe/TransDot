package com.transdot.transferassistant

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStoreOwner
import org.junit.Assert.*
import org.junit.Test

class SessionModelsTest {
    private class Marker : ViewModel() {
        var cleared = false
        override fun onCleared() { cleared = true }
    }

    private fun marker(owner: ViewModelStoreOwner): Marker =
        ViewModelProvider(owner, object : ViewModelProvider.Factory {
            @Suppress("UNCHECKED_CAST")
            override fun <T : ViewModel> create(modelClass: Class<T>): T = Marker() as T
        })[Marker::class.java]

    @Test fun closingTransferFreesItAndPreservesTheTimelineAcrossReopenAndRotation() {
        val models = SessionModels()
        val profile = models.profile("a")
        val timeline = marker(profile)
        repeat(100) {
            val lan = marker(profile.transfer)
            assertSame(lan, marker(models.profile("a").transfer))
            profile.endTransfer()
            assertTrue(lan.cleared)
        }
        assertSame(timeline, marker(profile))
        assertFalse(timeline.cleared)
    }

    @Test fun switchingRetainsDraftModelsButRebindingAndDeletionInvalidateOnlyTheirOwnProfile() {
        val models = SessionModels()
        val first = marker(models.profile("a"))
        val second = marker(models.profile("b"))
        val setup = marker(models.setup)
        models.refresh()
        assertTrue(setup.cleared)
        assertSame(first, marker(models.profile("a")))
        val transfer = marker(models.profile("a").transfer)
        models.refresh("a")
        assertTrue(first.cleared)
        assertTrue(transfer.cleared)
        assertFalse(second.cleared)
        assertNotSame(first, marker(models.profile("a")))
        assertSame(second, marker(models.profile("b")))
    }
}
