package com.transdot.transferassistant.ui

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import com.transdot.transferassistant.data.PairingCredential
import com.transdot.transferassistant.data.PairingAuthorization
import com.transdot.transferassistant.data.BootstrapPayload
import com.transdot.transferassistant.data.BootstrapRepository
import com.transdot.transferassistant.data.ClaimedSession
import com.transdot.transferassistant.data.PairingFailure
import com.transdot.transferassistant.data.PairingPayload
import com.transdot.transferassistant.data.PairingRepository
import com.transdot.transferassistant.data.PairingSupport
import com.transdot.transferassistant.data.SessionStore
import com.transdot.transferassistant.data.StoredSession
import com.transdot.transferassistant.data.RebindPayload
import com.transdot.transferassistant.data.RebindRepository
import com.transdot.transferassistant.data.ServerAddress
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

enum class PairingScreen {
    Home,
    Scanner,
    Manual,
    Success,
}

data class PairingUiState(
    val screen: PairingScreen = PairingScreen.Home,
    val serverAddress: String = "",
    val deviceId: String = "",
    val manualCode: String = "",
    val isSubmitting: Boolean = false,
    val replacementRequired: Boolean = false,
    val errorMessage: String? = null,
    val bootstrapPayload: BootstrapPayload? = null,
    val rebindPayload: RebindPayload? = null,
    val pairingDeviceName: String? = null,
    val authorization: PairingAuthorization? = null,
    val support: PairingSupport? = null,
)

class PairingViewModel(
    private val repository: PairingRepository,
    private val sessionStore: SessionStore,
    private val bootstrapRepository: BootstrapRepository? = null,
    private val rebindRepository: RebindRepository? = null,
    private val allowCleartext: Boolean = false,
    private val onBootstrapSaved: () -> Unit = {},
) : ViewModel() {
    private val storedSession: StoredSession? = sessionStore.load()
    private var pendingCredential: PairingCredential? = null
    private var pendingBootstrapSession: ClaimedSession? = null
    private var pendingRebindSession: ClaimedSession? = null
    private val mutableUiState = MutableStateFlow(
        PairingUiState(
            serverAddress = storedSession?.serverAddress.orEmpty(),
            deviceId = storedSession?.deviceId.orEmpty(),
            errorMessage = if (storedSession == null) "Android Master 凭据不可用。" else null,
        ),
    )
    val uiState: StateFlow<PairingUiState> = mutableUiState.asStateFlow()

    fun openScanner() {
        mutableUiState.update {
            it.copy(screen = PairingScreen.Scanner, manualCode = "", errorMessage = null)
        }
    }

    fun openManual() {
        mutableUiState.update {
            it.copy(screen = PairingScreen.Manual, manualCode = "", errorMessage = null)
        }
    }

    fun returnHome() {
        if (mutableUiState.value.isSubmitting) return
        pendingCredential = null
        mutableUiState.update {
            it.copy(
                screen = PairingScreen.Home,
                manualCode = "",
                replacementRequired = false,
                errorMessage = null,
                pairingDeviceName = null,
                authorization = null,
                support = null,
            )
        }
    }

    fun updateManualCode(value: String) {
        val digits = value.filter(Char::isDigit).take(PAIRING_CODE_LENGTH)
        mutableUiState.update { it.copy(manualCode = digits, errorMessage = null) }
    }

    fun submitManualCode() {
        val code = mutableUiState.value.manualCode
        if (code.length != PAIRING_CODE_LENGTH) {
            mutableUiState.update { it.copy(errorMessage = "请输入电脑上显示的 6 位配对码。") }
            return
        }
        requestConfirmation(PairingCredential.Code(code), "配对码 $code")
    }

    fun onQRCodeScanned(rawValue: String) {
        if (mutableUiState.value.isSubmitting || pendingCredential != null) return
        if (bootstrapRepository != null) {
            runCatching { BootstrapPayload.parse(rawValue, allowCleartext) }.getOrNull()?.let { payload ->
                mutableUiState.update { it.copy(bootstrapPayload = payload, errorMessage = null) }
                return
            }
        }
        if (rebindRepository != null) {
            runCatching { RebindPayload.parse(rawValue, allowCleartext) }.getOrNull()?.let { payload ->
                val current = storedSession
                val sameOrigin = current != null && runCatching {
                    ServerAddress.normalize(current.serverAddress, allowCleartext) == payload.serverAddress
                }.getOrDefault(false)
                if (current == null || !sameOrigin || (current.instanceId.isNotBlank() && current.instanceId != payload.instanceId)) {
                    mutableUiState.update { it.copy(errorMessage = "二维码属于另一台服务器实例，不能覆盖当前档案。") }
                } else {
                    mutableUiState.update { it.copy(rebindPayload = payload, errorMessage = null) }
                }
                return
            }
        }
        val credential = runCatching { PairingPayload.parse(rawValue) }.getOrElse { error ->
            mutableUiState.update {
                it.copy(errorMessage = error.message ?: "这不是有效的传输助手二维码。")
            }
            return
        }
        requestConfirmation(credential, credential.deviceName)
    }

    private fun requestConfirmation(credential: PairingCredential, name: String) {
        val session = storedSession ?: return
        pendingCredential = credential
        mutableUiState.update { it.copy(pairingDeviceName = name, authorization = null, support = null, errorMessage = null) }
        viewModelScope.launch {
            val result = runCatching { repository.authorizationSupport(session) }
            if (pendingCredential !== credential) return@launch
            result.onSuccess { support ->
                val mode = if (support == PairingSupport.Legacy) PairingAuthorization.Legacy else PairingAuthorization.Temporary
                mutableUiState.update { it.copy(authorization = mode, support = support) }
            }.onFailure {
                mutableUiState.update { it.copy(errorMessage = "无法确认授权方式，请检查网络后重试。") }
            }
        }
    }

    fun selectAuthorization(mode: PairingAuthorization) {
        val state = mutableUiState.value
        if (state.pairingDeviceName == null || state.authorization == null || state.isSubmitting) return
        if (state.support?.allows(mode) != true) return
        mutableUiState.update { it.copy(authorization = mode) }
    }

    fun confirmBrowserPairing() {
        val credential = pendingCredential ?: return
        val state = mutableUiState.value
        val name = state.pairingDeviceName ?: return
        if (state.authorization == null) {
            if (state.errorMessage != null) requestConfirmation(credential, name)
            return
        }
        mutableUiState.update { it.copy(pairingDeviceName = null) }
        submit(credential, replaceExisting = false)
    }

    fun cancelBrowserPairing() {
        pendingCredential = null
        mutableUiState.update { it.copy(pairingDeviceName = null, authorization = null, support = null, errorMessage = null) }
    }

    fun cancelBootstrap() { pendingBootstrapSession = null; mutableUiState.update { it.copy(bootstrapPayload = null) } }

    fun cancelRebind() { pendingRebindSession = null; mutableUiState.update { it.copy(rebindPayload = null) } }

    fun confirmRebind() {
        val payload = mutableUiState.value.rebindPayload ?: return
        val rebind = rebindRepository ?: return
        mutableUiState.update { it.copy(isSubmitting = true, errorMessage = null) }
        viewModelScope.launch {
            runCatching {
                val claimed = pendingRebindSession ?: run { sessionStore.prepare(); rebind.claim(payload).also { pendingRebindSession = it } }
                sessionStore.replaceActive(claimed); pendingRebindSession = null; claimed
            }.onSuccess {
                mutableUiState.update { state -> state.copy(isSubmitting = false, rebindPayload = null, screen = PairingScreen.Success) }
                onBootstrapSaved()
            }.onFailure { error -> mutableUiState.update { it.copy(isSubmitting = false, errorMessage = error.message ?: "手机重绑定失败。") } }
        }
    }

    fun confirmBootstrap() {
        val payload = mutableUiState.value.bootstrapPayload ?: return
        val bootstrap = bootstrapRepository ?: return
        mutableUiState.update { it.copy(isSubmitting = true, errorMessage = null) }
        viewModelScope.launch {
            runCatching {
                val claimed = pendingBootstrapSession ?: run { sessionStore.prepare(); bootstrap.claim(payload).also { pendingBootstrapSession = it } }
                sessionStore.save(claimed); pendingBootstrapSession = null; claimed
            }.onSuccess {
                mutableUiState.update { state -> state.copy(isSubmitting = false, bootstrapPayload = null, screen = PairingScreen.Success) }
                onBootstrapSaved()
            }.onFailure { error -> mutableUiState.update { it.copy(isSubmitting = false, errorMessage = error.message ?: "扫码绑定失败。") } }
        }
    }

    fun reportScannerError(message: String) {
        mutableUiState.update { it.copy(errorMessage = message) }
    }

    fun confirmReplacement() {
        val credential = pendingCredential ?: return
        mutableUiState.update { it.copy(replacementRequired = false) }
        submit(credential, replaceExisting = true)
    }

    fun cancelReplacement() {
        val session = storedSession
        val credential = pendingCredential
        pendingCredential = null
        mutableUiState.update {
            it.copy(
                screen = PairingScreen.Home,
                replacementRequired = false,
                isSubmitting = false,
                errorMessage = null,
            )
        }
        if (session != null && credential != null) {
            viewModelScope.launch { runCatching { repository.reject(session, credential) } }
        }
    }

    private fun submit(credential: PairingCredential, replaceExisting: Boolean) {
        val session = storedSession
        if (session == null) {
            mutableUiState.update { it.copy(errorMessage = "Android Master 凭据不可用。") }
            return
        }
        if (mutableUiState.value.isSubmitting) return

        val authorization = mutableUiState.value.authorization ?: return
        pendingCredential = credential
        mutableUiState.update {
            it.copy(isSubmitting = true, replacementRequired = false, errorMessage = null)
        }
        viewModelScope.launch {
            runCatching { repository.approve(session, credential, replaceExisting, authorization) }
                .onSuccess {
                    if (credential is PairingCredential.QR && session.instanceId.isBlank() && credential.instanceId.isNotBlank()) {
                        session.profileId.takeIf(String::isNotBlank)?.let { sessionStore.updateInstance(it, credential.instanceId) }
                    }
                    pendingCredential = null
                    mutableUiState.update {
                        it.copy(
                            screen = PairingScreen.Success,
                            manualCode = "",
                            isSubmitting = false,
                            replacementRequired = false,
                            errorMessage = null,
                            pairingDeviceName = null,
                        )
                    }
                }
                .onFailure { error ->
                    if (error is PairingFailure.ReplacementRequired) {
                        mutableUiState.update {
                            it.copy(isSubmitting = false, replacementRequired = true, errorMessage = null)
                        }
                    } else {
                        pendingCredential = null
                        mutableUiState.update {
                            it.copy(
                                isSubmitting = false,
                                replacementRequired = false,
                                errorMessage = error.message ?: "配对失败，请稍后重试。",
                            )
                        }
                    }
                }
        }
    }

    class Factory(
        private val repository: PairingRepository,
        private val sessionStore: SessionStore,
        private val bootstrapRepository: BootstrapRepository? = null,
        private val rebindRepository: RebindRepository? = null,
        private val allowCleartext: Boolean = false,
        private val onBootstrapSaved: () -> Unit = {},
    ) : ViewModelProvider.Factory {
        @Suppress("UNCHECKED_CAST")
        override fun <T : ViewModel> create(modelClass: Class<T>): T {
            require(modelClass.isAssignableFrom(PairingViewModel::class.java))
            return PairingViewModel(repository, sessionStore, bootstrapRepository, rebindRepository, allowCleartext, onBootstrapSaved) as T
        }
    }

    private companion object {
        const val PAIRING_CODE_LENGTH = 6
    }
}
