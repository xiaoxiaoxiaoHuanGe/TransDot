import { ApiError, filePath, messageText, type Message } from './api'

const MiB = 1024 * 1024
const limit = 12 * MiB
const ttl = 90_000
type Entry = { bytes: Promise<Uint8Array>; size: number; until: number; id: string }
type Invoke = (name: string, args: Uint8Array | { text: string }) => Promise<unknown>

async function readImage(url: string, signal: AbortSignal) {
  const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', signal, redirect: 'error' })
  if (!response.ok) throw new ApiError(response.status, '', '原图下载失败，请重试。')
  const blob = await response.blob()
  if (!blob.type.startsWith('image/') || !blob.size || blob.size > limit)
    throw new Error('图片不可用或超过 12 MB，请下载原图。')
  // Send encoded bytes over Tauri's binary channel, never base64 or a file path.
  return new Uint8Array(await blob.arrayBuffer())
}

export class PanelClipboard {
  private entries = new Map<string, Entry>()
  private revision = 0
  private lifetime = new AbortController()
  private timer?: ReturnType<typeof setTimeout>
  constructor(private invoke: Invoke = (name, args) => window.__TAURI_INTERNALS__.invoke(name, args)) {}

  clear() {
    this.revision++
    this.lifetime.abort()
    this.lifetime = new AbortController()
    clearTimeout(this.timer)
    this.entries.clear()
  }

  forget(id: string) {
    for (const [url, entry] of this.entries) if (entry.id === id) this.entries.delete(url)
  }

  private prune() {
    clearTimeout(this.timer)
    const now = Date.now()
    for (const [url, entry] of this.entries) if (entry.until <= now) this.entries.delete(url)
    if (this.entries.size) {
      const next = Math.min(...Array.from(this.entries.values(), entry => entry.until))
      this.timer = setTimeout(() => this.prune(), Math.max(1, next - now))
    }
  }

  private image(item: Message) {
    const file = item.file
    const url = filePath(file?.download_url)
    const expires = file?.expires_at ? Date.parse(file.expires_at) : Infinity
    if (!url?.endsWith('/download') || file?.status !== 'available' || !(expires > Date.now()))
      throw new Error('原图已过期或不可用。')
    if (file.size_bytes > limit) throw new Error('图片超过 12 MB，请下载原图。')
    this.prune()
    const hit = this.entries.get(url)
    if (hit && hit.id === item.id) return hit
    const entry: Entry = { bytes: readImage(url, this.lifetime.signal), size: file.size_bytes,
      until: Math.min(expires, Date.now() + ttl), id: item.id }
    this.entries.set(url, entry)
    const discard = () => { if (this.entries.get(url) === entry) this.entries.delete(url) }
    const trim = () => {
      let total = 0
      let count = 0
      for (const [key, value] of [...this.entries].reverse()) {
        total += value.size
        if (total > limit || ++count > 2) this.entries.delete(key)
      }
    }
    trim()
    entry.bytes.then(bytes => { entry.size = bytes.length; trim() }, discard)
    this.prune()
    return entry
  }

  warm(items: Message[]) {
    for (const item of items.slice(0, 2)) {
      if (item.type !== 'image' || !item.file || item.file.size_bytes > 4 * MiB) continue
      try { this.image(item) } catch { /* Preloading never blocks manual copying. */ }
    }
  }

  async copy(item: Message | string) {
    const revision = ++this.revision
    const image = typeof item !== 'string' && item.type === 'image' ? this.image(item) : undefined
    let bytes: Uint8Array | undefined
    try {
      if (image) bytes = await image.bytes
    } catch (error) {
      if (revision !== this.revision) return false
      if (error instanceof ApiError) throw error
      throw new Error('原图下载失败，请检查网络后重试。')
    }
    if (revision !== this.revision) return false
    if (image && (image.until <= Date.now() || ![...this.entries.values()].includes(image))) return false
    try {
      if (bytes) await this.invoke('manual_copy_image', bytes)
      else await this.invoke('manual_copy_text', { text: typeof item === 'string' ? item : messageText(item) })
      return revision === this.revision
    } catch (error) {
      if (revision !== this.revision) return false
      const message = typeof error === 'string' && /[\u4e00-\u9fff]/.test(error) ? error : '复制失败，请稍后重试。'
      throw new Error(message)
    }
  }
}
