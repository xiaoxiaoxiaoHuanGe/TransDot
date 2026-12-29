import { useEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, FolderOpen, FolderPen, Plus, RefreshCw, RotateCcw, Wifi, X } from 'lucide-react'
import { LanPeer, type LanPeerState, type ReceiveSink, type WritableLike } from '../../web/src/lan/peer'
import { LanSignalingClient } from '../../web/src/lan/signaling'
import { DirectoryHandleStore, ensureDirectoryPermission } from '../../web/src/lan/directoryStore'
import type { DirectoryHandle } from '../../web/src/lan/types'
import { formatSize } from './api'
import { Back, Tool } from './controls'

const store = new DirectoryHandleStore()
// The shared peer validates SHA-256 and coalesces the 64 KiB data-channel
// frames before forwarding them here. Only the Rust host knows the path.
export const downloadSink: ReceiveSink = {
  async open({name, size}) {
    const ipc = window.__TAURI_INTERNALS__
    const file = await ipc.invoke<{id: string, name: string}>('lan_begin', {name, size})
    let offset = 0
    const writer: WritableLike = {
      name: file.name,
      async write(data) {
        await ipc.invoke('lan_append', data, {
          headers: {'x-tdot-file': file.id, 'x-tdot-offset': String(offset)},
        })
        offset += data.byteLength
      },
      async close() { writer.name = await ipc.invoke<string>('lan_finish', {id: file.id}) },
      async abort() { await ipc.invoke('lan_abort', {id: file.id}) },
    }
    return writer
  },
}

const states = {
  waiting: '等待手机进入快传',
  connecting: '正在建立局域网连接',
  connected: '已连接',
  transferring: '传输中',
  failed: '直连失败，请检查两端网络',
  closed: '已断开',
}
const labels = {
  queued: '排队中',
  transferring: '传输中',
  completed: '校验完成',
  cancelled: '已取消',
  failed: '传输失败',
}

export function Lan({ active, background, onBack, onReceived }: {
  active: boolean
  background: boolean
  onBack: () => void
  onReceived: (count: number) => void
}) {
  const peer = useRef<LanPeer | null>(null)
  const choose = useRef<HTMLInputElement>(null)
  const [state, setState] = useState<LanPeerState>({ status: 'waiting', items: [] })
  const [directory, setDirectory] = useState<DirectoryHandle>()
  const [error, setError] = useState('')
  const [drag, setDrag] = useState(false)
  const initialStandby = useRef(!active)
  const destinationChanged = useRef(false)
  const receiveCount = useRef(0)
  const busy = state.status === 'transferring'
  useEffect(() => {
    const transport = new LanPeer(new LanSignalingClient(undefined, undefined, 800, {
      kind: 'desktop', standby: initialStandby.current,
    }))
    transport.setReceiveSink(downloadSink)
    peer.current = transport
    const off = transport.subscribe(setState)
    void store
      .load()
      .then(async (dir) => {
        if (!dir) return
        const permission = await ensureDirectoryPermission(dir, false)
        if (peer.current !== transport || destinationChanged.current || transport.state.status === 'transferring') return
        if (permission === 'granted') {
          setDirectory(dir)
          transport.setReceiveDirectory(dir)
        } else {
          setError('自选文件夹授权已失效，已改用系统下载文件夹。')
        }
      })
      .catch(() => {})
    return () => {
      peer.current = null
      off()
      transport.close()
    }
  }, [])
  useEffect(() => { peer.current?.setStandby(!active) }, [active])

  const completed = state.items.filter(item => item.direction === 'receiving' && item.status === 'completed').length
  const notification = useRef<{count:number, timer?:number}>({count:0})
  useEffect(() => {
    const extra = completed - receiveCount.current
    receiveCount.current = completed
    if (extra <= 0) return
    onReceived(extra)
    const pending = notification.current
    pending.count += extra
    window.clearTimeout(pending.timer)
    pending.timer = window.setTimeout(() => {
      void window.__TAURI_INTERNALS__.invoke('lan_received', {count:pending.count}).catch(() => {})
      pending.count = 0
    }, 700)
  }, [completed, onReceived])
  useEffect(() => () => window.clearTimeout(notification.current.timer), [])

  const reset = () => {
    destinationChanged.current = true
    peer.current?.setReceiveSink(downloadSink)
    setDirectory(undefined)
    setError('')
    void store.clear().catch(() => {})
  }
  const openDownloads = () => {
    void window.__TAURI_INTERNALS__.invoke('lan_open_folder', {}).catch(() => setError('无法打开系统下载文件夹。'))
  }
  const pick = async () => {
    try {
      const picker = (
        window as Window & { showDirectoryPicker?: (o: { mode: string }) => Promise<DirectoryHandle> }
      ).showDirectoryPicker
      if (!picker) {
        setError('当前 WebView2 不支持选择接收目录，请更新运行环境。')
        return
      }
      const folder = await picker.call(window, { mode: 'readwrite' })
      if ((await ensureDirectoryPermission(folder, true)) !== 'granted') {
        setError('未授权写入，请重新选择文件夹。')
        return
      }
      if (!peer.current || peer.current.state.status === 'transferring') return
      destinationChanged.current = true
      setDirectory(folder)
      setError('')
      peer.current?.setReceiveDirectory(folder)
      await store.save(folder).catch(() => {})
    } catch (e) {
      if (!(e instanceof DOMException && e.name === 'AbortError')) setError('无法访问该文件夹。')
    }
  }
  const add = (files: File[]) => {
    try {
      if (!files.length) return
      if (state.status === 'failed') peer.current?.reconnect()
      peer.current?.sendFiles(files)
      setError('')
    } catch {
      setError('单个文件最大 2 GB，一次最多 20 个。')
    }
  }
  return (
    <section className="lan" data-update-busy={busy || state.items.some(item => item.status === 'queued')}
      onDragOver={event => { event.preventDefault(); if (event.dataTransfer.types.includes('Files')) setDrag(true) }}
      onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDrag(false) }}
      onDrop={event => { event.preventDefault(); event.stopPropagation(); setDrag(false); add(Array.from(event.dataTransfer.files)) }}>
      <header>
        <Back onClick={onBack} />
        <h2>局域网快传</h2>
      </header>
      <div className="direct" role="status" data-connected={busy || state.status === 'connected'}>
        <Wifi />
        <span>{state.peer?.name && (busy || state.status === 'connected') ? state.peer.name + ' · ' : ''}{states[state.status]}</span>
        {state.status === 'failed' && <button className="link" onClick={() => peer.current?.reconnect()}>重连</button>}
      </div>
      <div className="folder">
        <span title={directory?.name}>接收至 {directory?.name || '下载'}</span>
        {directory ? <Tool icon={RotateCcw} label="恢复系统下载文件夹" onClick={reset} disabled={busy} />
          : <Tool icon={FolderOpen} label="打开下载文件夹" onClick={openDownloads} />}
        <Tool icon={FolderPen} label="更改接收文件夹" onClick={() => void pick()} disabled={busy} />
      </div>
      <button className="primary" onClick={() => choose.current?.click()}>
        <Plus />
        选择文件直传
      </button>
      <input
        ref={choose}
        type="file"
        hidden
        multiple
        onChange={(e) => {
          const files = Array.from(e.target.files || [])
          e.target.value = ''
          add(files)
        }}
      />
      {error && <p role="alert">{error}</p>}
      <div className="transfer-list">
        {state.items.map((item) => (
          <div className="task" key={item.id}>
            {item.direction === 'sending' ? <ArrowUp /> : <ArrowDown />}
            <div>
              <strong>{item.name}</strong>
              <small>
                {labels[item.status]} · {formatSize(item.transferredBytes)} / {formatSize(item.size)}
                {item.status === 'transferring' && item.speedBytesPerSecond > 0 && ' · ' + formatSize(item.speedBytesPerSecond) + '/s'}
                {item.error === 'DESTINATION_UNAVAILABLE' && ' · 检查接收目录'}
                {item.error === 'DESTINATION_WRITE_FAILED' && ' · 检查磁盘空间'}
              </small>
              {item.status === 'transferring' && (
                <progress value={item.transferredBytes} max={item.size || 1} />
              )}
            </div>
            {item.status === 'transferring' && (
              <Tool icon={X} label="取消传输" onClick={() => peer.current?.cancelTransfer()} />
            )}
            {item.direction === 'sending' && item.status === 'failed' && (
              <Tool icon={RefreshCw} label="重试" onClick={() => peer.current?.retry(item.id)} />
            )}
          </div>
        ))}
      </div>
      <p className="footnote">{background ? '返回后仍可接收。' : '返回将断开快传。'}拖入文件即可排队，连接后自动发送。</p>
      {drag && <div className="drop" role="status"><ArrowUp />松开加入快传</div>}
    </section>
  )
}
