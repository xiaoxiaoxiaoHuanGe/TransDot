import { useCallback, useEffect, useState, type ChangeEvent, type ReactElement } from 'react'
import { DirectoryHandleStore, ensureDirectoryPermission } from './directoryStore'
import { BrowserDownloadSink } from './browserSink'
import { LanPeer, type LanPeerState } from './peer'
import { LanSignalingClient } from './signaling'
import type { DirectoryHandle } from './types'

export type DirectoryStatus = 'loading' | 'required' | 'permission-required' | 'ready' | 'denied'

type DirectoryStoreLike = {
  load(): Promise<DirectoryHandle | undefined>
  save?(handle: DirectoryHandle): Promise<void>
  clear?(): Promise<void>
}

type LanPeerLike = Pick<LanPeer, 'state' | 'subscribe' | 'setReceiveDirectory' | 'setReceiveSink' | 'setStandby' | 'reconnect' | 'forgetDownload' | 'sendFiles' | 'retry' | 'cancelTransfer' | 'close'>

export type LanTransferPanelProps = {
  peerState: LanPeerState
  directoryStatus: DirectoryStatus
  directoryName?: string
  selectionError?: string
  connectSecondsRemaining: number
  onBack(): void
  onChooseDirectory(): void
  onSelectFiles(files: File[]): void
  onRetry(fileId: string): void
  onCancel(): void
  onReconnect?(): void
  onResetDirectory?(): void
  canChooseDirectory?: boolean
}

export type LanTransferViewProps = {
  onBack(): void
  visible?: boolean
  standbyEnabled?: boolean
  temporary?: boolean
  onOpen?(): void
  onBusy?(value: boolean): void
  createPeer?: (standby: boolean) => LanPeerLike
  directoryStore?: DirectoryStoreLike
  chooseDirectory?: () => Promise<DirectoryHandle>
}

type RestoredDirectory =
  | { status: 'required' }
  | { status: 'permission-required' | 'ready' | 'denied', handle: DirectoryHandle }

const defaultDirectoryStore = new DirectoryHandleStore()

export async function restoreReceiveDirectory(store: DirectoryStoreLike): Promise<RestoredDirectory> {
  const handle = await store.load()
  if (!handle) return { status: 'required' }
  const permission = await ensureDirectoryPermission(handle, false)
  if (permission === 'granted') return { status: 'ready', handle }
  return { status: permission === 'denied' ? 'denied' : 'permission-required', handle }
}

export function LanTransferView({
  onBack,
  visible = true,
  standbyEnabled = false,
  temporary = false,
  onOpen, onBusy,
  createPeer = createDefaultPeer,
  directoryStore = defaultDirectoryStore,
  chooseDirectory = defaultChooseDirectory,
}: LanTransferViewProps) {
  const [peer, setPeer] = useState<LanPeerLike | null>(null)
  const [peerState, setPeerState] = useState<LanPeerState>({ status: 'waiting', items: [] })
  const [directoryStatus, setDirectoryStatus] = useState<DirectoryStatus>('loading')
  const [directoryHandle, setDirectoryHandle] = useState<DirectoryHandle>()
  const [connectSecondsRemaining, setConnectSecondsRemaining] = useState(8)
  const [selectionError, setSelectionError] = useState('')
  const [downloads, setDownloads] = useState<BrowserDownloadSink>()
  const [dismissed, setDismissed] = useState('')
  const busy = peerState.status === 'transferring' || peerState.items.some(item => item.status === 'queued')
  useEffect(() => { onBusy?.(busy) }, [busy, onBusy])
  const enabled = visible || (standbyEnabled && !temporary)

  useEffect(() => {
    if (!enabled) return
    const ownedPeer = createPeer(!visible)
    const sink = new BrowserDownloadSink(undefined, undefined, url => ownedPeer.forgetDownload(url))
    ownedPeer.setReceiveSink(sink)
    setDownloads(sink)
    setPeer(ownedPeer)
    const unsubscribe = ownedPeer.subscribe(setPeerState)
    return () => {
      unsubscribe()
      ownedPeer.close()
      sink.dispose()
    }
  }, [createPeer, enabled])

  useEffect(() => {
    if (enabled && peerState.status !== 'transferring') peer?.setStandby(!visible)
  }, [enabled, visible, peer, peerState.status])

  useEffect(() => {
    if (!enabled || temporary) return
    let active = true
    restoreReceiveDirectory(directoryStore).then((restored) => {
      if (!active) return
      setDirectoryStatus(restored.status)
      if ('handle' in restored) setDirectoryHandle(restored.handle)
    }).catch(() => { if (active) setDirectoryStatus('required') })
    return () => { active = false }
  }, [directoryStore, enabled, temporary])

  useEffect(() => {
    if (!peer || !enabled) return
    if (directoryStatus === 'ready' && directoryHandle) peer.setReceiveDirectory(directoryHandle)
    else if (downloads) peer.setReceiveSink(downloads)
  }, [directoryHandle, directoryStatus, peer, downloads, enabled])

  useEffect(() => {
    if (peerState.status !== 'connecting') {
      setConnectSecondsRemaining(8)
      return
    }
    setConnectSecondsRemaining(8)
    const timer = window.setInterval(() => setConnectSecondsRemaining((seconds) => Math.max(0, seconds - 1)), 1_000)
    return () => window.clearInterval(timer)
  }, [peerState.status])

  const chooseReceiveDirectory = useCallback(async () => {
    try {
      if (directoryHandle && directoryStatus === 'permission-required') {
        const permission = await ensureDirectoryPermission(directoryHandle, true)
        if (permission === 'granted') {
          setDirectoryStatus('ready')
          return
        }
        setDirectoryStatus('denied')
        await directoryStore.clear?.()
        return
      }
      const selected = await chooseDirectory()
      const permission = await ensureDirectoryPermission(selected, true)
      if (permission !== 'granted') {
        setDirectoryHandle(selected)
        setDirectoryStatus('denied')
        return
      }
      if (!temporary) await directoryStore.save?.(selected).catch(() => {})
      setDirectoryHandle(selected)
      setDirectoryStatus('ready')
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) setDirectoryStatus('denied')
    }
  }, [chooseDirectory, directoryHandle, directoryStatus, directoryStore, temporary])

  const leave = useCallback(() => {
    if (!standbyEnabled && peer?.state.status === 'transferring' && !window.confirm('退出将中断当前传输，确定退出？')) return
    setDismissed(peer?.state.items.at(-1)?.id || '')
    if (temporary) {
      setDirectoryHandle(undefined)
      setDirectoryStatus('required')
    }
    onBack()
  }, [onBack, peer, standbyEnabled, temporary])

  if (!visible) {
    const active = peerState.items.find(item => item.id === peerState.currentFileId)
    const last = active ?? peerState.items.at(-1)
    if (!enabled || !last || (!active && dismissed === last.id)) return null
    return <div className="lan-activity" role="status">
      <button type="button" onClick={onOpen}>
        <strong>{last.name}</strong>
        <span>{active ? `${Math.round(active.progress * 100)}% · ${formatSpeed(active.speedBytesPerSecond)}`
          : last.downloadUrl ? '已校验 · 查看下载' : fileStatusLabel(last.status, last.error)}</span>
      </button>
      {!active && <button type="button" aria-label="关闭传输提示" onClick={() => setDismissed(last.id)}>×</button>}
    </div>
  }

  return <LanTransferPanel
    peerState={peerState}
    directoryStatus={temporary && directoryStatus === 'loading' ? 'required' : directoryStatus}
    canChooseDirectory={'showDirectoryPicker' in window || chooseDirectory !== defaultChooseDirectory}
    onReconnect={() => { peer?.reconnect() }}
    onResetDirectory={() => {
      setDirectoryHandle(undefined)
      setDirectoryStatus('required')
      if (!temporary) void directoryStore.clear?.().catch(() => {})
    }}
    directoryName={directoryHandle?.name}
    selectionError={selectionError}
    connectSecondsRemaining={connectSecondsRemaining}
    onBack={leave}
    onChooseDirectory={() => { void chooseReceiveDirectory() }}
    onSelectFiles={(files) => {
      try {
        peer?.sendFiles(files)
        setSelectionError('')
      } catch (error) {
        setSelectionError(selectionErrorMessage(error))
      }
    }}
    onRetry={(fileId) => { peer?.retry(fileId) }}
    onCancel={() => { peer?.cancelTransfer() }}
  />
}

export function LanTransferPanel({
  peerState,
  directoryStatus,
  directoryName,
  selectionError,
  connectSecondsRemaining,
  onBack,
  onChooseDirectory,
  onSelectFiles,
  onRetry,
  onCancel,
  onReconnect, onResetDirectory, canChooseDirectory = true,
}: LanTransferPanelProps): ReactElement {
  const current = peerState.items.find((item) => item.id === peerState.currentFileId)
  const completed = peerState.items.filter((item) => item.status === 'completed').length
  const canSend = peerState.status === 'connected' || peerState.status === 'transferring'

  return (
    <div className="lan-shell" onDragOver={event => event.preventDefault()} onDrop={event => {
      event.preventDefault()
      if (canSend && event.dataTransfer.files.length) onSelectFiles(Array.from(event.dataTransfer.files))
    }}>
      <header className="timeline-topbar lan-topbar">
        <div className="timeline-heading">
          <button className="lan-back" type="button" onClick={onBack} aria-label="返回时间线">
            <BackIcon /><span>返回时间线</span>
          </button>
          <div>
            <h1>局域网快传</h1>
            {peerState.peer?.name && <p>{peerState.peer.name}</p>}
          </div>
        </div>
        <span className={`connection-badge connection-badge--${peerState.status}`} role="status">
          <span aria-hidden="true" />{connectionLabel(peerState, connectSecondsRemaining)}
          {peerState.status === 'failed' && <button className="batch-action" type="button" onClick={onReconnect}>重新连接</button>}
        </span>
      </header>

      <main className="lan-main">
        <section className="lan-section lan-receive" aria-labelledby="lan-receive-title">
          <div className="lan-section-heading">
            <div>
              <p className="eyebrow">接收位置</p>
              <h2 id="lan-receive-title">{directoryStatus === 'ready' ? directoryName || '已授权文件夹' : '浏览器默认下载'}</h2>
            </div>
            {directoryStatus === 'ready' && <button className="batch-action" type="button" onClick={onResetDirectory}>恢复默认下载</button>}
            {canChooseDirectory && directoryStatus !== 'loading' && (
              <button className="batch-action lan-folder" type="button" onClick={onChooseDirectory}
                aria-label={directoryActionLabel(directoryStatus)}>
                <FolderIcon />{directoryActionLabel(directoryStatus)}
              </button>
            )}
          </div>
          {(directoryStatus === 'denied' || directoryStatus === 'permission-required') &&
            <p className="lan-supporting">原文件夹暂时不可用，已切换到浏览器下载。</p>}
        </section>

        <section className="lan-section lan-send" aria-labelledby="lan-send-title">
          <div className="lan-section-heading">
            <div>
              <h2 id="lan-send-title">{canSend ? '拖入文件发送' : '发送文件'}</h2>
            </div>
            <label className={`lan-file-command ${canSend ? '' : 'lan-file-command--disabled'}`}>
              <UploadIcon />选择文件
              <input type="file" multiple disabled={!canSend} onChange={(event: ChangeEvent<HTMLInputElement>) => {
                const files = Array.from(event.target.files || [])
                event.target.value = ''
                if (files.length > 0) onSelectFiles(files)
              }} />
            </label>
          </div>
          <p className="lan-supporting">每批最多 20 个文件，单个上限 2 GiB。</p>
          {selectionError && <p className="lan-selection-error" role="alert">{selectionError}</p>}
        </section>

        <section className="lan-section lan-queue" aria-labelledby="lan-queue-title">
          <div className="lan-queue-summary">
            <h2 id="lan-queue-title">传输记录</h2>
            {peerState.items.length > 0 && <span>{completed}/{peerState.items.length} 已完成</span>}
          </div>
          {peerState.items.length === 0 ? (
            <div className="lan-empty">
              <TransferIcon />
              <p>{canSend ? '还没有传输记录' : '请在同一局域网内打开手机快传'}</p>
            </div>
          ) : (
            <div className="lan-transfer-list" aria-live="polite">
              {peerState.items.map((item) => (
                <div className={`lan-transfer-row lan-transfer-row--${item.status}`} key={item.id}>
                  <span className="lan-direction" aria-label={item.direction === 'sending' ? '发送' : '接收'}>
                    {item.direction === 'sending' ? <UploadIcon /> : <DownloadIcon />}
                  </span>
                  <div className="lan-file-detail">
                    <strong>{item.name}</strong>
                    <div className="lan-progress" role="progressbar" aria-label={`${item.name} 进度`}
                      aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(item.progress * 100)}>
                      <span style={{ width: `${Math.round(item.progress * 100)}%` }} />
                    </div>
                    <small>{formatBytes(item.size)} · {item.downloadUrl ? '已校验 · 未自动下载可手动保存' : fileStatusLabel(item.status, item.error)}</small>
                  </div>
                  <div className="lan-transfer-metrics">
                    <strong>{Math.round(item.progress * 100)}%</strong>
                    <span>{formatSpeed(item.speedBytesPerSecond)}</span>
                  </div>
                  {item.downloadUrl ? <a className="icon-button" href={item.downloadUrl} download={item.name} title="手动保存" aria-label={`手动保存 ${item.name}`}><DownloadIcon /></a>
                    : item.direction === 'sending' && (item.status === 'failed' || item.status === 'cancelled') ? (
                    <button className="icon-button" type="button" onClick={() => onRetry(item.id)} aria-label={`重试 ${item.name}`} title="重试">
                      <RetryIcon />
                    </button>
                  ) : <span className="lan-row-action-space" />}
                </div>
              ))}
            </div>
          )}
          {current && (
            <div className="lan-current-summary">
              <span>当前：{current.name}</span>
              <span>{formatBytes(current.transferredBytes)} / {formatBytes(current.size)} · {formatSpeed(current.speedBytesPerSecond)}</span>
              <button className="batch-action" type="button" onClick={onCancel} aria-label="取消当前传输">取消</button>
            </div>
          )}
        </section>
      </main>
    </div>
  )
}

function createDefaultPeer(standby: boolean) {
  return new LanPeer(new LanSignalingClient(undefined, undefined, 800, { kind: 'web', standby }))
}

function defaultChooseDirectory() {
  const picker = (window as Window & { showDirectoryPicker?: (options: { id: string, mode: 'readwrite' }) => Promise<DirectoryHandle> }).showDirectoryPicker
  if (!picker) return Promise.reject(new Error('DIRECTORY_PICKER_UNAVAILABLE'))
  return picker({ id: 'transdot-lan-receive', mode: 'readwrite' })
}

function directoryActionLabel(status: DirectoryStatus) {
  if (status === 'ready') return '更换文件夹'
  if (status === 'permission-required') return '重新授权接收文件夹'
  if (status === 'denied') return '选择其他接收文件夹'
  return '选择接收文件夹'
}

function connectionLabel(state: LanPeerState, seconds: number) {
  if (state.status === 'waiting') return '等待 Android 进入快传'
  if (state.status === 'connecting') return `正在建立局域网连接 · ${seconds} 秒`
  if (state.status === 'connected') return '局域网直连已建立'
  if (state.status === 'transferring') return '局域网直连 · 传输中'
  if (state.status === 'failed') return errorLabel(state.error)
  return '快传已关闭'
}

function fileStatusLabel(status: LanPeerState['items'][number]['status'], error?: string) {
  if (status === 'queued') return '等待传输'
  if (status === 'transferring') return '正在传输'
  if (status === 'completed') return '校验完成'
  if (status === 'cancelled') return '已取消'
  return errorLabel(error)
}

function errorLabel(error?: string) {
  const labels: Record<string, string> = {
    LAN_CONNECT_TIMEOUT: '8 秒内无法建立局域网直连',
    LAN_PEER_OFFLINE: 'Android 已离线',
    LAN_SESSION_BUSY: '另一组快传正在进行',
    LAN_TRANSFER_BUSY: '对方正在传输其他文件',
    LAN_TRANSFER_TIMEOUT: '传输超时，请重新连接',
    LAN_SIGNAL_DISCONNECTED: '连接中断，正在重连',
    LAN_NEGOTIATION_FAILED: '无法建立直连，请检查网络',
    LAN_SEND_FAILED: '发送失败，请重试',
    DESTINATION_SPACE_LOW: '临时空间不足，请选择接收文件夹',
    DESTINATION_WRITE_FAILED: '保存失败，请检查空间和权限',
    DESTINATION_TOO_SLOW: '写入积压，请选择本地文件夹后重试',
    FILE_HASH_MISMATCH: '文件校验失败',
    DESTINATION_UNAVAILABLE: '接收位置不可用',
    HASH_MISMATCH: '文件校验失败',
    FILE_TOO_LARGE: '文件超过 2 GB',
  }
  return error && labels[error] ? labels[error] : '直连不可用'
}

function selectionErrorMessage(error: unknown) {
  if (error instanceof Error && error.message === 'TOO_MANY_FILES') return '一次最多选择 20 个文件。'
  if (error instanceof Error && error.message === 'FILE_TOO_LARGE') return '单个文件不能超过 2 GB。'
  return '无法加入发送队列。'
}

function formatSpeed(bytesPerSecond: number) {
  if (!bytesPerSecond) return '0 B/s'
  if (bytesPerSecond >= 1024 * 1024) return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`
  if (bytesPerSecond >= 1024) return `${(bytesPerSecond / 1024).toFixed(1)} KB/s`
  return `${bytesPerSecond} B/s`
}

function formatBytes(bytes: number) {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

function BackIcon() { return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 18-6-6 6-6" /></svg> }
function FolderIcon() { return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7.5h7l2-2h9v13H3z" /></svg> }
function UploadIcon() { return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V4m-5 5 5-5 5 5M5 20h14" /></svg> }
function DownloadIcon() { return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v12m-5-5 5 5 5-5M5 20h14" /></svg> }
function TransferIcon() { return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h14m-4-4 4 4-4 4M20 16H6m4-4-4 4 4 4" /></svg> }
function RetryIcon() { return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7" /></svg> }
