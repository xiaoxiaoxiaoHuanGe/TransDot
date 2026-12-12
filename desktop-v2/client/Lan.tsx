import { useEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, FolderOpen, Plus, RefreshCw, Wifi, X } from 'lucide-react'
import { LanPeer, type LanPeerState } from '../../web/src/lan/peer'
import { LanSignalingClient } from '../../web/src/lan/signaling'
import { DirectoryHandleStore, ensureDirectoryPermission } from '../../web/src/lan/directoryStore'
import type { DirectoryHandle } from '../../web/src/lan/types'
import { formatSize } from './api'
import { Back, Tool } from './controls'

const store = new DirectoryHandleStore()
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

export function Lan({ onBack }: { onBack: () => void }) {
  const peer = useRef<LanPeer | null>(null)
  const choose = useRef<HTMLInputElement>(null)
  const [state, setState] = useState<LanPeerState>({ status: 'waiting', items: [] })
  const [directory, setDirectory] = useState<DirectoryHandle>()
  const [allowed, setAllowed] = useState(false)
  const [error, setError] = useState('')
  const ready = state.status === 'connected' || state.status === 'transferring'
  useEffect(() => {
    const transport = new LanPeer(new LanSignalingClient())
    peer.current = transport
    const off = transport.subscribe(setState)
    void store
      .load()
      .then(async (dir) => {
        if (!dir) return
        const permission = await ensureDirectoryPermission(dir, false)
        if (peer.current !== transport) return
        setDirectory(dir)
        if (permission === 'granted') {
          setAllowed(true)
          transport.setReceiveDirectory(dir)
        }
      })
      .catch(() => {})
    return () => {
      peer.current = null
      off()
      transport.close()
    }
  }, [])
  const pick = async () => {
    try {
      const picker = (
        window as Window & { showDirectoryPicker?: (o: { mode: string }) => Promise<DirectoryHandle> }
      ).showDirectoryPicker
      if (!picker) {
        setError('当前 WebView2 不支持选择接收目录，请更新运行环境。')
        return
      }
      const folder = !allowed && directory ? directory : await picker({ mode: 'readwrite' })
      if ((await ensureDirectoryPermission(folder, true)) !== 'granted') {
        if (!allowed) setDirectory(undefined)
        setError('未授权写入，请重新选择文件夹。')
        return
      }
      setDirectory(folder)
      setAllowed(true)
      setError('')
      peer.current?.setReceiveDirectory(folder)
      await store.save(folder).catch(() => {})
    } catch (e) {
      if (!(e instanceof DOMException && e.name === 'AbortError')) setError('无法访问该文件夹。')
    }
  }
  return (
    <section className="lan">
      <header>
        <Back onClick={onBack} />
        <h2>局域网快传</h2>
      </header>
      <div className="direct">
        <Wifi />
        {states[state.status]}
      </div>
      <button className="folder" onClick={pick} disabled={state.status === 'transferring'}>
        <FolderOpen />
        <span>
          {allowed ? '接收至 ' + directory?.name : directory ? '重新授权接收文件夹' : '选择接收文件夹'}
        </span>
      </button>
      <button className="primary" disabled={!ready} onClick={() => choose.current?.click()}>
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
          try {
            if (files.length) peer.current?.sendFiles(files)
            setError('')
          } catch {
            setError('单个文件最大 2 GB，一次最多 20 个。')
          }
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
      <p className="footnote">文件在同一局域网内直传。退出快传将断开连接。</p>
    </section>
  )
}
