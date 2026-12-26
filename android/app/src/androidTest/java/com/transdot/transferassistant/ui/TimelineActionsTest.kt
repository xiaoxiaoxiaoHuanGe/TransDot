package com.transdot.transferassistant.ui

import android.graphics.Bitmap
import androidx.activity.ComponentActivity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.transdot.transferassistant.data.FileAttachment
import com.transdot.transferassistant.data.TimelineMessage
import com.transdot.transferassistant.data.UploadProgress
import com.transdot.transferassistant.ui.theme.ThemeMode
import com.transdot.transferassistant.ui.theme.TransferAssistantTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

// Exercises the real Compose surfaces with synthetic records. No session, account or HTTP client.
@RunWith(AndroidJUnit4::class)
class TimelineActionsTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()
    private var state by mutableStateOf(TimelineUiState(isInitialLoading = false))
    private var confirmations = 0
    private var downloads = 0
    private var previews = 0
    private var retriedId: String? = null
    private var saves = 0
    private var savedDraft = ""

    private fun item(id: String, type: String = "text", own: Boolean = false) = TimelineMessage(
        id = id,
        type = type,
        batchId = if (type == "image") "group" else null,
        sourceDeviceId = if (own) "android" else "desktop",
        sourceDeviceType = if (own) "android_master" else "windows_browser",
        textContent = if (type == "text") id else null,
        createdAt = "2026-12-12T10:00:00Z",
        metadataExpiresAt = null,
        file = if (type == "text") null else FileAttachment(
            id, id, "application/octet-stream", 515200, "available", null, null, "/test", null,
        ),
    )

    private fun show(vararg messages: TimelineMessage, dark: Boolean = false) {
        state = state.copy(messages = messages.toList(), connectionState = TimelineConnectionState.Connected)
        val thumbnail = Bitmap.createBitmap(80, 80, Bitmap.Config.ARGB_8888).apply { eraseColor(0xff308ac8.toInt()) }
        rule.setContent {
            TransferAssistantTheme(if (dark) ThemeMode.Dark else ThemeMode.Light) {
                TimelineHome(
                    state = state, ownDeviceId = "android", activeServerName = "演示",
                    onDraftChange = { state = state.copy(draft = it) },
                    onSend = {
                        saves++
                        state = state.copy(draft = savedDraft, editing = null)
                    },
                    onLoadOlder = {}, onRequestDelete = { state = state.copy(deleteTargets = it) },
                    onOpenSearch = {}, onPairWindows = {}, onOpenLanTransfer = {},
                    onOpenPhoto = {}, onOpenFile = {},
                    onBeginEdit = {
                        savedDraft = state.draft
                        state = state.copy(editing = it, draft = it.textContent.orEmpty())
                    },
                    onCancelEdit = { state = state.copy(editing = null, draft = savedDraft) },
                    onOpenSettings = {}, onOpenImages = { _, _ -> previews++ },
                    onDownload = { downloads++ }, loadImage = { _, _ -> thumbnail },
                    onRetryUpload = { retriedId = it },
                    onDismissUpload = { id -> state = state.copy(uploads = state.uploads.filterNot { it.uploadId == id }) },
                    onClearHighlight = {}, actionNotice = null, onShowActionNotice = {},
                )
                TimelineDeleteDialog(
                    state,
                    onCancel = { state = state.copy(deleteTargets = emptyList()) },
                    onConfirm = {
                        confirmations++
                        state = state.copy(messages = state.messages - state.deleteTargets.toSet(), deleteTargets = emptyList())
                    },
                )
            }
        }
        rule.waitForIdle()
    }

    private fun capture(name: String) {
        if (InstrumentationRegistry.getArguments().getString("shots") != "true") return
        val dir = requireNotNull(rule.activity.externalCacheDir)
        val bitmap = rule.onRoot().captureToImage().asAndroidBitmap()
        File(dir, "$name.png").outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }

    private fun hold(text: String) = rule.onNodeWithText(text).performTouchInput { longClick() }
    private fun tap(text: String) = rule.onNodeWithText(text).performTouchInput { click() }
    private fun count(n: Int) {
        val label = rule.onNodeWithText("已选 $n 条")
        // On API 23 the IME can still be panning the window after Compose is
        // idle. Wait for the actual counter to be visible before the next tap.
        rule.waitUntil(timeoutMillis = 3_000) { label.isDisplayed() }
        label.assertIsDisplayed()
    }

    @Test
    fun failedUploadOffersRetryAndLocalRemovalWithoutProgressOrMessageDeletion() {
        state = state.copy(uploads = listOf(UploadProgress("local-1", "示例.html", 0, 450, "failed", "服务器拒绝上传（HTTP 403）")))
        show(item("正常消息"))
        rule.onNodeWithText("示例.html").assertIsDisplayed()
        rule.onNode(SemanticsMatcher.keyIsDefined(androidx.compose.ui.semantics.SemanticsProperties.ProgressBarRangeInfo))
            .assertDoesNotExist()
        capture("failed-upload")
        rule.onNodeWithText("重试").assertIsEnabled().performClick()
        rule.runOnIdle { assertEquals("local-1", retriedId) }
        rule.onNodeWithText("移除").assertIsEnabled().performClick()
        rule.onNodeWithText("示例.html").assertDoesNotExist()
        rule.onNodeWithText("正常消息").assertIsDisplayed()
        rule.runOnIdle {
            assertTrue(state.deleteTargets.isEmpty())
            assertEquals(0, confirmations)
        }
    }

    @Test
    fun longPressStartsSelectionTapTogglesAndBackRestoresDraft() {
        show(item("周六见"), item("带上相机", own = true), item("路线.pdf", "file"))
        rule.onNode(hasSetTextAction()).performTextInput("保留草稿")
        hold("周六见")
        count(1)
        rule.onNodeWithText("消息操作").assertDoesNotExist()
        rule.onNodeWithText("编辑").assertIsDisplayed()
        rule.onNode(hasSetTextAction()).assertDoesNotExist()
        tap("带上相机")
        count(2)
        rule.onNodeWithText("编辑").assertDoesNotExist()
        tap("路线.pdf")
        count(3)
        assertEquals(0, downloads)
        tap("带上相机")
        count(2)
        capture("selection")
        rule.runOnIdle { rule.activity.onBackPressedDispatcher.onBackPressed() }
        rule.onNode(hasSetTextAction()).assertTextContains("保留草稿")
        rule.onNodeWithText("删除").assertDoesNotExist()
    }

    @Test
    fun reverseRangeRequiresConfirmationAndCancellingKeepsTheSelection() {
        show(item("出发"), item("行程.pdf", "file", true), item("返程"))
        hold("返程")
        hold("出发")
        count(3)
        rule.onNodeWithText("删除").performClick()
        rule.onNodeWithText("删除 3 条消息？").assertIsDisplayed()
        rule.onNodeWithText("包含 1 个附件", substring = true).assertIsDisplayed()
        rule.onNodeWithText("取消").performClick()
        count(3)
        assertEquals(0, confirmations)
        rule.onNodeWithText("删除").performClick()
        rule.onNodeWithText("确认删除").performClick()
        rule.runOnIdle { assertEquals(1, confirmations); assertTrue(state.messages.isEmpty()) }
    }

    @Test
    fun singleDeleteCancelsAndLastTapClearsSelection() {
        show(item("一条短消息", own = true))
        hold("一条短消息")
        rule.onNodeWithText("删除").performClick()
        rule.onNodeWithText("删除这条消息？").assertIsDisplayed()
        rule.onNodeWithText("取消").performClick()
        tap("一条短消息")
        rule.onNode(hasSetTextAction()).assertIsDisplayed()
        assertEquals(0, confirmations)
    }

    @Test
    fun editorStartsFocusedSaveAndCancelBothRestoreDraft() {
        show(item("待编辑文本"), item("第二条", own = true))
        rule.runOnIdle { state = state.copy(draft = "原来的草稿") }
        hold("待编辑文本")
        rule.onNodeWithText("编辑").performClick()
        rule.onNode(hasSetTextAction()).assertIsFocused().assertTextContains("待编辑文本")
        rule.onNodeWithContentDescription("选择文件").assertDoesNotExist()
        rule.onNode(hasSetTextAction()).performTextReplacement("第一次修改")
        rule.onNodeWithText("取消").performClick()
        rule.onNode(hasSetTextAction()).assertTextContains("原来的草稿")
        hold("待编辑文本")
        rule.onNodeWithText("编辑").performClick()
        rule.onNode(hasSetTextAction()).performTextReplacement("保存的修改")
        capture("edit")
        rule.onNodeWithText("保存").performClick()
        rule.onNode(hasSetTextAction()).assertTextContains("原来的草稿")
        assertEquals(1, saves)
    }

    @Test
    fun albumSelectionIsPerImageAndNeverOpensPreviewWhileSelecting() {
        show(item("图一.jpg", "image"), item("图二.jpg", "image"), dark = true)
        rule.onNodeWithContentDescription("图一.jpg").performTouchInput { longClick() }
        count(1)
        rule.onNodeWithText("编辑").assertDoesNotExist()
        rule.onNodeWithContentDescription("图二.jpg").performTouchInput { click() }
        count(2)
        capture("album")
        assertEquals(0, previews)
        rule.onNodeWithContentDescription("图一.jpg").performTouchInput { click() }
        count(1)
        rule.onNodeWithText("删除").performClick()
        rule.runOnIdle { assertEquals(listOf("图二.jpg"), state.deleteTargets.map { it.id }) }
    }
}
