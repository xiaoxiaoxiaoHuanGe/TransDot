package com.transdot.transferassistant.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.delay
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.transdot.transferassistant.BuildConfig
import com.transdot.transferassistant.data.AppUpdateModel

internal val LocalAppUpdate = staticCompositionLocalOf<AppUpdateModel?> { null }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun AppUpdateProvider(content: @Composable () -> Unit) {
    val model: AppUpdateModel = viewModel()
    val state by model.uiState.collectAsStateWithLifecycle()
    val context = LocalContext.current
    val lifecycle = LocalLifecycleOwner.current
    LaunchedEffect(lifecycle, model) {
        if (!BuildConfig.DEBUG) lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            delay(4000)
            while (true) {
                model.check()
                delay(15 * 60_000L)
            }
        }
    }
    CompositionLocalProvider(LocalAppUpdate provides model, content = content)
    if (!state.visible) return
    val update = state.update
    ModalBottomSheet(onDismissRequest = model::dismiss) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 24.dp)
            .padding(bottom = 32.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Text(update?.let { "TransDot ${it.versionName}" } ?: "检查更新", style = MaterialTheme.typography.headlineSmall)
            Text("当前版本 ${BuildConfig.VERSION_NAME}", color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (state.checking) LinearProgressIndicator(Modifier.fillMaxWidth())
            if (update != null && !state.checking) {
                Text(update.notes.lineSequence().filterNot { it.startsWith("#") }.joinToString("\n").trim())
                if (state.downloading) {
                    LinearProgressIndicator(progress = { state.progress }, modifier = Modifier.fillMaxWidth())
                    Text("正在下载 · ${(state.progress * 100).toInt()}%")
                }
            }
            state.notice?.let { Text(it) }
            state.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            when {
                state.checking -> Unit
                state.downloading -> Row {
                    Button(onClick = model::dismiss) { Text("后台下载") }
                    TextButton(onClick = model::cancelDownload) { Text("取消下载") }
                }
                state.ready -> Button(onClick = { model.install(context) }, modifier = Modifier.fillMaxWidth()) { Text("立即安装") }
                update != null -> {
                    Button(onClick = { model.download() }, modifier = Modifier.fillMaxWidth(), enabled = !BuildConfig.DEBUG) {
                        Text("下载更新 · %.1f MiB".format(update.asset.size / 1048576.0))
                    }
                    if (BuildConfig.DEBUG) Text("调试版不能覆盖安装正式包。")
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        TextButton(onClick = { model.defer(false) }) { Text("稍后提醒") }
                        TextButton(onClick = { model.defer(true) }) { Text("跳过此版本") }
                    }
                }
                state.error != null -> Button(onClick = { model.check(true) }) { Text("重新检查") }
                else -> TextButton(onClick = model::dismiss) { Text("完成") }
            }
        }
    }
}

@Composable
internal fun AppUpdateEntry(modifier: Modifier = Modifier) {
    val model = LocalAppUpdate.current ?: return
    val state by model.uiState.collectAsStateWithLifecycle()
    TextButton(onClick = { model.check(manual = true) }, modifier = modifier) {
        Text(when {
            state.ready -> "更新已就绪 · 立即安装"
            state.downloading -> "正在下载更新 · ${(state.progress * 100).toInt()}%"
            state.badge -> "发现新版本 · ${state.update?.versionName}"
            else -> "检查更新 · ${BuildConfig.VERSION_NAME}"
        })
    }
}
