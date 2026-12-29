export type Session = {
  authenticated: boolean
  device_id: string
  display_name?: string
  authorization_mode?: 'temporary' | 'trusted'
  authorization_expires_at?: string | null
}

export type Access = { device_id: string; allowed: boolean; status: string }
export type Attachment = {
  original_filename: string
  size_bytes: number
  mime_type: string
  status: string
  expires_at?: string
  thumbnail_url?: string
  download_url?: string
}
export type Message = {
  shared_history?: boolean
  id: string
  type: 'text' | 'file' | 'image'
  source_device_id: string
  source_device_type: 'android_master' | 'windows_browser'
  source_device_name?: string
  source_authorization_mode?: 'temporary' | 'trusted'
  text_content?: string | null
  file?: Attachment
  revision?: number
  edited_at?: string
  created_at: string
}
export type Page = { messages: Message[]; next_before?: string }
export type PairCode = {
  session_id: string
  qr_payload: string
  expires_at: string
  pairing_code?: string
  device_name?: string
  poll_interval_seconds?: number
  instance_fingerprint?: string
}

export type Panel = { quick: boolean; pinned: boolean; copyEnabled: boolean; shortcut: string; focus?: boolean }
export type PanelAction =
  | 'state'
  | 'quick'
  | 'expand'
  | 'hide'
  | 'pin'
  | 'minimize'
  | 'drag'
  | 'ready'
  | 'locked'
  | 'settings'
  | 'dark'
  | 'light'
export type FeedEvents = {
  snapshot: Page
  'message.created': Message
  'message.updated': Message
  'message.shared': Message
  'message.deleted': { message_id: string }
  'device.updated': { id: string; display_name: string }
  'history.changed': Access
  'file.expired': { message_id: string }
  invalid: undefined
  identity: Session
  connection: boolean
  syncError: undefined
  copyError: string
}
export type FeedListener = (...args: { [K in keyof FeedEvents]: [K, FeedEvents[K]] }[keyof FeedEvents]) => void

declare global {
  interface Window {
    __TAURI_INTERNALS__: {
      invoke<T>(name: string, args: Record<string, unknown> | Uint8Array,
                options?: { headers: Record<string, string> }): Promise<T>
    }
    __transdotDesktopReceiver: {
      manualWrite?<T>(write: () => Promise<T>): Promise<T>
      start(deviceID: string, listener: FeedListener): void
      refresh(): void
      stop(): void
    }
  }
}

export function native(action: PanelAction) {
  return window.__TAURI_INTERNALS__.invoke<Panel>('panel_action', { action })
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string
  ) {
    super(message)
  }
}

const descriptions: Record<string, string> = {
  BROWSER_LIMIT_REACHED: '授权设备已满，请在手机上管理已授权的浏览器。',
  RATE_LIMITED: '请求较频繁，请稍后重试。',
  MESSAGE_CONFLICT: '内容已在其他设备更改，请复制当前草稿后重新编辑。',
  UPLOAD_EXPIRED: '上传已过期，请重新选择文件。',
  INSUFFICIENT_STORAGE: '服务器文件空间不足。',
  FILE_TOO_LARGE: '文件超过服务器大小限制。',
  BATCH_TOO_LARGE: '本次选择的文件总量超过限制。',
  UNAUTHORIZED: '此设备需要重新授权。',
  DEVICE_REVOKED: '手机已撤销此设备的授权。',
  DEVICE_EXPIRED: '临时授权已到期。',
  PAIRING_EXPIRED: '二维码已过期。',
  PAIRING_INVALID: '配对会话失效，请重新生成二维码。',
  TEMPORARY_DEVICE_RESTRICTED: '此操作需要长期信任。',
}

export function errorText(error: unknown) {
  if (error instanceof ApiError)
    return descriptions[error.code] || (error.status === 413 ? '超过服务器上传限制（413），请缩小文件。' : error.status >= 500 ? '服务器暂时不可用，请稍后重试。' : error.message)
  if (error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError'))
    return '连接超时或网络不可用。'
  return error instanceof Error ? error.message : '操作失败，请重试。'
}

export const unauthorized = (error: unknown) => error instanceof ApiError && error.status === 401
export async function api<T>(
  path: string,
  options: { method?: string; body?: unknown; signal?: AbortSignal } = {}
): Promise<T> {
  const signal = AbortSignal.timeout(15000)
  const result = await fetch('/api/v1/' + path, {
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    method: options.method || (options.body === undefined ? 'GET' : 'POST'),
    headers:
      options.body === undefined
        ? { Accept: 'application/json' }
        : { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: options.signal ? AbortSignal.any([options.signal, signal]) : signal,
  })
  if (!result.ok) {
    const body = await result.json().catch(() => ({}))
    throw new ApiError(
      result.status,
      body?.error?.code || '',
      body?.error?.message || '请求失败（HTTP ' + result.status + '）'
    )
  }
  if (result.status === 204) return undefined as T
  return result.json()
}
export async function getSession(signal: AbortSignal) {
  const result = await api<Session>('auth/session', { signal })
  if (!result.authenticated || !result.device_id) throw new Error('登录状态无效，请检查服务器地址。')
  return result
}
export function filePath(url?: string) {
  return url && /^\/api\/v1\/files\/[\w-]+\/(download|thumbnail)$/.test(url) ? url : undefined
}
export function formatSize(bytes: number) {
  if (bytes < 1024) return Math.max(0, bytes) + ' B'
  const i = Math.min(3, Math.floor(Math.log2(bytes) / 10))
  return Number((bytes / 1024 ** i).toFixed(1)) + ' ' + ['B', 'KB', 'MB', 'GB'][i]
}
export const messageText = (message: Message) => message.text_content || message.file?.original_filename || ''
export const textBytes = (text: string) => new TextEncoder().encode(text).length
export const maxText = 100 * 1024
