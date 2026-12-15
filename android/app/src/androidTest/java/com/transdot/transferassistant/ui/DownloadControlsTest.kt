package com.transdot.transferassistant.ui

import android.net.Uri
import androidx.activity.ComponentActivity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.transdot.transferassistant.data.DownloadDocument
import com.transdot.transferassistant.data.FileAttachment
import com.transdot.transferassistant.data.TimelineMessage
import com.transdot.transferassistant.ui.theme.ThemeMode
import com.transdot.transferassistant.ui.theme.TransferAssistantTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class DownloadControlsTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()

    @Test fun conflictHasThreeIndependentActions() {
        val file = FileAttachment("id", "资料.txt", "text/plain", 12, "available", null, null, "/sample", null)
        val msg = TimelineMessage("id", "file", null, "device", "windows_browser", null, "2026-12-01", null, file)
        val conflict = DownloadConflict(msg, DownloadDocument(Uri.EMPTY, file.originalFilename, 8, file.mimeType))
        val calls = mutableListOf<String>()
        rule.setContent {
            TransferAssistantTheme(ThemeMode.Light) {
                DownloadConflictDialog(conflict, { calls.add("open") }, { calls.add("copy") }, { calls.add("cancel") })
            }
        }
        rule.onNodeWithText("文件已存在").assertIsDisplayed()
        for (label in listOf("取消", "另存一份", "打开已有文件")) {
            rule.onNodeWithText(label).assertIsDisplayed().performClick()
        }
        rule.runOnIdle { assertEquals(listOf("cancel", "copy", "open"), calls) }
    }

    @Test fun cancelRemainsVisibleButCannotBeRepeatedWhileCleaningUp() {
        var current by mutableStateOf(TimelineUiState(downloadMessageId = "id", downloadProgress = .35f))
        var clicks = 0
        rule.setContent {
            TransferAssistantTheme(ThemeMode.Light) {
                DownloadProgress(current, { clicks++; current = current.copy(cancellingDownload = true) })
            }
        }
        rule.onNodeWithText("正在下载 35%").assertIsDisplayed()
        rule.onNodeWithText("取消下载").performClick().assertIsNotEnabled()
        rule.onNodeWithText("正在取消…").assertIsDisplayed()
        rule.runOnIdle { assertEquals(1, clicks) }
    }
}
