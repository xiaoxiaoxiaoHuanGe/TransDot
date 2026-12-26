package com.transdot.transferassistant

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.ViewModelStoreOwner

/**
 * Retain drafts for profiles that can be switched back to. A transfer lives
 * across rotation, but its models must be released as soon as the user leaves.
 */
internal class SessionModels : ViewModel() {
    open class Store : ViewModelStoreOwner {
        override val viewModelStore = ViewModelStore()
    }

    class Profile : Store() {
        val transfer = Store()
        fun endTransfer() = transfer.viewModelStore.clear()
        fun clear() {
            endTransfer()
            viewModelStore.clear()
        }
    }

    val setup = Store()
    var generation by mutableIntStateOf(0)
        private set
    private val profiles = mutableMapOf<String, Profile>()

    fun profile(id: String): Profile = profiles.getOrPut(id) { Profile() }

    fun refresh(invalidated: String? = null) {
        invalidated?.let { profiles.remove(it)?.clear() }
        setup.viewModelStore.clear()
        generation++
    }

    override fun onCleared() {
        setup.viewModelStore.clear()
        profiles.values.forEach { it.clear() }
        profiles.clear()
    }
}
