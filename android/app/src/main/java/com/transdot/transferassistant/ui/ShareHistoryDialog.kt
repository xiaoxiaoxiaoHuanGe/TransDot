package com.transdot.transferassistant.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import com.transdot.transferassistant.BuildConfig
import com.transdot.transferassistant.data.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

@Composable
internal fun ShareHistoryDialog(
    session: StoredSession, ids: List<String>, onClose: () -> Unit, onDone: (String) -> Unit,
) {
    val devices = remember { NetworkBrowserDeviceRepository(BuildConfig.DEBUG) }
    val history = remember { HistoryRepository() }
    val scope = rememberCoroutineScope()
    var options by remember { mutableStateOf<List<BrowserDevice>?>(null) }
    var selected by remember { mutableStateOf<BrowserDevice?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var refresh by remember { mutableIntStateOf(0) }
    LaunchedEffect(session.deviceId, refresh) {
        selected = null
        error = null
        options = null
        try {
            options = devices.list(session).devices.filter { it.authorizationMode == "temporary" }
        } catch (e: CancellationException) { throw e }
        catch (_: Exception) { error = "无法获取临时设备，请重试。" }
    }
    AlertDialog(
        onDismissRequest = { if (!busy) onClose() },
        title = { Text("共享给临时设备") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                Text("已选 ${ids.size} 条 · 按原时间显示，授权结束后失效", style = MaterialTheme.typography.bodyMedium)
                Spacer(Modifier.height(10.dp))
                if (options == null && error == null) CircularProgressIndicator(Modifier.size(24.dp))
                if (options?.isEmpty() == true) Text("暂无临时设备，请先扫码并完成临时授权。")
                Column(Modifier.selectableGroup()) {
                    options.orEmpty().forEach { device ->
                        val checked = selected?.id == device.id
                        Row(Modifier.fillMaxWidth().selectable(checked, enabled = !busy, role = Role.RadioButton) {
                            selected = device
                        }.padding(vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                            RadioButton(selected = checked, onClick = null)
                            Spacer(Modifier.width(12.dp))
                            Column(Modifier.weight(1f)) {
                                Text(device.displayName, style = MaterialTheme.typography.titleSmall)
                                Text(browserAuthorizationLabel(device).orEmpty(), style = MaterialTheme.typography.bodySmall)
                                if (options.orEmpty().count { it.displayName == device.displayName } > 1)
                                    Text("设备编号 " + device.id.takeLast(6), style = MaterialTheme.typography.labelSmall)
                            }
                        }
                    }
                }
                error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            }
        },
        confirmButton = {
            if (options.isNullOrEmpty() || error != null) {
                TextButton(onClick = { refresh++ }, enabled = options != null || error != null) { Text("刷新设备") }
            } else Button(enabled = selected != null && !busy, onClick = {
                val target = selected ?: return@Button
                busy = true
                scope.launch {
                    try {
                        val count = history.share(session, target.id, ids)
                        onDone(if (count == 0) "该设备已可查看所选消息" else "已向 ${target.displayName} 共享 $count 条")
                    } catch (e: CancellationException) { throw e }
                    catch (e: Exception) { error = (e as? IllegalStateException)?.message ?: "共享失败，请检查网络后重试。" }
                    finally { busy = false }
                }
            }) { Text(if (busy) "共享中…" else "确认共享") }
        },
        dismissButton = { TextButton(enabled = !busy, onClick = onClose) { Text("取消") } },
    )
}
