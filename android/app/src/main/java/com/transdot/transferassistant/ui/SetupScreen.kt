package com.transdot.transferassistant.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Icon
import androidx.compose.ui.res.painterResource
import com.transdot.transferassistant.R
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.width
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import android.Manifest
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import com.transdot.transferassistant.ui.components.AppBrandMark
import com.transdot.transferassistant.ui.components.AppStatusPanel
import com.transdot.transferassistant.ui.components.StatusTone
import com.transdot.transferassistant.ui.theme.AppSpacing

@Composable
fun SetupScreen(
    state: SetupUiState,
    allowCleartext: Boolean,
    onServerAddressChange: (String) -> Unit,
    onSetupTokenChange: (String) -> Unit,
    onClaim: () -> Unit,
    onBootstrapQRCode: (String) -> Unit = {},
    onConfirmBootstrap: () -> Unit = {},
    onCancelBootstrap: () -> Unit = {},
    onConfirmRebind: () -> Unit = {},
    onCancelRebind: () -> Unit = {},
) {
    var scanning by remember { mutableStateOf(false) }
    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        contentWindowInsets = WindowInsets.safeDrawing,
    ) { innerPadding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .consumeWindowInsets(innerPadding),
            contentAlignment = Alignment.Center,
        ) {
            Column(
                modifier = Modifier
                    .widthIn(max = 520.dp)
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = AppSpacing.extraLarge, vertical = AppSpacing.huge),
                verticalArrangement = Arrangement.spacedBy(AppSpacing.extraLarge),
            ) {
                AppBrandMark()
                Column(verticalArrangement = Arrangement.spacedBy(AppSpacing.small)) {
                    Text(
                        text = "连接服务器",
                        modifier = Modifier.semantics { heading() },
                        style = MaterialTheme.typography.headlineLarge,
                    )
                    Text(
                        text = "扫描网页上的绑定码。这台手机将成为管理设备授权的主手机。",
                        style = MaterialTheme.typography.bodyLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                if (scanning) {
                    SetupScanner(onQRCode = { scanning = false; onBootstrapQRCode(it) }, onBack = { scanning = false })
                } else SetupForm(
                    state = state,
                    allowCleartext = allowCleartext,
                    onServerAddressChange = onServerAddressChange,
                    onSetupTokenChange = onSetupTokenChange,
                    onClaim = onClaim,
                    onScan = { scanning = true },
                )
                if (!scanning) AppUpdateEntry(Modifier.align(Alignment.CenterHorizontally))
            }
        }
    }
    state.bootstrapPayload?.let { payload ->
        AlertDialog(
            onDismissRequest = onCancelBootstrap,
            title = { Text("绑定这台服务器？") },
            text = { Text("${payload.serverAddress}\n实例指纹 ${payload.instanceFingerprint.uppercase()}") },
            confirmButton = { Button(onClick = onConfirmBootstrap, enabled = !state.isSubmitting) { Text("确认绑定") } },
            dismissButton = { TextButton(onClick = onCancelBootstrap, enabled = !state.isSubmitting) { Text("取消") } },
        )
    }
    state.rebindPayload?.let { payload ->
        AlertDialog(
            onDismissRequest = onCancelRebind,
            title = { Text("重新绑定这台服务器？") },
            text = { Text("${payload.serverAddress}\n实例指纹 ${payload.instanceFingerprint.uppercase()}\n确认后旧手机会立即断开连接。") },
            confirmButton = { Button(onClick = onConfirmRebind, enabled = !state.isSubmitting) { Text("确认重绑定") } },
            dismissButton = { TextButton(onClick = onCancelRebind, enabled = !state.isSubmitting) { Text("取消") } },
        )
    }
}

@Composable
private fun SetupForm(
    state: SetupUiState,
    allowCleartext: Boolean,
    onServerAddressChange: (String) -> Unit,
    onSetupTokenChange: (String) -> Unit,
    onClaim: () -> Unit,
    onScan: () -> Unit,
) {
    var showToken by remember { mutableStateOf(false) }

    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.extraLarge,
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(
            modifier = Modifier.padding(AppSpacing.extraLarge),
            verticalArrangement = Arrangement.spacedBy(AppSpacing.large),
        ) {
            if (!state.needsSecureStorageRetry) {
                Button(
                    onClick = onScan,
                    enabled = !state.isSubmitting,
                    modifier = Modifier.fillMaxWidth().height(54.dp),
                    shape = MaterialTheme.shapes.medium,
                ) {
                    Icon(painterResource(R.drawable.ic_qr_code), null, Modifier.size(21.dp))
                    Spacer(Modifier.width(AppSpacing.small))
                    Text("扫码连接服务器")
                }
            }
            Text("手动连接", style = MaterialTheme.typography.titleMedium)
            OutlinedTextField(
                value = state.serverAddress,
                onValueChange = onServerAddressChange,
                modifier = Modifier.fillMaxWidth(),
                enabled = !state.isSubmitting && !state.needsSecureStorageRetry,
                singleLine = true,
                label = { Text("服务器地址") },
                placeholder = { Text("https://transfer.example.com") },
                supportingText = { Text(if (allowCleartext) "仅调试版支持局域网 HTTP" else "请使用 HTTPS 地址") },
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                shape = MaterialTheme.shapes.medium,
            )

            OutlinedTextField(
                value = state.setupToken,
                onValueChange = onSetupTokenChange,
                modifier = Modifier.fillMaxWidth(),
                enabled = !state.isSubmitting && !state.needsSecureStorageRetry,
                singleLine = true,
                label = { Text("初始化密钥") },
                supportingText = { Text("使用部署时设置的初始化密钥") },
                visualTransformation = if (showToken) VisualTransformation.None else PasswordVisualTransformation(),
                trailingIcon = {
                    TextButton(onClick = { showToken = !showToken }) {
                        Text(if (showToken) "隐藏" else "显示")
                    }
                },
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                shape = MaterialTheme.shapes.medium,
            )

            AnimatedVisibility(visible = state.errorMessage != null) {
                AppStatusPanel(
                    tone = StatusTone.Error,
                    title = "无法完成初始化",
                    message = state.errorMessage.orEmpty(),
                )
            }

            OutlinedButton(
                onClick = onClaim,
                modifier = Modifier
                    .fillMaxWidth()
                    .height(56.dp),
                enabled = !state.isSubmitting,
                shape = MaterialTheme.shapes.medium,
            ) {
                if (state.isSubmitting) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(24.dp),
                        color = MaterialTheme.colorScheme.primary,
                        strokeWidth = 2.dp,
                    )
                } else {
                    Text(if (state.needsSecureStorageRetry) "重试安全保存" else "连接并初始化")
                }
            }
        }
    }
}

@Composable
private fun SetupScanner(onQRCode: (String) -> Unit, onBack: () -> Unit) {
    val context = LocalContext.current
    var granted by remember { mutableStateOf(ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) }
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted = it }
    Column(modifier = Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(AppSpacing.large)) {
        Text("扫描网页绑定二维码", style = MaterialTheme.typography.headlineSmall)
        if (granted) {
            QRCodeScanner(onQRCode = onQRCode, onCameraError = {}, modifier = Modifier.fillMaxWidth().height(360.dp))
        } else {
            Button(onClick = { launcher.launch(Manifest.permission.CAMERA) }, modifier = Modifier.fillMaxWidth()) { Text("允许相机权限") }
        }
        TextButton(onClick = onBack, modifier = Modifier.fillMaxWidth()) { Text("返回手动输入") }
    }
}
