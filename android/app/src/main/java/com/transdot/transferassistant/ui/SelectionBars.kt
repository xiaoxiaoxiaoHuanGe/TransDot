package com.transdot.transferassistant.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.dp
import com.transdot.transferassistant.R
import com.transdot.transferassistant.ui.components.AppTopBar
import com.transdot.transferassistant.ui.theme.AppSpacing

@Composable
internal fun SelectionTopBar(
    count: Int,
    allSelected: Boolean,
    moreAvailable: Boolean,
    onBack: () -> Unit,
    onSelectAll: () -> Unit,
    onEdit: (() -> Unit)?,
) {
    AppTopBar(title = "已选 $count 条", onBack = onBack) {
        if (onEdit != null) {
            TextButton(onClick = onEdit) {
                Icon(painterResource(R.drawable.ic_edit), null, Modifier.size(18.dp))
                Spacer(Modifier.size(AppSpacing.tiny))
                Text("编辑")
            }
        }
        TextButton(onClick = onSelectAll) {
            Text(when {
                allSelected -> "取消全选"
                moreAvailable -> "全选已加载"
                else -> "全选"
            })
        }
    }
}

@Composable
internal fun SelectionActions(
    onCopy: () -> Unit,
    onShare: (() -> Unit)? = null,
    onDelete: () -> Unit,
    enabled: Boolean,
) {
    Surface(tonalElevation = 3.dp) {
        Row(
            Modifier.fillMaxWidth().navigationBarsPadding()
                .padding(horizontal = AppSpacing.medium, vertical = AppSpacing.small),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(AppSpacing.small),
        ) {
            TextButton(
                onClick = onCopy,
                enabled = enabled,
                modifier = Modifier.weight(1f).heightIn(min = 48.dp),
            ) {
                Icon(painterResource(R.drawable.ic_copy), null, Modifier.size(21.dp))
                Spacer(Modifier.size(AppSpacing.small))
                Text("复制")
            }
            if (onShare != null) {
                TextButton(onClick = onShare, enabled = enabled, modifier = Modifier.weight(1.35f).heightIn(min = 48.dp)) {
                    Text("共享给设备")
                }
            }
            TextButton(
                onClick = onDelete,
                enabled = enabled,
                modifier = Modifier.weight(1f).heightIn(min = 48.dp),
            ) {
                val tint = if (enabled) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant
                Icon(painterResource(R.drawable.ic_delete), null, Modifier.size(21.dp), tint = tint)
                Spacer(Modifier.size(AppSpacing.small))
                Text("删除", color = tint)
            }
        }
    }
}
