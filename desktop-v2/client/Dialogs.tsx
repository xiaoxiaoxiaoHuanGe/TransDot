import { useEffect, useState } from 'react'
import { Copy, Download, Pencil } from 'lucide-react'
import {
  api,
  errorText,
  filePath,
  formatSize,
  maxText,
  messageText,
  textBytes,
  unauthorized,
  type Message,
} from './api'
import { Sheet } from './controls'
import { imageDiagnostics } from './imageJob'
import type { Alert, Inbox } from './useInbox'

function OriginalImage({ item, url, clipboard }: { item: Message; url: string; clipboard: Inbox['clipboard'] }) {
  const [src, setSrc] = useState('')
  const [failed, setFailed] = useState(false)
  const [attempt, retry] = useState(0)
  useEffect(() => {
    let active = true
    let local: string | undefined
    setFailed(false)
    setSrc('')
    clipboard.preview(item).then(blob => {
      if (!active) return
      if (blob) local = URL.createObjectURL(blob)
      setSrc(local || url)
    }).catch(() => { if (active) setFailed(true) })
    return () => {
      active = false
      if (local) URL.revokeObjectURL(local)
    }
  }, [clipboard, item, url, attempt])
  if (failed) return <button className="link" onClick={() => retry(n => n + 1)}>重新加载原图</button>
  return src ? <img className="preview" src={src} alt={messageText(item)} onError={() => setFailed(true)} />
    : <span role="status">正在加载原图…</span>
}

export type Overlay =
  | { type: 'rename' }
  | { type: 'details'; id: string; original: Message }
  | { type: 'edit'; id: string; original: Message }
  | { type: 'delete'; ids: string[] }
  | { type: 'rebind' }

export function RecordDialog({
  overlay,
  item,
  inbox,
  alert,
  close,
  copy,
  edit,
  remove,
  deviceId,
}: {
  overlay: Exclude<Overlay, { type: 'rebind' }>
  item?: Message
  inbox: Inbox
  alert: Alert
  close: () => void
  copy: (item: Message) => Promise<boolean>
  edit: (item: Message) => void
  remove: (ids: string[]) => void
  deviceId: string
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [value, setValue] = useState(() =>
    overlay.type === 'rename' ? inbox.deviceName : overlay.type === 'edit' ? messageText(overlay.original) : ''
  )
  const cancel = () => {
    if (!busy) close()
  }
  const submit = async () => {
    if (busy) return
    setError('')
    setBusy(true)
    try {
      if (overlay.type === 'rename') {
        const name = value.trim()
        if (!name || Array.from(name).length > 64 || /\p{Cc}/u.test(name))
          throw new Error('请输入 1 到 64 个字符。')
        const response = await api<{ display_name: string }>('devices/self', {
          method: 'PATCH',
          body: { display_name: name },
          signal: inbox.signal,
        })
        inbox.rename(deviceId, response.display_name)
        alert('设备名称已更新')
      } else if (overlay.type === 'edit') {
        if (!value.trim() || textBytes(value) > maxText) throw new Error('请输入不超过 100 KB 的文字。')
        const result = await api<Message>('messages/' + encodeURIComponent(overlay.id), {
          method: 'PATCH',
          body: { text: value, revision: overlay.original.revision || 1 },
          signal: inbox.signal,
        })
        inbox.upsert(result)
        alert('已保存')
      } else if (overlay.type === 'delete') {
        const deleted: string[] = []
        for (const id of overlay.ids) {
          try {
            await api('messages/' + encodeURIComponent(id), { method: 'DELETE', signal: inbox.signal })
            deleted.push(id)
          } catch (e) {
            if (unauthorized(e) || inbox.signal.aborted) throw e
          }
        }
        remove(deleted)
        if (deleted.length !== overlay.ids.length) {
          close()
          alert(overlay.ids.length - deleted.length + ' 条未删除，请重试。', true)
          return
        }
        alert('已删除 ' + deleted.length + ' 条记录')
      }
      close()
    } catch (e) {
      if (unauthorized(e)) inbox.fail(e)
      else setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  if (overlay.type === 'details') {
    if (!item)
      return (
        <Sheet title="记录已移除" onClose={close}>
          <p>这条记录已不再可用。</p>
        </Sheet>
      )
    const file = item.file
    const diagnostics = item.type === 'image' ? imageDiagnostics() : []
    const url = file?.status === 'available' ? filePath(file.download_url) : undefined
    return (
      <Sheet
        title={item.type === 'text' ? '文字详情' : item.type === 'image' ? '图片预览' : '文件详情'}
        onClose={close}
      >
        {item.type === 'image' && url && <OriginalImage key={url} item={item} url={url} clipboard={inbox.clipboard} />}
        <p className="full-text" dir="auto">
          {messageText(item)}
        </p>
        <small>
          {item.source_device_id === deviceId ? '本机' : item.source_device_name || '其他设备'} ·{' '}
          {new Date(item.created_at).toLocaleString('zh-CN')}
        </small>
        {file && (
          <p>
            {formatSize(file.size_bytes)} ·{' '}
            {url
              ? file.expires_at
                ? new Date(file.expires_at).toLocaleString('zh-CN') + ' 到期'
                : '可下载'
              : '原文件已过期'}
          </p>
        )}
        {diagnostics.length > 0 && (
          <details className="copy-diagnostics">
            <summary>本次运行的图片复制诊断</summary>
            <pre>{diagnostics.reverse().join('\n')}</pre>
          </details>
        )}
        <div className="buttons">
          {inbox.canEdit && !item.shared_history && item.type === 'text' && (
            <button className="subtle" onClick={() => edit(item)}>
              <Pencil />
              编辑
            </button>
          )}
          {url && (
            <a href={url} download={file?.original_filename} className="subtle">
              <Download />
              下载
            </a>
          )}
          {(item.type !== 'image' || url) && (
            <button
              className="primary"
              disabled={busy}
              onClick={async () => {
                setBusy(true)
                setError('')
                try {
                  if (await copy(item)) close()
                  else setError('复制失败，请检查剪贴板或下载原图。')
                } finally { setBusy(false) }
              }}
            >
              <Copy />
              {busy ? '正在复制…' : item.type === 'file' ? '复制文件名' : '复制'}
            </button>
          )}
        </div>
        {error && <p role="alert">{error}</p>}
      </Sheet>
    )
  }
  const title =
    overlay.type === 'rename'
      ? '本机名称'
      : overlay.type === 'edit'
        ? '编辑文字'
        : '删除 ' + overlay.ids.length + ' 条记录？'
  return (
    <Sheet title={title} onClose={cancel}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        {overlay.type === 'rename' && (
          <input
            aria-label="本机名称"
            value={value}
            autoFocus
            onChange={(e) => setValue(e.target.value)}
            maxLength={64}
          />
        )}
        {overlay.type === 'edit' && (
          <textarea
            aria-label="编辑文字"
            value={value}
            autoFocus
            rows={6}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.ctrlKey && e.key === 'Enter' && !e.nativeEvent.isComposing) void submit()
            }}
          />
        )}
        {overlay.type === 'delete' && <p>将从所有设备同步删除这些记录和关联附件，无法撤销。</p>}
        {error && <p role="alert">{error}</p>}
        <div className="buttons">
          <button type="button" className="subtle" disabled={busy} onClick={cancel}>
            取消
          </button>
          <button
            type="submit"
            className={overlay.type === 'delete' ? 'primary destructive' : 'primary'}
            disabled={busy || (overlay.type !== 'delete' && !value.trim())}
          >
            {busy ? '处理中…' : overlay.type === 'delete' ? '确认删除' : '保存'}
          </button>
        </div>
      </form>
    </Sheet>
  )
}
