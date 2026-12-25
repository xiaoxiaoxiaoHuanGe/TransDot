import { ThemeSwitch } from './ThemeSwitch'
import { prepareUpload } from './uploadBody'
import { ActionMenu, CopyButton, Glyph, SearchExcerpt } from './TimelineTools'
import { ChangeEvent, ClipboardEvent, DragEvent, FormEvent, Fragment, KeyboardEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { LanTransferView } from './lan/LanTransferView'
import { instanceHostLabel, pairingTransportGuidance, parseRetryAfterSeconds, unauthenticatedFlow } from './pairingPolicy'
import { RebindStatus, rebindScreenForStatus } from './rebindPolicy'
import { fileFingerprint, partitionRepeatedFiles } from './transferTools'
import { downloadFilesInBrowser } from './browserDownloads'
import {
  defaultBrowserDeviceName,
  applyDeviceDisplayName,
  defaultDeviceName,
  deviceNameStorageKey,
  isRevocationEvent,
  normalizeDeviceName,
  pairingFailureMessage,
  sourceDeviceLabel,
} from './deviceManagement'

type PairingStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'consumed'
type ScreenState = 'loading' | 'bootstrap' | 'pairing' | 'rebind' | 'paired' | 'rejected' | 'expired' | 'replaced' | 'insecure' | 'error'
type ConnectionState = 'connecting' | 'connected' | 'offline'

type PairingSession = {
  session_id: string
  pairing_code: string
  qr_payload: string
  expires_at: string
  poll_interval_seconds: number
  device_name?: string
}

type BootstrapSession = {
  session_id: string
  qr_payload: string
  instance_fingerprint: string
  expires_at: string
  poll_interval_seconds: number
}

type RebindSession = {
  session_id: string
  qr_payload: string
  expires_at: string
  poll_interval_seconds: number
}

type InstanceInfo = {
  instance_id: string
  instance_fingerprint: string
  initialized: boolean
  public_url: string
}

type AuthSession = {
  authenticated: boolean
  device_id: string
  device_type: 'windows_browser'
  display_name?: string
  authorization_mode?: 'temporary' | 'trusted'
  authorization_expires_at?: string | null
}

type TimelineMessage = {
  shared_history?: boolean
  revision?: number
  edited_at?: string
  id: string
  type: 'text' | 'image' | 'file'
  batch_id: string | null
  source_device_id: string
  source_device_type: 'android_master' | 'windows_browser'
  source_device_name?: string
  text_content: string | null
  created_at: string
  metadata_expires_at: string | null
  file?: FileAttachment
}

type FileAttachment = {
  id: string
  original_filename: string
  mime_type: string
  size_bytes: number
  status: 'uploading' | 'available' | 'expired' | 'failed' | 'deleted'
  expires_at: string | null
  expired_reason?: 'ttl' | 'capacity'
  download_url: string
  thumbnail_url?: string
}

type UploadTicket = {
  file_id: string
  upload_id: string
  filename: string
  mime_type: string
  size_bytes: number
  kind: 'image' | 'file'
  upload_url: string
  upload_format?: 'multipart'
  thumbnail_upload_url?: string
}

type UploadBatch = {
  id: string
  status: string
  total_bytes: number
  reserved_bytes: number
  expires_at: string
  uploads: UploadTicket[]
}

type PendingUpload = {
  id: string
  file: File
  ticket: UploadTicket
  progress: number
  status: 'preparing' | 'uploading' | 'failed' | 'complete'
  error?: string
}

type MessagePage = {
  messages: TimelineMessage[]
  next_before?: string
}

type RealtimeEnvelope = {
  event_id: string
  type: 'message.created' | 'message.deleted' | 'device.revoked' | 'device.replaced' | 'device.updated' | string
  timestamp: string
  data: unknown
}

type ErrorEnvelope = {
  error?: {
    code?: string
    message?: string
  }
}

class ApiError extends Error {
  status: number
  code?: string
  retryAfterSeconds?: number

  constructor(message: string, status: number, code?: string, retryAfterSeconds?: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.retryAfterSeconds = retryAfterSeconds
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    cache: 'no-store',
    credentials: 'same-origin',
    headers: {
      Accept: 'application/json',
      ...init?.headers,
    },
  })
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as ErrorEnvelope
    const retryAfterSeconds = response.status === httpStatusTooManyRequests
      ? parseRetryAfterSeconds(response.headers.get('Retry-After'))
      : undefined
    throw new ApiError(body.error?.message || `请求失败（HTTP ${response.status}）`, response.status, body.error?.code, retryAfterSeconds)
  }
  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

const httpStatusTooManyRequests = 429

function isAbort(error: unknown) {
  return error instanceof DOMException && error.name === 'AbortError'
}

function formatPairingCode(code: string) {
  return `${code.slice(0, 3)} ${code.slice(3)}`
}

function mergeMessages(current: TimelineMessage[], incoming: TimelineMessage[]) {
  const byID = new Map(current.map((message) => [message.id, message]))
  for (const message of incoming) byID.set(message.id, message)
  return Array.from(byID.values()).sort((left, right) => {
    const timeDifference = new Date(left.created_at).getTime() - new Date(right.created_at).getTime()
    return timeDifference || left.id.localeCompare(right.id)
  })
}

function isTimelineMessage(value: unknown): value is TimelineMessage {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<TimelineMessage>
  return typeof candidate.id === 'string'
    && typeof candidate.created_at === 'string'
    && (candidate.type === 'text' || candidate.type === 'image' || candidate.type === 'file')
}

function uploadBinary<T>(path: string, body: Blob, contentType: string, onProgress?: (progress: number) => void, format?: UploadTicket['upload_format']): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', path)
    xhr.responseType = 'json'
    xhr.withCredentials = true
    xhr.setRequestHeader('Accept', 'application/json')
    const payload = prepareUpload(body, contentType, format, (key, value) => xhr.setRequestHeader(key, value))
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(Math.round((event.loaded / event.total) * 100))
    }
    xhr.onerror = () => reject(new ApiError('网络连接中断。', 0, 'NETWORK_ERROR'))
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(xhr.response as T)
        return
      }
      const envelope = (xhr.response || {}) as ErrorEnvelope
      const fallback = xhr.status === 403 ? '上传被拒绝（403），请检查服务器的文件上传策略。' : `上传失败（HTTP ${xhr.status}）`
      reject(new ApiError(envelope.error?.message || fallback, xhr.status, envelope.error?.code))
    }
    xhr.send(payload)
  })
}

async function createThumbnail(file: File): Promise<Blob> {
  const bitmap = await createImageBitmap(file)
  try {
    const scale = Math.min(1, 720 / Math.max(bitmap.width, bitmap.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const context = canvas.getContext('2d')
    if (!context) throw new Error('当前浏览器无法生成图片缩略图。')
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    const thumbnail = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', .84))
    if (!thumbnail) throw new Error('图片缩略图生成失败。')
    return thumbnail
  } finally {
    bitmap.close()
  }
}

function uploadErrorMessage(error: unknown) {
  if (!(error instanceof ApiError)) return error instanceof Error ? error.message : '上传失败。'
  const localized: Record<string, string> = {
    FILE_TOO_LARGE: '单个文件不能超过 300 MB。',
    BATCH_TOO_LARGE: '单批文件不能超过 500 MB。',
    TOO_MANY_FILES: '一次最多选择 20 个文件。',
    INSUFFICIENT_STORAGE: '服务器文件池已满。已有文件会保留到期，请删除不需要的内容或联系管理员扩容。',
    UPLOAD_EXPIRED: '上传会话已过期，请重新选择文件。',
    UPLOAD_INCOMPLETE: '文件上传不完整，请重试。',
  }
  return error.code && localized[error.code] ? localized[error.code] : error.message
}

function isPreviewableImage(file: File) {
  return ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/bmp'].includes(file.type.toLowerCase())
}

function initialBrowserDeviceName() {
  try {
    const stored = window.localStorage.getItem(deviceNameStorageKey)
    if (stored) return normalizeDeviceName(stored)
  } catch {
    // Storage can be unavailable in private or locked-down contexts.
  }
  const browserNavigator = navigator as Navigator & {
    userAgentData?: { brands?: Array<{ brand: string }>, platform?: string }
  }
  return defaultBrowserDeviceName({ userAgent: browserNavigator.userAgent, userAgentData: browserNavigator.userAgentData })
}

function App() {
  const [screen, setScreen] = useState<ScreenState>('loading')
  const [session, setSession] = useState<PairingSession | null>(null)
  const [bootstrapSession, setBootstrapSession] = useState<BootstrapSession | null>(null)
  const [rebindSession, setRebindSession] = useState<RebindSession | null>(null)
  const [authSession, setAuthSession] = useState<AuthSession | null>(null)
  const [errorMessage, setErrorMessage] = useState('')
  const [retryAfterSeconds, setRetryAfterSeconds] = useState(0)
  const [retryAction, setRetryAction] = useState<'restore' | 'bootstrap' | 'pair' | 'rebind'>('restore')
  const [restoreAttempt, setRestoreAttempt] = useState(0)
  const [now, setNow] = useState(() => Date.now())
  const deviceName = useRef<string | null>(null)
  if (deviceName.current === null) deviceName.current = initialBrowserDeviceName()
  const creatingSessionRef = useRef(false)

  const createBootstrapSession = useCallback(async (signal?: AbortSignal) => {
    setRetryAction('bootstrap')
    if (creatingSessionRef.current) return
    const transportGuidance = pairingTransportGuidance(window.location)
    if (transportGuidance) { setErrorMessage(transportGuidance); setScreen('insecure'); return }
    creatingSessionRef.current = true
    setScreen('loading')
    setErrorMessage('')
    try {
      const created = await request<BootstrapSession>('/api/v1/bootstrap/sessions', { method: 'POST', signal })
      setBootstrapSession(created)
      setSession(null)
      setNow(Date.now())
      setScreen('bootstrap')
    } catch (error) {
      if (!isAbort(error)) {
        if (error instanceof ApiError && error.code === 'ALREADY_INITIALIZED') setRetryAction('pair')
        setRetryAfterSeconds(error instanceof ApiError && error.status === httpStatusTooManyRequests ? error.retryAfterSeconds ?? 120 : 0)
        setErrorMessage(error instanceof Error ? error.message : '无法创建手机绑定会话。'); setScreen('error')
      }
    } finally { creatingSessionRef.current = false }
  }, [])

  const createSession = useCallback(async (signal?: AbortSignal) => {
    setRetryAction('pair')
    if (creatingSessionRef.current) return
    const transportGuidance = pairingTransportGuidance(window.location)
    if (transportGuidance) {
      setSession(null)
      setAuthSession(null)
      setRetryAfterSeconds(0)
      setErrorMessage(transportGuidance)
      setScreen('insecure')
      return
    }

    creatingSessionRef.current = true
    setScreen('loading')
    setErrorMessage('')
    setRetryAfterSeconds(0)
    setAuthSession(null)
    try {
      const nextSession = await request<PairingSession>('/api/v1/pairing/sessions', {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ device_name: deviceName.current }),
      })
      setSession(nextSession)
      setNow(Date.now())
      setScreen('pairing')
    } catch (error) {
      if (isAbort(error)) return
      const capacityGuidance = error instanceof ApiError ? pairingFailureMessage(error.code) : undefined
      setErrorMessage(capacityGuidance || (error instanceof Error ? error.message : '无法创建配对会话。'))
      setRetryAfterSeconds(error instanceof ApiError && error.status === httpStatusTooManyRequests
        ? error.retryAfterSeconds ?? 120
        : 0)
      setScreen('error')
    } finally {
      creatingSessionRef.current = false
    }
  }, [])

  const renamePairingDevice = useCallback((value: string) => {
    const normalized = normalizeDeviceName(value)
    deviceName.current = normalized
    try {
      window.localStorage.setItem(deviceNameStorageKey, normalized)
    } catch {
      // The server remains the source of truth when local storage is unavailable.
    }
    setSession(null)
    void createSession()
  }, [createSession])

  const enterTimeline = useCallback(async (signal?: AbortSignal) => {
    const authenticated = await request<AuthSession>('/api/v1/auth/session', { signal })
    if (signal?.aborted) return
    setRetryAction('pair')
    setRetryAfterSeconds(0)
    setSession(null)
    setBootstrapSession(null)
    setAuthSession(authenticated)
    setScreen('paired')
  }, [])

  const createRebindSession = useCallback(async (signal?: AbortSignal) => {
    setRetryAction('rebind')
    if (creatingSessionRef.current) return
    const transportGuidance = pairingTransportGuidance(window.location)
    if (transportGuidance) { setErrorMessage(transportGuidance); setScreen('insecure'); return }
    creatingSessionRef.current = true
    setScreen('loading')
    setErrorMessage('')
    try {
      const created = await request<RebindSession>('/api/v1/rebind/sessions', { method: 'POST', signal })
      setRebindSession(created)
      setNow(Date.now())
      setScreen('rebind')
    } catch (error) {
      if (!isAbort(error)) { setErrorMessage(error instanceof Error ? error.message : '无法创建手机重绑定会话。'); setScreen('error') }
    } finally {
      creatingSessionRef.current = false
    }
  }, [])

  const handleInvalidSession = useCallback(() => {
    setRetryAction('pair')
    setRetryAfterSeconds(0)
    setAuthSession(null)
    setScreen('replaced')
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    enterTimeline(controller.signal).catch((error: unknown) => {
      if (controller.signal.aborted || isAbort(error)) return
      if (error instanceof ApiError && (error.code === 'DEVICE_REVOKED' || error.code === 'DEVICE_EXPIRED')) {
        handleInvalidSession()
        return
      }
      if (error instanceof ApiError && error.status === 401) {
        request<InstanceInfo>('/api/v1/instance/info', { signal: controller.signal })
          .then((info) => unauthenticatedFlow(info.initialized) === 'bootstrap'
            ? createBootstrapSession(controller.signal)
            : createSession(controller.signal))
          .catch((failure) => { if (!isAbort(failure)) { setErrorMessage(failure instanceof Error ? failure.message : '无法读取服务器状态。'); setScreen('error') } })
        return
      }
      setErrorMessage(error instanceof Error ? error.message : '无法检查浏览器状态。')
      setScreen('error')
    })
    return () => controller.abort()
  }, [restoreAttempt, createBootstrapSession, createSession, enterTimeline, handleInvalidSession])

  const restore = useCallback(() => {
    setScreen('loading')
    setRestoreAttempt(attempt => attempt + 1)
  }, [])

  useEffect(() => {
    if (screen !== 'error' || retryAction !== 'restore') return
    window.addEventListener('online', restore)
    return () => window.removeEventListener('online', restore)
  }, [screen, retryAction, restore])

  useEffect(() => {
    const pending = screen === 'pairing' ? session : screen === 'bootstrap' ? bootstrapSession : null
    if (!pending) return
    const controller = new AbortController()
    const interval = Math.max(1, pending.poll_interval_seconds || 2) * 1000
    const path = `/api/v1/${screen}/sessions/${encodeURIComponent(pending.session_id)}/status`
    let timer = 0
    let approved = false
    let interrupted = false

    const poll = async () => {
      // The approval response replaces the one-time pairing cookie. From that
      // point retry only the login check, never race a second poll against it.
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)])
      try {
        if (!approved) {
          // A dropped response body can still have set the login cookie and
          // cleared the pairing cookie. Check it before polling the QR again.
          if (interrupted) {
            try {
              await enterTimeline(signal)
              return
            } catch (error) {
              if (!(error instanceof ApiError && error.status === 401)) throw error
            }
          }
          const { status } = await request<{ status: PairingStatus }>(path, { signal })
          if (controller.signal.aborted) return
          interrupted = false
          if (status === 'rejected' || status === 'expired') {
            setScreen(status)
            return
          }
          approved = status === 'approved' || status === 'consumed'
        }
        if (approved) {
          await enterTimeline(signal)
          return
        }
      } catch (error) {
        if (controller.signal.aborted) return
        if (error instanceof ApiError && error.status < 500) {
          if (error.code === 'PAIRING_EXPIRED' || error.code === 'PAIRING_INVALID') {
            setScreen('expired')
          } else {
            setErrorMessage(pairingFailureMessage(error.code) || error.message)
            setScreen('error')
          }
          return
        }
        // Keep the original QR through transient network or server failures.
        interrupted = true
      }
      if (!controller.signal.aborted) timer = window.setTimeout(poll, interval)
    }

    void poll()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [enterTimeline, screen, session, bootstrapSession])

  useEffect(() => {
    if (screen !== 'rebind' || !rebindSession) return
    const controller = new AbortController()
    const poll = async () => {
      try {
        const result = await request<{ status: RebindStatus }>(`/api/v1/rebind/sessions/${encodeURIComponent(rebindSession.session_id)}/status`, { signal: controller.signal })
        const next = rebindScreenForStatus(result.status)
        if (next === 'paired') { setRebindSession(null); await enterTimeline(controller.signal) }
        else if (next === 'expired') setScreen('expired')
      } catch (error) {
        if (!isAbort(error)) { setErrorMessage(error instanceof Error ? error.message : '无法查询手机重绑定状态。'); setScreen('error') }
      }
    }
    const timer = window.setInterval(() => void poll(), Math.max(1, rebindSession.poll_interval_seconds) * 1000)
    void poll()
    return () => { controller.abort(); window.clearInterval(timer) }
  }, [enterTimeline, rebindSession, screen])

  useEffect(() => {
    if (screen !== 'pairing' && screen !== 'bootstrap' && screen !== 'rebind') return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [screen])

  useEffect(() => {
    if (retryAfterSeconds <= 0) return
    const timer = window.setInterval(() => {
      setRetryAfterSeconds((current) => Math.max(0, current - 1))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [retryAfterSeconds > 0])

  const secondsRemaining = useMemo(() => {
    const expiry = screen === 'bootstrap' ? bootstrapSession?.expires_at : screen === 'rebind' ? rebindSession?.expires_at : session?.expires_at
    if (!expiry) return 0
    return Math.max(0, Math.ceil((new Date(expiry).getTime() - now) / 1000))
  }, [bootstrapSession, now, rebindSession, screen, session])

  useEffect(() => {
    if ((screen === 'pairing' || screen === 'bootstrap' || screen === 'rebind') && secondsRemaining === 0) setScreen('expired')
  }, [screen, secondsRemaining])

  const retry = () => {
    if (retryAction === 'restore') restore()
    else if (retryAction === 'bootstrap') void createBootstrapSession()
    else if (retryAction === 'rebind') void createRebindSession()
    else void createSession()
  }

  if (screen === 'paired' && authSession) {
    return <TimelineApp key={authSession.device_id} authSession={authSession} onSessionInvalid={handleInvalidSession} onSessionChanged={setAuthSession} onRebindPhone={() => void createRebindSession()} />
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <Brand />
        <span className={`status-pill status-pill--${screen}`}>
          <span className="status-dot" aria-hidden="true" />
          {screen === 'bootstrap' ? '等待手机绑定'
            : screen === 'pairing' ? '等待手机确认'
            : screen === 'rebind' ? '等待手机重绑定'
            : screen === 'replaced' ? '等待重新授权'
              : screen === 'insecure' ? '需要 HTTPS'
                : '安全连接'}
        </span>
      </header>

      <main className="content">
        {screen === 'loading' && <LoadingState />}
        {screen === 'pairing' && session && (
          <PairingCard session={session} secondsRemaining={secondsRemaining} onRename={renamePairingDevice} />
        )}
        {screen === 'bootstrap' && bootstrapSession && (
          <BootstrapCard session={bootstrapSession} secondsRemaining={secondsRemaining} />
        )}
        {screen === 'rebind' && rebindSession && (
          <RebindCard
            session={rebindSession}
            secondsRemaining={secondsRemaining}
            onRefresh={() => void createRebindSession()}
            onCancel={() => { setRetryAction('pair'); setRebindSession(null); setScreen('paired') }}
          />
        )}
        {(screen === 'expired' || screen === 'rejected' || screen === 'replaced' || screen === 'insecure' || screen === 'error') && (
          <RetryState
            title={
              screen === 'expired' ? '配对码已过期'
                : screen === 'rejected' ? '手机已拒绝配对'
                  : screen === 'replaced' ? '这台设备的授权已失效'
                    : screen === 'insecure' ? '此地址无法安全配对'
                    : '暂时无法连接'
            }
            message={
              (screen === 'error' || screen === 'insecure') ? errorMessage
                : screen === 'replaced' ? '重新连接后，请用手机扫描新二维码并确认。'
                  : '生成新的二维码后，再用 Android Master 扫描确认。'
            }
            onRetry={retry}
            retryLabel={screen === 'replaced' ? '重新连接' : retryAction === 'restore' ? '重试连接' : '生成新的配对码'}
            retryAfterSeconds={screen === 'error' ? retryAfterSeconds : 0}
            retryAllowed={screen !== 'insecure'}
          />
        )}
      </main>

      <footer>
        <span>Private · Self-hosted</span>
        <ThemeSwitch />
      </footer>
    </div>
  )
}

type HistoryAccess = { device_id: string, allowed: boolean, status: string }

function TimelineApp({ authSession, onSessionInvalid, onSessionChanged, onRebindPhone }: {
  authSession: AuthSession
  onSessionInvalid: () => void
  onSessionChanged: (session: AuthSession) => void
  onRebindPhone: () => void
}) {
  const [editing, setEditing] = useState<TimelineMessage | null>(null)
  const savedDraft = useRef('')
  const [selecting, setSelecting] = useState(false)
  const [selectedIDs, setSelectedIDs] = useState<Set<string>>(new Set())
  const [history, setHistory] = useState<HistoryAccess | null>(null)
  const [historyBusy, setHistoryBusy] = useState(false)
  const [editSupported, setEditSupported] = useState(false)
  const [lanOpen, setLanOpen] = useState(false)
  const [lanDiscovery, setLanDiscovery] = useState(false)
  useEffect(() => {
    void request<{ capabilities?: string[] }>('/api/v1/instance/info').then((info) => {
      setEditSupported(info.capabilities?.includes('message_edit_v1') ?? false)
      setLanDiscovery(info.capabilities?.includes('lan_discovery_v1') ?? false)
    }).catch(() => {})
  }, [])
  const requestHistory = async () => {
    setHistoryBusy(true)
    try { setHistory(await request<HistoryAccess>('/api/v1/history/request', { method: 'POST' })) }
    catch (error) { setErrorMessage(error instanceof Error ? error.message : '申请失败，请重试') }
    finally { setHistoryBusy(false) }
  }
  const beginEdit = (message: TimelineMessage) => { if (!editing) savedDraft.current = draft; setEditing(message); setDraft(message.text_content || '') }
  const cancelEdit = () => { setEditing(null); setDraft(savedDraft.current) }
  const toggleSelection = (id: string) => setSelectedIDs((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next })
  const [messages, setMessages] = useState<TimelineMessage[]>([])
  const [nextBefore, setNextBefore] = useState('')
  const [draft, setDraft] = useState('')
  const [initialLoading, setInitialLoading] = useState(true)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [sending, setSending] = useState(false)
  const [connection, setConnection] = useState<ConnectionState>('connecting')
  const [errorMessage, setErrorMessage] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResults, setSearchResults] = useState<TimelineMessage[]>([])
  const [searching, setSearching] = useState(false)
  const [highlightedID, setHighlightedID] = useState('')
  const [deleteTargets, setDeleteTargets] = useState<TimelineMessage[]>([])
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [actionNotice, setActionNotice] = useState('')
  const [currentDeviceName, setCurrentDeviceName] = useState(authSession.display_name?.trim() || defaultDeviceName)
  const [deviceNameOpen, setDeviceNameOpen] = useState(false)
  const [deviceNameDraft, setDeviceNameDraft] = useState(authSession.display_name?.trim() || defaultDeviceName)
  const [savingDeviceName, setSavingDeviceName] = useState(false)
  const [inContext, setInContext] = useState(false)
  const [searched, setSearched] = useState(false)
  const [searchError, setSearchError] = useState('')
  const searchRevision = useRef(0)
  const searchToggle = useRef<HTMLButtonElement>(null)
  const composerInput = useRef<HTMLTextAreaElement>(null)
  const [pendingUploads, setPendingUploads] = useState<PendingUpload[]>([])
  const [pasteDuplicates, setPasteDuplicates] = useState<{ fresh: File[], repeated: File[] } | null>(null)
  const [downloadSelectionOpen, setDownloadSelectionOpen] = useState(false)
  const [selectedDownloadIDs, setSelectedDownloadIDs] = useState<Set<string>>(new Set())
  const [batchDownloading, setBatchDownloading] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [viewer, setViewer] = useState<{ images: TimelineMessage[], index: number } | null>(null)
  const [isAtBottom, setIsAtBottom] = useState(true)
  const [unreadCount, setUnreadCount] = useState(0)
  const [scrollRequest, setScrollRequest] = useState<{ id: number, behavior: ScrollBehavior } | null>(null)
  const timelineListRef = useRef<HTMLElement | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  const photoInputRef = useRef<HTMLInputElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const synchronizingRef = useRef(false)
  const bufferedEventsRef = useRef<RealtimeEnvelope[]>([])
  const isAtBottomRef = useRef(true)
  const knownMessageIDsRef = useRef<Set<string>>(new Set())
  const initialSyncCompleteRef = useRef(false)
  const scrollRequestIDRef = useRef(0)
  const uploadedFileFingerprintCountsRef = useRef<Map<string, number>>(new Map())
  const batchDownloadAbortRef = useRef<AbortController | null>(null)
  const accessEpoch = useRef(0)
  const historyAllowed = useRef<boolean | null>(null)
  const editingRef = useRef(editing)
  editingRef.current = editing

  const reconcileHistory = useCallback((access: HistoryAccess) => {
    setHistory(access)
    const changed = historyAllowed.current !== null && historyAllowed.current !== access.allowed
    historyAllowed.current = access.allowed
    if (!changed) return false
    accessEpoch.current += 1
    bufferedEventsRef.current = []
    knownMessageIDsRef.current = new Set()
    setMessages([]); setNextBefore(''); setSearchResults([]); setViewer(null)
    setDeleteTargets([]); setSelectedIDs(new Set()); setSelecting(false)
    setSelectedDownloadIDs(new Set()); setDownloadSelectionOpen(false)
    if (editingRef.current) { setDraft(savedDraft.current); setEditing(null) }
    return true
  }, [])

  useEffect(() => {
    setSelectedIDs((current) => new Set([...current].filter((id) => messages.some((message) => message.id === id))))
  }, [messages])

  // A gallery holds the initially opened batch, but its files and permissions
  // must follow the live timeline, including changes from another device.
  useLayoutEffect(() => {
    setViewer((current) => {
      if (!current) return null
      const byID = new Map(messages.map((item) => [item.id, item]))
      const updated = current.images.map((item) => byID.get(item.id))
      const images = updated.filter((item): item is TimelineMessage => item?.type === 'image')
      if (!images.length) return null
      const preceding = updated.slice(0, current.index).filter((item) => item?.type === 'image').length
      return { images, index: Math.min(preceding, images.length - 1) }
    })
  }, [messages])

  useEffect(() => {
    if (!actionNotice) return
    const timer = window.setTimeout(() => setActionNotice(''), 1_800)
    return () => window.clearTimeout(timer)
  }, [actionNotice])

  const requestScrollToBottom = useCallback((behavior: ScrollBehavior = 'smooth') => {
    isAtBottomRef.current = true
    setIsAtBottom(true)
    setUnreadCount(0)
    scrollRequestIDRef.current += 1
    setScrollRequest({ id: scrollRequestIDRef.current, behavior })
  }, [])

  useEffect(() => {
    if (!scrollRequest) return
    const container = timelineListRef.current
    if (container) {
      container.scrollTo({ top: container.scrollHeight, behavior: scrollRequest.behavior })
    } else {
      bottomRef.current?.scrollIntoView({ behavior: scrollRequest.behavior })
    }
  }, [scrollRequest])

  const handleTimelineScroll = useCallback(() => {
    const container = timelineListRef.current
    if (!container) return
    const atBottom = container.scrollHeight - container.scrollTop - container.clientHeight <= 56
    isAtBottomRef.current = atBottom
    setIsAtBottom(atBottom)
    if (atBottom) setUnreadCount(0)
  }, [])

  const active = useRef(true)
  useEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])

  const handleAuthError = useCallback((error: unknown) => {
    if (error instanceof ApiError && error.status === 401) {
      if (active.current) onSessionInvalid()
      return true
    }
    return false
  }, [onSessionInvalid])

  const temporary = authSession.authorization_mode === 'temporary'
  const expiresAt = Date.parse(authSession.authorization_expires_at ?? '')
  useEffect(() => {
    if (!temporary) return
    // The server enforces expiry. Also dismiss cached content when offline.
    const delay = expiresAt - Date.now()
    if (!Number.isFinite(delay) || delay <= 0) {
      onSessionInvalid()
      return
    }
    const timer = window.setTimeout(onSessionInvalid, delay)
    const checkExpiry = () => { if (Date.now() >= expiresAt) onSessionInvalid() }
    window.addEventListener('pageshow', checkExpiry)
    document.addEventListener('visibilitychange', checkExpiry)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('pageshow', checkExpiry)
      document.removeEventListener('visibilitychange', checkExpiry)
    }
  }, [temporary, expiresAt, onSessionInvalid])

  const acceptCreatedMessage = useCallback((createdMessage: TimelineMessage) => {
    if (knownMessageIDsRef.current.has(createdMessage.id)) return
    knownMessageIDsRef.current.add(createdMessage.id)
    setMessages((current) => mergeMessages(current, [createdMessage]))
    if (createdMessage.source_device_id === authSession.device_id || isAtBottomRef.current) {
      requestScrollToBottom()
    } else {
      setUnreadCount((current) => current + 1)
    }
  }, [authSession.device_id, requestScrollToBottom])

  const applyRealtimeEvent = useCallback((event: RealtimeEnvelope) => {
    if (event.type === 'message.created' && isTimelineMessage(event.data)) {
      acceptCreatedMessage(event.data)
    } else if (event.type === 'message.shared' && isTimelineMessage(event.data)) {
      const shared = event.data
      knownMessageIDsRef.current.add(shared.id)
      setMessages(current => mergeMessages(current, [shared]))
    } else if (event.type === 'message.updated' && isTimelineMessage(event.data)) {
      const changed = event.data
      setMessages((current) => current.map((message) => message.id === changed.id ? { ...changed, shared_history: message.shared_history } : message))
      setSearchResults([])
    } else if (event.type === 'history.changed') {
      const access = event.data as HistoryAccess
      if (access.device_id === authSession.device_id) {
        if (reconcileHistory(access)) {
          const epoch = accessEpoch.current
          void request<MessagePage>('/api/v1/messages?limit=50').then((page) => {
            if (epoch !== accessEpoch.current) return
            knownMessageIDsRef.current = new Set(page.messages.map((message) => message.id))
            setMessages(page.messages); setNextBefore(page.next_before || '')
          }).catch(() => setErrorMessage('历史权限已变化，请重新加载时间线'))
        }
      }
    } else if (event.type === 'message.deleted') {
      const messageID = (event.data as { message_id?: unknown })?.message_id
      if (typeof messageID === 'string') {
        setMessages((current) => current.filter((message) => message.id !== messageID))
        setSearchResults((current) => current.filter((message) => message.id !== messageID))
        setDeleteTargets((current) => current.filter((message) => message.id !== messageID))
        setSelectedIDs((current) => { const next = new Set(current); next.delete(messageID); return next })
        if (editingRef.current?.id === messageID) {
          setEditing(null)
          setErrorMessage('编辑的消息已删除，输入内容已保留。')
        }
      }
    } else if (event.type === 'file.expired') {
      const messageID = (event.data as { message_id?: unknown })?.message_id
      if (typeof messageID === 'string') {
        const expire = (values: TimelineMessage[]) => values.map((message) => message.id === messageID && message.file
          ? { ...message, file: { ...message.file, status: 'expired' as const } }
          : message)
        setMessages(expire)
        setSearchResults(expire)
      }
    } else if (isRevocationEvent(event.type, event.data, authSession.device_id)) {
      onSessionInvalid()
    } else if (event.type === 'device.updated') {
      const update = event.data as { id?: unknown, display_name?: unknown }
      if (typeof update.id === 'string' && typeof update.display_name === 'string') {
        setMessages((current) => applyDeviceDisplayName(current, update.id as string, update.display_name as string))
        setSearchResults((current) => applyDeviceDisplayName(current, update.id as string, update.display_name as string))
      }
      if (update.id === authSession.device_id && typeof update.display_name === 'string') {
        setCurrentDeviceName(update.display_name)
        setDeviceNameDraft(update.display_name)
      }
    }
  }, [acceptCreatedMessage, authSession.device_id, onSessionInvalid, reconcileHistory])

  const loadLatest = useCallback(async (signal?: AbortSignal) => {
    synchronizingRef.current = true
    bufferedEventsRef.current = []
    try {
      await request<HistoryAccess>('/api/v1/history', { signal }).then(reconcileHistory).catch(error => {
        if (error instanceof ApiError && error.status === 401) throw error
      })
      if (signal?.aborted) return
      const epoch = accessEpoch.current
      const page = await request<MessagePage>('/api/v1/messages?limit=50', { signal })
      if (epoch !== accessEpoch.current || signal?.aborted) return
      const firstSync = !initialSyncCompleteRef.current
      const newMessages = page.messages.filter((message) => !knownMessageIDsRef.current.has(message.id))
      knownMessageIDsRef.current = new Set(page.messages.map((message) => message.id))
      setMessages(page.messages)
      setInContext(false)
      setNextBefore(page.next_before || '')
      setErrorMessage('')
      initialSyncCompleteRef.current = true
      if (firstSync) {
        requestScrollToBottom('auto')
      } else if (newMessages.some((message) => message.source_device_id === authSession.device_id) || (newMessages.length > 0 && isAtBottomRef.current)) {
        requestScrollToBottom()
      } else {
        const incomingCount = newMessages.filter((message) => message.source_device_id !== authSession.device_id).length
        if (incomingCount > 0) setUnreadCount((current) => current + incomingCount)
      }
    } catch (error) {
      if (signal?.aborted || isAbort(error) || handleAuthError(error)) return
      setErrorMessage(error instanceof Error ? error.message : '无法加载时间线。')
    } finally {
      synchronizingRef.current = false
      if (signal?.aborted) return
      setInitialLoading(false)
      const buffered = bufferedEventsRef.current
      bufferedEventsRef.current = []
      const epoch = accessEpoch.current
      for (const event of buffered) { applyRealtimeEvent(event); if (epoch !== accessEpoch.current) break }
    }
  }, [applyRealtimeEvent, authSession.device_id, handleAuthError, requestScrollToBottom, reconcileHistory])

  useEffect(() => {
    const controller = new AbortController()
    let disposed = false
    let socket: WebSocket | null = null
    let retryTimer = 0
    let retryAttempt = 0
    let refreshQueued = false

    // Always reconcile after subscribing. The first snapshot may have been
    // taken before the socket was live, even when it is still downloading.
    const refresh = async () => {
      if (synchronizingRef.current) {
        refreshQueued = true
        return
      }
      do {
        refreshQueued = false
        await loadLatest(controller.signal)
      } while (!disposed && refreshQueued)
    }

    const scheduleReconnect = () => {
      if (disposed) return
      setConnection('offline')
      const delay = Math.min(10_000, 800 * 2 ** retryAttempt++)
      retryTimer = window.setTimeout(reconnect, delay)
    }

    const reconnect = async () => {
      if (disposed || socket) return
      window.clearTimeout(retryTimer)
      retryTimer = 0
      // An offline device misses the revocation event. A failed WebSocket
      // handshake alone cannot distinguish a 401 from an ordinary outage.
      try {
        const session = await request<AuthSession>('/api/v1/auth/session', {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
        })
        if (disposed) return
        if (session.device_id !== authSession.device_id) {
          onSessionChanged(session)
          return
        }
        connect()
      } catch (error) {
        if (!disposed && !handleAuthError(error)) scheduleReconnect()
      }
    }
    const resume = () => { if (retryTimer) void reconnect() }

    const connect = () => {
      if (disposed) return
      setConnection('connecting')
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      socket = new WebSocket(`${protocol}//${window.location.host}/ws`)
      socket.onopen = () => {
        if (disposed) return
        retryAttempt = 0
        setConnection('connected')
        void refresh()
      }
      socket.onmessage = (messageEvent) => {
        if (disposed) return
        try {
          const event = JSON.parse(String(messageEvent.data)) as RealtimeEnvelope
          if (isRevocationEvent(event.type, event.data, authSession.device_id)) {
            disposed = true
            controller.abort()
            socket?.close()
            applyRealtimeEvent(event)
          } else if (synchronizingRef.current) {
            bufferedEventsRef.current.push(event)
          } else {
            applyRealtimeEvent(event)
          }
        } catch {
          // Unknown events are ignored; REST reconciliation remains authoritative.
        }
      }
      socket.onerror = () => setConnection('offline')
      socket.onclose = () => {
        socket = null
        scheduleReconnect()
      }
    }

    void refresh()
    connect()
    window.addEventListener('online', resume)
    window.addEventListener('pageshow', resume)
    return () => {
      disposed = true
      controller.abort()
      window.removeEventListener('online', resume)
      window.removeEventListener('pageshow', resume)
      window.clearTimeout(retryTimer)
      socket?.close()
    }
  }, [applyRealtimeEvent, loadLatest, handleAuthError, authSession.device_id, onSessionChanged])

  const loadOlder = async () => {
    if (!nextBefore || loadingOlder) return
    setLoadingOlder(true)
    const epoch = accessEpoch.current
    try {
      const page = await request<MessagePage>(`/api/v1/messages?limit=50&before=${encodeURIComponent(nextBefore)}`)
      if (epoch !== accessEpoch.current) return
      page.messages.forEach((message) => knownMessageIDsRef.current.add(message.id))
      setMessages((current) => mergeMessages(page.messages, current))
      setNextBefore(page.next_before || '')
    } catch (error) {
      if (!handleAuthError(error)) setErrorMessage(error instanceof Error ? error.message : '无法加载更早消息。')
    } finally {
      setLoadingOlder(false)
    }
  }

  const sendMessage = async () => {
    const byteLength = new TextEncoder().encode(draft).length
    if (!draft.trim() || sending || byteLength > 100 * 1024) return
    const epoch = accessEpoch.current
    setSending(true)
    if (!editing) setDraft('')
    setErrorMessage('')
    try {
      const created = await request<TimelineMessage>(editing ? `/api/v1/messages/${encodeURIComponent(editing.id)}` : '/api/v1/messages/text', {
        method: editing ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(editing ? { text: draft, revision: editing.revision ?? 0 } : { text: draft }),
      })
      if (epoch !== accessEpoch.current) return
      if (editing) {
        setMessages((current) => current.map((message) => message.id === created.id ? created : message))
        setSearchResults([])
        setEditing(null)
        setDraft(savedDraft.current)
      } else {
        acceptCreatedMessage(created)
      }
    } catch (error) {
      if (!handleAuthError(error)) {
        const reason = error instanceof Error ? error.message : '发送失败。'
        if (!editing) {
          const restore = (next: string) => next ? `${draft}\n${next}` : draft
          if (editingRef.current) savedDraft.current = restore(savedDraft.current)
          else setDraft(restore)
          setErrorMessage(`${reason} 未发送的文字已放回草稿，请检查后重试。`)
        } else {
          setErrorMessage(reason)
        }
        if (editing && error instanceof ApiError && error.code === 'MESSAGE_CONFLICT') {
          void request<{ messages: TimelineMessage[] }>(`/api/v1/messages/${encodeURIComponent(editing.id)}/context`)
            .then((response) => { if (epoch === accessEpoch.current) setMessages((current) => mergeMessages(current, response.messages)) })
            .catch(() => {})
        }
      }
    } finally {
      setSending(false)
    }
  }

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void sendMessage()
    }
  }

  const confirmDelete = async () => {
    if (deleteTargets.length === 0 || deleting) return
    setDeleting(true)
    setDeleteError('')
    const targets = [...deleteTargets]
    const epoch = accessEpoch.current
    try {
      const results: PromiseSettledResult<void>[] = []
      for (let offset = 0; offset < targets.length; offset += 4) {
        results.push(...await Promise.allSettled(targets.slice(offset, offset + 4).map((target) =>
          request<void>(`/api/v1/messages/${encodeURIComponent(target.id)}`, { method: 'DELETE' }),
        )))
      }
      if (epoch !== accessEpoch.current) return
      const deletedIDs = new Set(targets.filter((_, index) => results[index].status === 'fulfilled').map((target) => target.id))
      const failedTargets = targets.filter((_, index) => results[index].status === 'rejected')
      if (deletedIDs.size > 0) {
        setMessages((current) => current.filter((message) => !deletedIDs.has(message.id)))
        setSearchResults((current) => current.filter((message) => !deletedIDs.has(message.id)))
        setSelectedIDs((current) => new Set([...current].filter((id) => !deletedIDs.has(id))))
      }
      if (failedTargets.length === 0) {
        setDeleteTargets([])
        if (!viewer) {
          setSelectedIDs(new Set())
          setSelecting(false)
        }
        setActionNotice(targets.length > 1 ? `已删除 ${targets.length} 条消息` : '消息已删除')
      } else {
        const firstFailure = results.find((result) => result.status === 'rejected')
        const reason = firstFailure?.status === 'rejected' ? firstFailure.reason : null
        if (!handleAuthError(reason)) {
          setDeleteTargets((current) => current.filter((target) => failedTargets.some((failed) => failed.id === target.id)))
          setDeleteError(reason instanceof Error ? reason.message : '部分消息删除失败，请重试。')
        }
      }
    } finally {
      setDeleting(false)
    }
  }

  const copyMessages = async (targets: TimelineMessage[]) => {
    const value = targets
      .map((message) => message.type === 'text' ? message.text_content || '' : message.file?.original_filename)
      .filter((item): item is string => Boolean(item))
      .join('\n')
    if (!value) return false
    try {
      await copyTextToClipboard(value)
      setActionNotice(targets[0].type === 'text' ? '已复制' : targets.length > 1 ? `已复制 ${targets.length} 个文件名` : '已复制文件名')
      return true
    } catch {
      setErrorMessage('复制失败，请检查浏览器剪贴板权限。')
      return false
    }
  }

  const submitSearch = async (event: FormEvent) => {
    event.preventDefault()
    if (!searchQuery.trim() || searching) return
    const epoch = accessEpoch.current
    const revision = ++searchRevision.current
    setSearching(true)
    setSearchError('')
    try {
      const response = await request<{ results: TimelineMessage[] }>(`/api/v1/search?q=${encodeURIComponent(searchQuery)}`)
      if (epoch !== accessEpoch.current || revision !== searchRevision.current) return
      setSearchResults(response.results)
      setSearched(true)
    } catch (error) {
      if (!handleAuthError(error) && revision === searchRevision.current) setSearchError(error instanceof Error ? error.message : '搜索失败。')
    } finally {
      if (revision === searchRevision.current) setSearching(false)
    }
  }

  const locateSearchResult = async (messageID: string) => {
    const epoch = accessEpoch.current
    try {
      const response = await request<{ target_message_id: string, messages: TimelineMessage[] }>(
        `/api/v1/messages/${encodeURIComponent(messageID)}/context`,
      )
      if (epoch !== accessEpoch.current) return
      knownMessageIDsRef.current = new Set(response.messages.map((message) => message.id))
      setMessages(response.messages)
      setInContext(true)
      setNextBefore('')
      setHighlightedID(response.target_message_id)
      setSearchOpen(false)
    } catch (error) {
      if (!handleAuthError(error)) setSearchError(error instanceof Error ? error.message : '无法定位消息。')
    }
  }

  useEffect(() => {
    if (!highlightedID) return
    const timer = window.setTimeout(() => {
      document.getElementById(`message-${highlightedID}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }, 80)
    const clearTimer = window.setTimeout(() => setHighlightedID(''), 2800)
    return () => {
      window.clearTimeout(timer)
      window.clearTimeout(clearTimer)
    }
  }, [highlightedID])

  const draftBytes = new TextEncoder().encode(draft).length

  const saveDeviceName = async (event: FormEvent) => {
    event.preventDefault()
    if (savingDeviceName) return
    let normalized: string
    try {
      normalized = normalizeDeviceName(deviceNameDraft)
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : '设备名称无效。')
      return
    }
    setSavingDeviceName(true)
    try {
      const updated = await request<{ display_name: string }>('/api/v1/devices/self', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ display_name: normalized }),
      })
      setCurrentDeviceName(updated.display_name)
      setDeviceNameDraft(updated.display_name)
      try { window.localStorage.setItem(deviceNameStorageKey, updated.display_name) } catch { /* optional cache */ }
      setDeviceNameOpen(false)
      setActionNotice('本设备名称已更新')
    } catch (error) {
      if (!handleAuthError(error)) setErrorMessage(error instanceof Error ? error.message : '无法修改设备名称。')
    } finally {
      setSavingDeviceName(false)
    }
  }

  const updatePending = useCallback((id: string, update: Partial<PendingUpload>) => {
    setPendingUploads((current) => current.map((item) => item.id === id ? { ...item, ...update } : item))
  }, [])

  const registerFileFingerprint = useCallback((file: File) => {
    const fingerprint = fileFingerprint(file)
    const counts = uploadedFileFingerprintCountsRef.current
    counts.set(fingerprint, (counts.get(fingerprint) || 0) + 1)
  }, [])

  const unregisterFileFingerprint = useCallback((file: File) => {
    const fingerprint = fileFingerprint(file)
    const counts = uploadedFileFingerprintCountsRef.current
    const nextCount = (counts.get(fingerprint) || 0) - 1
    if (nextCount <= 0) counts.delete(fingerprint)
    else counts.set(fingerprint, nextCount)
  }, [])

  const performUpload = useCallback(async (pending: PendingUpload) => {
    if (pending.status === 'failed') registerFileFingerprint(pending.file)
    updatePending(pending.id, { status: 'preparing', progress: 0, error: undefined })
    try {
      if (pending.ticket.kind === 'image' && pending.ticket.thumbnail_upload_url) {
        const thumbnail = await createThumbnail(pending.file)
        await uploadBinary<void>(pending.ticket.thumbnail_upload_url, thumbnail, 'image/jpeg')
      }
      updatePending(pending.id, { status: 'uploading' })
      const created = await uploadBinary<TimelineMessage>(
        pending.ticket.upload_url,
        pending.file,
        pending.file.type || 'application/octet-stream',
        (progress) => updatePending(pending.id, { progress }),
        pending.ticket.upload_format,
      )
      acceptCreatedMessage(created)
      updatePending(pending.id, { status: 'complete', progress: 100 })
      window.setTimeout(() => setPendingUploads((current) => current.filter((item) => item.id !== pending.id)), 650)
    } catch (error) {
      unregisterFileFingerprint(pending.file)
      if (handleAuthError(error)) return
      updatePending(pending.id, { status: 'failed', error: uploadErrorMessage(error) })
    }
  }, [acceptCreatedMessage, handleAuthError, registerFileFingerprint, unregisterFileFingerprint, updatePending])

  const uploadSelectedFiles = useCallback(async (selected: File[]) => {
    const files = selected.filter((file) => file.size >= 0).slice(0, 21)
    if (files.length === 0) return
    if (files.length > 20) {
      setErrorMessage('一次最多选择 20 个文件。')
      return
    }
    if (files.some((file) => file.size > 300 * 1024 * 1024)) {
      setErrorMessage('单个文件不能超过 300 MB。')
      return
    }
    if (files.reduce((total, file) => total + file.size, 0) > 500 * 1024 * 1024) {
      setErrorMessage('单批文件不能超过 500 MB。')
      return
    }
    setErrorMessage('')
    files.forEach(registerFileFingerprint)
    try {
      const batch = await request<UploadBatch>('/api/v1/upload-batches', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          items: files.map((file) => ({
            filename: file.name,
            mime_type: file.type || 'application/octet-stream',
            size_bytes: file.size,
            kind: isPreviewableImage(file) ? 'image' : 'file',
          })),
        }),
      })
      const pending = batch.uploads.map((ticket, index): PendingUpload => ({
        id: ticket.upload_id, file: files[index], ticket, progress: 0, status: 'preparing',
      }))
      setPendingUploads((current) => [...current, ...pending])
      for (const item of pending) await performUpload(item)
    } catch (error) {
      files.forEach(unregisterFileFingerprint)
      if (!handleAuthError(error)) setErrorMessage(uploadErrorMessage(error))
    }
  }, [handleAuthError, performUpload, registerFileFingerprint, unregisterFileFingerprint])

  const handleFileInput = (event: ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(event.target.files || [])
    event.target.value = ''
    void uploadSelectedFiles(selected)
  }

  const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    const itemFiles = Array.from(event.clipboardData.items)
      .filter((item) => item.kind === 'file')
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null)
    const candidates = itemFiles.length > 0 ? itemFiles : Array.from(event.clipboardData.files)
    const partition = partitionRepeatedFiles(candidates, new Set(uploadedFileFingerprintCountsRef.current.keys()))
    if (partition.fresh.length === 0 && partition.repeated.length === 0) return
    event.preventDefault()
    if (partition.repeated.length > 0) {
      setPasteDuplicates(partition)
      return
    }
    void uploadSelectedFiles(partition.fresh)
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDragging(false)
    const files = Array.from(event.dataTransfer.files)
    if (files.length > 0) void uploadSelectedFiles(files)
  }

  const downloadableMessages = useMemo(
    () => messages.filter((message) => message.file?.status === 'available'),
    [messages],
  )

  useEffect(() => {
    const availableIDs = new Set(downloadableMessages.map((message) => message.id))
    setSelectedDownloadIDs((current) => {
      const retained = new Set(Array.from(current).filter((id) => availableIDs.has(id)))
      return retained.size === current.size ? current : retained
    })
  }, [downloadableMessages])

  const toggleDownloadSelection = useCallback((messageIDs: string[]) => {
    setSelectedDownloadIDs((current) => {
      const next = new Set(current)
      const shouldSelect = messageIDs.some((id) => !next.has(id))
      messageIDs.forEach((id) => shouldSelect ? next.add(id) : next.delete(id))
      return next
    })
  }, [])

  const closeDownloadSelection = useCallback(() => {
    if (batchDownloading) return
    setDownloadSelectionOpen(false)
    setSelectedDownloadIDs(new Set())
  }, [batchDownloading])

  const startBatchDownload = useCallback(async () => {
    const urls = downloadableMessages.flatMap(({ id, file }) =>
      selectedDownloadIDs.has(id) && file?.download_url ? [file.download_url] : [],
    )
    if (urls.length === 0 || batchDownloadAbortRef.current) return
    const controller = new AbortController()
    batchDownloadAbortRef.current = controller
    setBatchDownloading(true)
    setActionNotice('')
    try {
      const started = await downloadFilesInBrowser(urls, controller.signal)
      setActionNotice(controller.signal.aborted
        ? `已停止发起下载，已提交 ${started} 个文件。`
        : `已发起 ${started} 个下载。若浏览器询问，请允许下载多个文件。`)
      setDownloadSelectionOpen(false)
      setSelectedDownloadIDs(new Set())
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : '无法发起批量下载。')
    } finally {
      batchDownloadAbortRef.current = null
      setBatchDownloading(false)
    }
  }, [downloadableMessages, selectedDownloadIDs])

  const groupedMessages = useMemo(() => groupTimelineMessages(messages), [messages])

  useLayoutEffect(() => {
    const input = composerInput.current
    if (!input) return
    input.style.height = 'auto'
    input.style.height = input.scrollHeight + 'px'
  }, [draft, lanOpen])

  useEffect(() => {
    if (lanOpen || viewer || deleteTargets.length || pasteDuplicates || deviceNameOpen) return
    const handleKey = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing) return
      if (event.key === 'Escape' && searchOpen) {
        setSearchOpen(false)
        searchToggle.current?.focus()
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && !selecting && !downloadSelectionOpen) {
        event.preventDefault()
        setSearchOpen(true)
      }
    }
    document.addEventListener('keydown', handleKey)
    return () => document.removeEventListener('keydown', handleKey)
  }, [lanOpen, viewer, deleteTargets, pasteDuplicates, deviceNameOpen, searchOpen, selecting, downloadSelectionOpen])

  const confirming = deleteTargets.length > 0
  useEffect(() => {
    if (!confirming) { setDeleteError(''); return }
    const cancel = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing && !deleting) setDeleteTargets([])
    }
    window.addEventListener('keydown', cancel)
    return () => window.removeEventListener('keydown', cancel)
  }, [confirming, deleting])

  return (<>
    <LanTransferView visible={lanOpen} standbyEnabled={lanDiscovery && authSession.authorization_mode === 'trusted'}
      temporary={temporary} onOpen={() => setLanOpen(true)} onBack={() => setLanOpen(false)} />
    <div
      className="timeline-shell"
      inert={!!viewer || confirming}
      style={lanOpen ? { display: 'none' } : undefined}
      onPaste={handlePaste}
      onDragEnter={(event) => { event.preventDefault(); setDragging(true) }}
      onDragOver={(event) => event.preventDefault()}
      onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false) }}
      onDrop={handleDrop}
    >
      <header className={`timeline-topbar${selecting || downloadSelectionOpen ? ' is-selecting' : ''}`}>
        <Brand connection={connection} />
        {temporary && <span className="temporary-access">临时授权 · {new Date(expiresAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })} 到期</span>}
        <div className="timeline-actions">
          {selecting ? <>
            <button className="batch-action" type="button" disabled={!messages.length} title="仅选择当前已加载的消息" onClick={() => setSelectedIDs(selectedIDs.size === messages.length ? new Set() : new Set(messages.map((message) => message.id)))}>{selectedIDs.size && selectedIDs.size === messages.length ? '取消全选' : '全选已加载'}</button>
            <span className="selection-count">已选 {selectedIDs.size}</span>
            <button className="batch-action" disabled={!selectedIDs.size || deleting || messages.some(m => selectedIDs.has(m.id) && m.shared_history)} onClick={() => setDeleteTargets(messages.filter((message) => selectedIDs.has(message.id)))}>删除</button>
            <button className="batch-action" onClick={() => { setSelecting(false); setSelectedIDs(new Set()) }}>退出</button>
          </> : downloadSelectionOpen ? (
            <>
              <button
                className="batch-action"
                type="button"
                disabled={batchDownloading || downloadableMessages.length === 0}
                onClick={() => setSelectedDownloadIDs((current) => current.size === downloadableMessages.length
                  ? new Set()
                  : new Set(downloadableMessages.map((message) => message.id)))}
              >
                {selectedDownloadIDs.size === downloadableMessages.length && downloadableMessages.length > 0 ? '取消全选' : '全选'}
              </button>
              <span className="selection-count">已选 {selectedDownloadIDs.size}</span>
              <button className="batch-action batch-action--primary" type="button" disabled={selectedDownloadIDs.size === 0 || batchDownloading} onClick={() => void startBatchDownload()}>
                {batchDownloading ? '正在发起…' : '下载所选文件'}
              </button>
              <button className="batch-action" type="button" onClick={batchDownloading ? () => batchDownloadAbortRef.current?.abort() : closeDownloadSelection}>
                {batchDownloading ? '停止后续下载' : '退出'}
              </button>
            </>
          ) : (
            <>
              <button ref={searchToggle} className="search-command" type="button" onClick={() => setSearchOpen(true)} aria-label="搜索消息" title="搜索消息 (Ctrl+K)" aria-keyshortcuts="Control+k Meta+k">
                <SearchIcon /><span>搜索消息</span><kbd>Ctrl K</kbd>
              </button>
              <button className="lan-mode-command" type="button" onClick={() => setLanOpen(true)} aria-label="局域网快传" title="局域网快传">
                <LanTransferIcon /><span>局域网快传</span>
              </button>
              <ActionMenu label="更多操作">
                <button type="button" title={currentDeviceName} onClick={() => setDeviceNameOpen(true)}><Glyph name="device" /><span>{currentDeviceName}</span><Glyph name="edit" /></button>
                <div className="theme-row">外观<ThemeSwitch /></div>
                <hr />
                <button type="button" onClick={() => setSelecting(true)}><Glyph name="select" />选择消息</button>
                <button type="button" disabled={!downloadableMessages.length} onClick={() => setDownloadSelectionOpen(true)}><Glyph name="download" />批量下载</button>
                {!temporary && <button type="button" onClick={onRebindPhone}><Glyph name="phone" />重新绑定手机</button>}
              </ActionMenu>
            </>
          )}
        </div>
      </header>

      <main className="timeline-main">
        <section ref={timelineListRef} className="timeline-list" aria-live="polite" onScroll={handleTimelineScroll}>
          {!temporary && history && !history.allowed && <div className="history-notice" role="status"><span>{history.status === 'pending' ? '已向手机申请，等待同意' : history.status === 'rejected' ? '手机已拒绝申请，更早的消息需重新授权' : '更早的消息需经手机授权'}</span><button className="batch-action" disabled={historyBusy || history.status === 'pending'} onClick={() => void requestHistory()}>申请查看历史</button></div>}
          {nextBefore && (
            <button className="load-older" type="button" onClick={() => void loadOlder()} disabled={loadingOlder}>
              {loadingOlder ? '正在加载…' : '加载更早消息'}
            </button>
          )}
          {initialLoading ? (
            <div className="timeline-placeholder"><span className="spinner" /><p>正在同步时间线</p></div>
          ) : messages.length === 0 && pendingUploads.length === 0 ? (
            <div className="timeline-placeholder timeline-placeholder--empty">
              <span className="empty-mark"><Glyph name="chat" /></span>
              <h2>发送第一条消息</h2>
              <p>在下方输入文字，或将图片和文件拖到这里。</p>
            </div>
          ) : (
            <div className="message-stack">
              {groupedMessages.map((group, index) => {
                const message = group.messages[0]
                const own = message.source_device_id === authSession.device_id
                const date = new Date(message.created_at)
                const startsDay = !index || date.toDateString() !== new Date(groupedMessages[index - 1].messages[0].created_at).toDateString()
                return (
                  <Fragment key={group.key}>
                  {startsDay && <div className="day-divider"><time dateTime={message.created_at}>{dayLabel(date)}</time></div>}
                  <article
                    id={`message-${group.messages.find(item => highlightedID === item.id)?.id ?? message.id}`}
                    className={`message-row ${message.type === 'text' ? 'message-row--text' : ''} ${group.kind === 'images' ? 'message-row--images' : ''} ${own ? 'message-row--own' : ''} ${group.messages.some((item) => highlightedID === item.id) ? 'message-row--highlighted' : ''}`}
                  >
                    <div className="message-meta">
                      <Glyph name={message.source_device_type === 'android_master' ? 'phone' : 'device'} />
                      <span>{sourceDeviceLabel(message, authSession.device_id)}</span>
                      <time dateTime={message.created_at} title={date.toLocaleString('zh-CN')}>{timeOfDay.format(date)}{message.edited_at ? " · 已编辑" : ""}</time>
                    </div>
                    <div className="message-body-line">
                      {selecting && <div className="message-selection" role="group" aria-label="选择消息">{group.messages.map((item) => <label key={item.id}><input type="checkbox" checked={selectedIDs.has(item.id)} onChange={() => toggleSelection(item.id)} /><span className="visually-hidden">{item.file?.original_filename || item.text_content?.slice(0, 30) || "选择这条消息"}</span></label>)}</div>}
                      {!downloadSelectionOpen && !selecting && (
                        <MessageActions
                          onCopy={() => copyMessages(group.messages)}
                          onDelete={group.messages.some(m => m.shared_history) ? undefined : () => setDeleteTargets(group.messages)}
                          onEdit={!message.shared_history && message.type === 'text' && editSupported && !sending ? () => { beginEdit(message); composerInput.current?.focus() } : undefined}
                          copyLabel={group.messages.length > 1 ? '复制这组文件名' : message.type === 'text' ? '复制消息' : '复制文件名'}
                          deleteLabel={group.messages.length > 1 ? '删除这组消息' : '删除消息'}
                        />
                      )}
                      {group.kind === 'images' ? (
                        <ImageGrid
                          messages={group.messages}
                          onOpen={(index) => setViewer({ images: group.messages, index })}
                          selection={downloadSelectionOpen ? { selectedIDs: selectedDownloadIDs, onToggle: (id) => toggleDownloadSelection([id]) } : undefined}
                        />
                      ) : (
                        <MessageCard
                          message={message}
                          onOpenImage={() => setViewer({ images: [message], index: 0 })}
                          selection={downloadSelectionOpen ? { selected: selectedDownloadIDs.has(message.id), onToggle: () => toggleDownloadSelection([message.id]) } : undefined}
                        />
                      )}
                    </div>
                  </article>
                  </Fragment>
                )
              })}
              {pendingUploads.map((upload) => (
                <PendingUploadCard key={upload.id} upload={upload} onRetry={() => void performUpload(upload)} />
              ))}
            </div>
          )}
          <div ref={bottomRef} />
        </section>
      </main>

      <div className="composer-region">
        {actionNotice && <div className="action-notice" role="status" aria-live="polite">{actionNotice}</div>}
        {inContext && (
          <button type="button" className="scroll-to-bottom" aria-label="回到最新消息" onClick={async () => {
            if (synchronizingRef.current) return
            setHighlightedID('')
            await loadLatest()
            requestScrollToBottom('auto')
          }}><span>回到最新消息</span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v13M7 12l5 5 5-5" /></svg></button>
        )}
        {!inContext && !isAtBottom && (
          <button
            className={`scroll-to-bottom ${unreadCount > 0 ? 'scroll-to-bottom--unread' : ''}`}
            type="button"
            onClick={() => requestScrollToBottom()}
            aria-label={unreadCount > 0 ? `有 ${unreadCount} 条新消息，滚动到底部` : '滚动到底部'}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v13M7 12l5 5 5-5" /></svg>
            {unreadCount > 0 && <span>{unreadCount > 99 ? '99+' : unreadCount} 条新消息</span>}
          </button>
        )}
        {errorMessage && <div className="inline-error" role="alert">{errorMessage}</div>}
        <div className="composer-edit-state">{editing && <><span>正在编辑：{editing.text_content?.slice(0, 70)}</span><button className="batch-action" disabled={sending} onClick={cancelEdit}>取消编辑</button></>}</div>
        <div className="composer">
          <div className="composer-tools">
            <button className="tool-icon" type="button" aria-label="添加照片" title="添加照片" onClick={() => photoInputRef.current?.click()}><Glyph name="image" /></button>
            <button className="tool-icon" type="button" aria-label="添加文件" title="添加文件" onClick={() => fileInputRef.current?.click()}><Glyph name="file" /></button>
          </div>
          <textarea
            ref={composerInput}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={handleComposerKeyDown}
            rows={1}
            placeholder="输入消息…"
            title="Enter 发送，Shift + Enter 换行"
            aria-label="消息内容"
          />
          <div className={`byte-count ${draftBytes > 100 * 1024 ? 'byte-count--error' : ''}`}>
            {draftBytes > 90 * 1024 ? `${Math.ceil(draftBytes / 1024)} / 100 KB` : ''}
          </div>
          <button
            className="send-button"
            type="button"
            onClick={() => void sendMessage()}
            disabled={!draft.trim() || sending || draftBytes > 100 * 1024}
          >
            {sending ? (editing ? '保存中…' : '发送中…') : editing ? '保存修改' : <><span>发送</span><Glyph name="send" /></>}
          </button>
        </div>
      </div>

      <input ref={photoInputRef} hidden type="file" accept="image/*" multiple onChange={handleFileInput} />
      <input ref={fileInputRef} hidden type="file" multiple onChange={handleFileInput} />

      {deviceNameOpen && (
        <div className="sheet-backdrop sheet-backdrop--center" role="presentation" onMouseDown={() => setDeviceNameOpen(false)}>
          <form className="confirm-dialog device-name-dialog" role="dialog" aria-modal="true" aria-labelledby="device-name-title" onSubmit={(event) => void saveDeviceName(event)} onMouseDown={(event) => event.stopPropagation()}>
            <h2 id="device-name-title">本设备名称</h2>
            <p>名称会显示在 Android 的已授权浏览器列表和时间线来源中。</p>
            <label htmlFor="device-name-input">设备名称</label>
            <input id="device-name-input" value={deviceNameDraft} onChange={(event) => setDeviceNameDraft(event.target.value)} maxLength={64} autoFocus />
            <div>
              <button type="button" onClick={() => { setDeviceNameDraft(currentDeviceName); setDeviceNameOpen(false) }} disabled={savingDeviceName}>取消</button>
              <button className="primary-button" type="submit" disabled={savingDeviceName || !deviceNameDraft.trim()}>{savingDeviceName ? '保存中…' : '保存'}</button>
            </div>
          </form>
        </div>
      )}

      {dragging && (
        <div className="drop-zone" aria-hidden="true">
          <div><strong>松开即可上传</strong><span>最多 20 项 · 单批 500 MB</span></div>
        </div>
      )}

      {searchOpen && (
        <div className="sheet-backdrop" role="presentation" onMouseDown={() => setSearchOpen(false)}>
          <aside className="search-sheet" role="dialog" aria-modal="true" aria-label="搜索消息" onMouseDown={(event) => event.stopPropagation()}>
            <div className="sheet-header">
              <h2>搜索消息</h2>
              <button className="icon-button" type="button" onClick={() => { setSearchOpen(false); searchToggle.current?.focus() }} aria-label="关闭搜索"><Glyph name="close" /></button>
            </div>
            <form className="search-form" onSubmit={(event) => void submitSearch(event)}>
              <input type="search" value={searchQuery} onChange={(event) => {
                searchRevision.current++
                setSearchQuery(event.target.value)
                setSearching(false)
                setSearched(false)
                setSearchError('')
                setSearchResults([])
              }} autoFocus placeholder="搜索文字或文件名" aria-label="搜索文字或文件名" />
              <button type="submit" disabled={!searchQuery.trim() || searching}>{searching ? '搜索中' : '搜索'}</button>
            </form>
            <div className="search-results">
              {searchError && <p className="inline-error" role="alert">{searchError}</p>}
              {!searchError && searched && !searchResults.length && <p className="search-empty">没有找到匹配的消息</p>}
              {searchResults.map((message) => (
                <button key={message.id} className="search-result" type="button" onClick={() => void locateSearchResult(message.id)}>
                  <SearchExcerpt content={message.text_content || message.file?.original_filename || '文件消息'} query={searchQuery} />
                  <small>{sourceDeviceLabel(message, authSession.device_id)} · {formatMessageTime(message.created_at)}</small>
                </button>
              ))}
            </div>
          </aside>
        </div>
      )}

      {pasteDuplicates && (
        <div className="sheet-backdrop sheet-backdrop--center" role="presentation">
          <div className="confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="duplicate-title">
            <h2 id="duplicate-title">检测到重复粘贴</h2>
            <p>
              以下 {pasteDuplicates.repeated.length} 个文件已在本次页面会话中排队或上传：
              <strong className="duplicate-files">{pasteDuplicates.repeated.map((file) => file.name).join('、')}</strong>
            </p>
            <div>
              <button type="button" onClick={() => setPasteDuplicates(null)}>取消</button>
              <button type="button" onClick={() => {
                const fresh = pasteDuplicates.fresh
                setPasteDuplicates(null)
                void uploadSelectedFiles(fresh)
              }} disabled={pasteDuplicates.fresh.length === 0}>只上传新文件</button>
              <button className="primary-button" type="button" onClick={() => {
                const files = [...pasteDuplicates.fresh, ...pasteDuplicates.repeated]
                setPasteDuplicates(null)
                void uploadSelectedFiles(files)
              }}>仍然上传全部</button>
            </div>
          </div>
        </div>
      )}

    </div>
    {viewer && (
      <ImageViewer
        images={viewer.images}
        index={viewer.index}
        confirming={confirming}
        onDelete={(image) => { if (!deleting) setDeleteTargets([image]) }}
        onIndexChange={(index) => setViewer((current) => current ? { ...current, index } : null)}
        onClose={() => setViewer(null)}
      />
    )}
    {confirming && (
      <div className="sheet-backdrop sheet-backdrop--center delete-backdrop" role="presentation">
        <div className="confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="delete-title" aria-describedby="delete-description">
          <h2 id="delete-title">{viewer ? '删除这张图片？' : deleteTargets.length > 1 ? `删除所选 ${deleteTargets.length} 条消息？` : '删除这条消息？'}</h2>
          <p id="delete-description">
            {viewer ? `删除「${deleteTargets[0].file?.original_filename}」会同步移除所有设备上的这条消息、原图和缩略图，操作无法撤销。`
              : deleteTargets.every((target) => target.type === 'text') ? '删除会同步到其他设备，并从全文搜索索引中移除。'
              : `包含 ${deleteTargets.filter((target) => target.type !== 'text').length} 条附件消息。删除会同步移除消息、原文件和缩略图，此操作无法撤销。`}
          </p>
          {deleteError && <p role="alert">{deleteError}</p>}
          <div>
            <button type="button" autoFocus onClick={() => setDeleteTargets([])} disabled={deleting}>取消</button>
            <button className="danger-button" type="button" onClick={() => void confirmDelete()} disabled={deleting}>{deleting ? '删除中' : '删除'}</button>
          </div>
        </div>
      </div>
    )}
  </>)
}

type TimelineGroup = { key: string, kind: 'single' | 'images', messages: TimelineMessage[] }

function groupTimelineMessages(messages: TimelineMessage[]): TimelineGroup[] {
  const groups: TimelineGroup[] = []
  for (const message of messages) {
    const previous = groups.at(-1)
    if (message.type === 'image' && message.batch_id && previous?.kind === 'images'
      && previous.messages[0].batch_id === message.batch_id
      && previous.messages[0].source_device_id === message.source_device_id) {
      previous.messages.push(message)
    } else {
      groups.push({
        key: message.type === 'image' && message.batch_id ? `batch-${message.batch_id}` : message.id,
        kind: message.type === 'image' ? 'images' : 'single',
        messages: [message],
      })
    }
  }
  return groups
}

function MessageActions({ onCopy, onDelete, onEdit, copyLabel, deleteLabel }: { onCopy: () => Promise<boolean>, onDelete?: () => void, onEdit?: () => void, copyLabel: string, deleteLabel: string }) {
  return (
    <div className="message-actions" aria-label="消息操作">
      <CopyButton onCopy={onCopy} label={copyLabel} />
      <ActionMenu label="更多消息操作">
        {onEdit && <button type="button" onClick={onEdit} aria-label="编辑文本"><Glyph name="edit" />编辑</button>}
        {onDelete && <button className="message-action--delete" type="button" onClick={onDelete} aria-label={deleteLabel}><TrashIcon />删除</button>}
      </ActionMenu>
    </div>
  )
}

function MessageCard({
  message,
  onOpenImage,
  selection,
}: {
  message: TimelineMessage,
  onOpenImage: () => void,
  selection?: { selected: boolean, onToggle: () => void },
}) {
  if (message.type === 'text') {
    return <div className="message-bubble"><p>{message.text_content}</p></div>
  }
  if (message.type === 'image') {
    return <ImageGrid messages={[message]} onOpen={onOpenImage} selection={selection ? { selectedIDs: selection.selected ? new Set([message.id]) : new Set<string>(), onToggle: selection.onToggle } : undefined} />
  }
  const file = message.file
  return (
    <div className={`file-card ${selection?.selected ? 'download-selected' : ''}`}>
      {selection && file?.status === 'available' && (
        <label className="download-check" aria-label={`选择 ${file.original_filename}`}>
          <input type="checkbox" checked={selection.selected} onChange={selection.onToggle} />
          <span aria-hidden="true">✓</span>
        </label>
      )}
      <span className="file-icon" data-ext={fileExtension(file?.original_filename || '')}>{fileExtension(file?.original_filename || '')}</span>
      <div className="file-copy"><strong title={file?.original_filename}>{file?.original_filename || '文件'}</strong><span>{formatBytes(file?.size_bytes || 0)} · {fileStatusLabel(file)}</span></div>
      {!selection && file?.status === 'available' && <a className="file-action" href={file.download_url} aria-label={`下载 ${file.original_filename}`} title="下载" download><Glyph name="download" /></a>}
    </div>
  )
}

function ImageGrid({
  messages,
  onOpen,
  selection,
}: {
  messages: TimelineMessage[],
  onOpen: (index: number) => void,
  selection?: { selectedIDs: ReadonlySet<string>, onToggle: (id: string) => void },
}) {
  const visible = messages.slice(0, 6)
  return (
    <div className={`image-grid image-grid--${Math.min(messages.length, 5)}`}>
      {visible.map((message, index) => {
        const file = message.file
        const expired = file?.status !== 'available'
        return (
          <div className={`image-tile ${selection?.selectedIDs.has(message.id) ? 'download-selected' : ''}`} key={message.id}>
            <button type="button" onClick={() => onOpen(index)} disabled={!file?.thumbnail_url && expired}>
              {file?.thumbnail_url ? <img src={file.thumbnail_url} alt={file.original_filename} loading="lazy" /> : <span className="image-placeholder">IMG</span>}
              {expired && <span className="image-expired">原图已过期</span>}
              {index === 5 && messages.length > 6 && <span className="image-more">+{messages.length - 5}</span>}
            </button>
            {selection && !expired && (
              <label className="download-check" aria-label={`选择 ${file?.original_filename || '图片'}`}>
                <input type="checkbox" checked={selection.selectedIDs.has(message.id)} onChange={() => selection.onToggle(message.id)} />
                <span aria-hidden="true">✓</span>
              </label>
            )}
          </div>
        )
      })}
    </div>
  )
}

function PendingUploadCard({ upload, onRetry }: { upload: PendingUpload, onRetry: () => void }) {
  return (
    <article className="pending-card">
      <div className="pending-head"><span className="file-icon">{upload.ticket.kind === 'image' ? 'IMG' : fileExtension(upload.file.name)}</span><div><strong>{upload.file.name}</strong><span>{formatBytes(upload.file.size)}</span></div></div>
      <div className="upload-progress"><span style={{ width: `${upload.progress}%` }} /></div>
      <div className="pending-state"><span>{upload.status === 'preparing' ? '准备缩略图…' : upload.status === 'uploading' ? `上传中 ${upload.progress}%` : upload.status === 'complete' ? '上传完成' : upload.error || '上传失败'}</span>{upload.status === 'failed' && <button type="button" onClick={onRetry}>重试</button>}</div>
    </article>
  )
}

type ImageViewerProps = {
  images: TimelineMessage[]
  index: number
  confirming: boolean
  onDelete: (message: TimelineMessage) => void
  onIndexChange: (index: number) => void
  onClose: () => void
}

function ImageViewer({ images, index, confirming, onDelete, onIndexChange, onClose }: ImageViewerProps) {
  const message = images[index]
  const file = message.file
  const available = file?.status === 'available' && !!file.download_url
  const [original, setOriginal] = useState(false)
  const [imageFailed, setImageFailed] = useState(false)
  const stage = useRef<HTMLDivElement>(null)
  const remove = useRef<HTMLButtonElement>(null)
  const wasConfirming = useRef(false)
  useLayoutEffect(() => {
    setOriginal(false)
    setImageFailed(false)
  }, [message.id, available])
  useLayoutEffect(() => {
    const view = stage.current
    if (!view) return
    view.scrollLeft = 0
    view.scrollTop = 0
  }, [message.id, original])
  useEffect(() => {
    if (wasConfirming.current && !confirming) remove.current?.focus()
    wasConfirming.current = confirming
    if (confirming) return
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented) return
      if (event.key === 'Escape') {
        if (original) setOriginal(false)
        else onClose()
      }
      if (event.key === 'ArrowLeft') onIndexChange(Math.max(0, index - 1))
      if (event.key === 'ArrowRight') onIndexChange(Math.min(images.length - 1, index + 1))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [confirming, images.length, index, original, onClose, onIndexChange])
  return (
    <div className="viewer" role="dialog" aria-modal="true" aria-label="图片查看器" inert={confirming}>
      <header>
        <button type="button" className="viewer-back" autoFocus onClick={onClose} aria-label="返回" title="返回"><Glyph name="back" /><span>返回</span></button>
        <span className="viewer-counter" aria-live="polite">{index + 1} / {images.length}</span>
        <div className="viewer-actions" role="group" aria-label="图片操作">
          {!message.shared_history && <button type="button" className="viewer-delete" ref={remove} onClick={() => onDelete(message)}><TrashIcon />删除</button>}
          {available ? <>
            <button type="button" aria-pressed={original} onClick={() => setOriginal(!original)}>
              <Glyph name={original ? 'zoomOut' : 'zoomIn'} />{original ? '适应窗口' : '查看原图'}
            </button>
            <a href={file.download_url} download={file.original_filename}><Glyph name="download" />下载图片</a>
          </> : <span>原图已过期</span>}
        </div>
      </header>
      <div ref={stage} className={`viewer-stage${original ? ' viewer-stage--original' : ''}`} onClick={(event) => { if (event.target === event.currentTarget) onClose() }}>
        {imageFailed ? <p role="alert">图片加载失败，请检查网络或原图是否已过期。</p>
          : available ? <img key={message.id} src={file.download_url} alt={file.original_filename} onClick={() => setOriginal(!original)} onError={() => setImageFailed(true)} />
          : file?.thumbnail_url ? <img className="viewer-expired" src={file.thumbnail_url} alt={file.original_filename} onError={() => setImageFailed(true)} />
          : <p>图片已不可用</p>}
      </div>
      {images.length > 1 && <>
        <button className="viewer-nav viewer-nav--left" type="button" aria-label="上一张" disabled={index === 0} onClick={() => onIndexChange(index - 1)}>‹</button>
        <button className="viewer-nav viewer-nav--right" type="button" aria-label="下一张" disabled={index === images.length - 1} onClick={() => onIndexChange(index + 1)}>›</button>
      </>}
      <footer><span title={file?.original_filename}>{file?.original_filename}</span>{original && <small>100%</small>}</footer>
    </div>
  )
}

function fileExtension(filename: string) {
  const extension = filename.split('.').at(-1)?.toUpperCase() || 'FILE'
  return extension.length <= 5 ? extension : 'FILE'
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`
}

function fileStatusLabel(file?: FileAttachment) {
  if (!file || file.status !== 'available') return '已过期'
  if (!file.expires_at) return '可下载'
  const hours = Math.max(0, Math.ceil((new Date(file.expires_at).getTime() - Date.now()) / 3_600_000))
  return hours >= 24 ? `${Math.ceil(hours / 24)} 天后过期` : `${hours} 小时后过期`
}

function Brand({ connection }: { connection?: ConnectionState }) {
  return (
    <a className="brand" href="/" aria-label="私人文件传输助手首页">
      <span className="brand-mark" aria-hidden="true">
        <svg viewBox="0 0 24 24"><path d="M7.5 8.25 12 3.75l4.5 4.5M12 4.5v10.25M5.5 13.25v4.5A2.25 2.25 0 0 0 7.75 20h8.5a2.25 2.25 0 0 0 2.25-2.25v-4.5" /></svg>
      </span>
      <span className="brand-copy">
        <strong>传输助手</strong>
        {connection ? (
          <small className={`brand-connection brand-connection--${connection}`} role="status">
            <span aria-hidden="true" />
            {connection === 'connected' ? '实时连接' : connection === 'connecting' ? '正在连接' : '等待重连'}
          </small>
        ) : <small className="brand-instance">{instanceHostLabel(window.location.host)}</small>}
      </span>
    </a>
  )
}

function SearchIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.3" /><path d="m15.5 15.5 4.2 4.2" /></svg>
}

function LanTransferIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h14m-4-4 4 4-4 4M20 16H6m4-4-4 4 4 4" /></svg>
}

function TrashIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 7h15M9 7V4.8h6V7M7 7l.8 12h8.4L17 7M10 10.5v5M14 10.5v5" /></svg>
}

async function copyTextToClipboard(value: string) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value)
    return
  }
  const textarea = document.createElement('textarea')
  textarea.value = value
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  const copied = document.execCommand('copy')
  textarea.remove()
  if (!copied) throw new Error('Clipboard unavailable')
}

const timeOfDay = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' })

function dayLabel(date: Date) {
  const today = new Date()
  if (date.toDateString() === today.toDateString()) return '今天'
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1)
  if (date.toDateString() === yesterday.toDateString()) return '昨天'
  return date.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', year: date.getFullYear() === today.getFullYear() ? undefined : 'numeric' })
}

function formatMessageTime(value: string) {
  const date = new Date(value)
  const today = new Date()
  const sameDay = date.toDateString() === today.toDateString()
  return new Intl.DateTimeFormat('zh-CN', sameDay
    ? { hour: '2-digit', minute: '2-digit' }
    : { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date)
}

function LoadingState() {
  return (
    <section className="state-panel state-panel--center" aria-live="polite">
      <span className="spinner" aria-hidden="true" />
      <h1>正在准备安全连接</h1>
      <p>检查浏览器凭据并同步私人时间线。</p>
    </section>
  )
}

function PairingCard({ session, secondsRemaining, onRename }: { session: PairingSession, secondsRemaining: number, onRename: (name: string) => void }) {
  const [editingName, setEditingName] = useState(false)
  const [nameDraft, setNameDraft] = useState(session.device_name || defaultDeviceName)
  const [nameError, setNameError] = useState('')
  const submitName = (event: FormEvent) => {
    event.preventDefault()
    try {
      const normalized = normalizeDeviceName(nameDraft)
      setNameError('')
      setEditingName(false)
      onRename(normalized)
    } catch (error) {
      setNameError(error instanceof Error ? error.message : '设备名称无效。')
    }
  }
  return (
    <section className="pairing-layout browser-pairing" aria-labelledby="pairing-title">
      <div className="pairing-copy">
        <h1 id="pairing-title">连接这台电脑</h1>
        <ol className="steps">
          <li><span>1</span>在手机传输助手里点「添加浏览器」</li>
          <li><span>2</span>扫描二维码或输入 6 位配对码</li>
          <li><span>3</span>选择授权方式并确认</li>
        </ol>
        <div className="privacy-note">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 5.5 5.8v5.7c0 4.2 2.7 7.6 6.5 9.1 3.8-1.5 6.5-4.9 6.5-9.1V5.8L12 3Z" /><path d="m9.2 12 1.8 1.8 3.8-4" /></svg>
          在公用电脑上，建议在手机上选择临时授权。
        </div>
      </div>

      <div className="qr-card">
        <div className="pairing-device-name">
          <span>设备名称</span>
          {editingName ? (
            <form onSubmit={submitName}>
              <label className="visually-hidden" htmlFor="pairing-device-name">设备名称</label>
              <input id="pairing-device-name" value={nameDraft} onChange={(event) => setNameDraft(event.target.value)} maxLength={64} autoFocus />
              <button type="submit">重新生成</button>
              <button type="button" onClick={() => { setNameDraft(session.device_name || defaultDeviceName); setNameError(''); setEditingName(false) }}>取消</button>
            </form>
          ) : (
            <div><strong>{session.device_name || defaultDeviceName}</strong><button type="button" onClick={() => setEditingName(true)}>修改</button></div>
          )}
          {nameError && <small role="alert">{nameError}</small>}
        </div>
        <div className="qr-frame" aria-label="Windows 配对二维码">
          <QRCodeSVG value={session.qr_payload} size={232} level="M" marginSize={2} bgColor="#ffffff" fgColor="#14171c" />
        </div>
        <div className="manual-code">
          <span>无法扫码？输入 6 位码</span>
          <strong aria-label={`配对码 ${session.pairing_code.split('').join(' ')}`}>{formatPairingCode(session.pairing_code)}</strong>
        </div>
        <div className="expiry" aria-live="polite">
          <span className="expiry-line"><span style={{ width: `${Math.min(100, secondsRemaining / 1.2)}%` }} /></span>
          <span>{secondsRemaining} 秒后失效</span>
        </div>
      </div>
    </section>
  )
}

function BootstrapCard({ session, secondsRemaining }: { session: BootstrapSession, secondsRemaining: number }) {
  return (
    <section className="pairing-layout" aria-labelledby="bootstrap-title">
      <div className="pairing-copy">
        <p className="eyebrow">ANDROID BOOTSTRAP</p>
        <h1 id="bootstrap-title">用手机绑定这台服务器</h1>
        <p className="lead">打开传输助手，点击“扫码连接服务器”，扫描右侧二维码并确认服务器指纹。</p>
        <div className="privacy-note">二维码只包含一次性绑定凭据，不包含初始化密钥或长期 Token。</div>
      </div>
      <div className="qr-card">
        <div className="qr-frame" aria-label="Android 绑定二维码">
          <QRCodeSVG value={session.qr_payload} size={232} level="M" marginSize={2} bgColor="#ffffff" fgColor="#14171c" />
        </div>
        <div className="expiry" aria-live="polite">
          <span className="expiry-line"><span style={{ width: `${Math.min(100, secondsRemaining / 1.2)}%` }} /></span>
          <span>{secondsRemaining} 秒后失效</span>
        </div>
      </div>
    </section>
  )
}

function RebindCard({
  session,
  secondsRemaining,
  onRefresh,
  onCancel,
}: {
  session: RebindSession
  secondsRemaining: number
  onRefresh: () => void
  onCancel: () => void
}) {
  return (
    <section className="pairing-layout" aria-labelledby="rebind-title">
      <div className="pairing-copy">
        <p className="eyebrow">ANDROID REBIND</p>
        <h1 id="rebind-title">重新绑定手机</h1>
        <p className="lead">用新安装的传输助手扫描二维码并确认服务器指纹。完成后，旧手机会立即断开。</p>
        <div className="privacy-note">二维码为单次短时凭据，不包含长期 Master Token。</div>
        <div className="button-row">
          <button className="secondary-button" type="button" onClick={onRefresh}>刷新二维码</button>
          <button className="secondary-button" type="button" onClick={onCancel}>取消</button>
        </div>
      </div>
      <div className="qr-card">
        <div className="qr-frame" aria-label="Android 重绑定二维码">
          <QRCodeSVG value={session.qr_payload} size={232} level="M" marginSize={2} bgColor="#ffffff" fgColor="#14171c" />
        </div>
        <div className="expiry" aria-live="polite">
          <span className="expiry-line"><span style={{ width: `${Math.min(100, secondsRemaining / 1.2)}%` }} /></span>
          <span>{secondsRemaining} 秒后失效</span>
        </div>
      </div>
    </section>
  )
}

function RetryState({
  title,
  message,
  onRetry,
  retryLabel,
  retryAfterSeconds = 0,
  retryAllowed = true,
}: {
  title: string
  message: string
  onRetry: () => void
  retryLabel: string
  retryAfterSeconds?: number
  retryAllowed?: boolean
}) {
  return (
    <section className="state-panel state-panel--center">
      <span className="retry-mark" aria-hidden="true">↻</span>
      <h1>{title}</h1>
      <p>{message}</p>
      {retryAllowed && (
        <button className="primary-button" type="button" disabled={retryAfterSeconds > 0} onClick={onRetry}>
          {retryAfterSeconds > 0 ? `${retryAfterSeconds} 秒后可重试` : retryLabel}
        </button>
      )}
    </section>
  )
}

export default App
