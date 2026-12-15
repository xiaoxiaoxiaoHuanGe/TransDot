package com.transdot.transferassistant.ui

import androidx.activity.ComponentActivity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.transdot.transferassistant.data.PairingAuthorization
import com.transdot.transferassistant.data.PairingSupport
import com.transdot.transferassistant.ui.theme.ThemeMode
import com.transdot.transferassistant.ui.theme.TransferAssistantTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

// Uses only the confirmation dialog and synthetic state, never a real phone session.
@RunWith(AndroidJUnit4::class)
class PairingDurationTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()
    private var confirmed: PairingAuthorization? = null

    private fun show(support: PairingSupport) {
        var state by mutableStateOf(PairingUiState(
            screen = PairingScreen.Manual, pairingDeviceName = "演示电脑",
            authorization = PairingAuthorization.Temporary, support = support,
        ))
        rule.setContent {
            TransferAssistantTheme(ThemeMode.Light) {
                PairingFlow(
                    state = state,
                    onOpenScanner = {}, onOpenManual = {}, onBack = {}, onCodeChange = {},
                    onSubmitCode = {}, onQRCode = {}, onScannerError = {},
                    onSelectAuthorization = { state = state.copy(authorization = it) },
                    onConfirmBrowserPairing = { confirmed = state.authorization },
                    onConfirmReplacement = {}, onCancelReplacement = {},
                )
            }
        }
    }

    @Test
    fun temporaryAndTrustedAreMutuallyExclusive() {
        show(PairingSupport.SelectableHours)
        rule.onNodeWithText("1 小时").assertIsSelected()
        rule.onNodeWithText("2 小时").assertIsDisplayed().performClick().assertIsSelected()
        rule.onNodeWithText("1 小时").assertIsNotSelected()
        rule.onNodeWithText("长期信任").performClick().assertIsSelected()
        rule.onNodeWithText("2 小时").assertIsNotSelected()
        rule.onNodeWithText("3 小时").performClick().assertIsSelected()
        rule.onNodeWithText("长期信任").assertIsNotSelected()
        rule.onNodeWithText("确认授权").performClick()
        rule.runOnIdle { assertEquals(PairingAuthorization.ThreeHours, confirmed) }
    }

    @Test
    fun olderServerExposesOnlyTheSupportedDuration() {
        show(PairingSupport.OneHour)
        rule.onNodeWithText("临时 1 小时").assertIsSelected()
        rule.onNodeWithText("2 小时").assertDoesNotExist()
        rule.onNodeWithText("3 小时").assertDoesNotExist()
        rule.onNodeWithText("长期信任").assertIsDisplayed()
    }
}
