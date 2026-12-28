import { ImageJob } from './imageJob'
import { ApiError, filePath, messageText, type Message } from './api'

const MiB = 1024 * 1024
const limit = 12 * MiB
const ttl = 90_000
type Entry = { controller: AbortController; bytes: Promise<Uint8Array<ArrayBuffer>>; png?: Promise<Blob>; size: number; until: number; id: string }
type Invoke = (name: string, args: Uint8Array | { text: string }) => Promise<unknown>

function focusedWriter() {
  return typeof ClipboardItem !== 'undefined' && typeof OffscreenCanvas !== 'undefined' &&
    typeof createImageBitmap === 'function' && typeof navigator.clipboard?.write === 'function' && document.hasFocus()
}

async function encodePng(bytes: Uint8Array<ArrayBuffer>) {
  const bitmap = await createImageBitmap(new Blob([bytes]))
  try {
    const {width, height} = bitmap
    if (!width || !height || width * height > 12_000_000) throw Error('图片像素尺寸超限')
    const canvas = new OffscreenCanvas(width, height)
    const context = canvas.getContext('2d')
    if (!context) throw Error('无法转换图片')
    context.drawImage(bitmap, 0, 0)
    return await canvas.convertToBlob({type:'image/png'})
  } finally { bitmap.close() }
}

function preparedPng(entry: Entry, bytes: Uint8Array<ArrayBuffer>) {
  if (entry.png) return entry.png
  const pending = encodePng(bytes)
  entry.png = pending
  const discard = () => { if (entry.png === pending) entry.png = undefined }
  pending.then(blob => { if (blob.size > 4 * MiB) discard() }, discard)
  return pending
}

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
  private timer?: ReturnType<typeof setTimeout>
  constructor(private invoke: Invoke = (name, args) => window.__TAURI_INTERNALS__.invoke(name, args)) {}

  clear() {
    this.revision++
    for (const entry of this.entries.values()) entry.controller.abort()
    clearTimeout(this.timer)
    this.entries.clear()
  }

  private discard(url: string) {
    this.entries.get(url)?.controller.abort()
    this.entries.delete(url)
  }

  forget(id: string) {
    for (const [url, entry] of this.entries) if (entry.id === id) this.discard(url)
    this.prune()
  }

  private prune() {
    clearTimeout(this.timer)
    const now = Date.now()
    for (const [url, entry] of this.entries) if (entry.until <= now) this.discard(url)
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
    if (hit) this.discard(url)
    const controller = new AbortController()
    const entry: Entry = { controller, bytes: readImage(url, controller.signal), size: file.size_bytes,
      until: Math.min(expires, Date.now() + ttl), id: item.id }
    this.entries.set(url, entry)
    const discard = () => { if (this.entries.get(url) === entry) this.entries.delete(url) }
    const trim = () => {
      let total = 0
      let count = 0
      for (const [key, value] of [...this.entries].reverse()) {
        total += value.size
        if (total > limit || ++count > 2) this.discard(key)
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
      try {
        const entry = this.image(item)
        if (item === items[0] && focusedWriter()) {
          entry.bytes.then(bytes => {
            if (entry.until > Date.now() && [...this.entries.values()].includes(entry))
              return preparedPng(entry, bytes)
          }).catch(() => {}) // Native copying remains available.
        }
      } catch { /* Preloading never blocks manual copying. */ }
    }
  }

  async copy(item: Message | string) {
    const revision = ++this.revision
    const image = typeof item !== 'string' && item.type === 'image' ? this.image(item) : undefined
    const queue = typeof window !== 'undefined' && window.__transdotDesktopReceiver?.manualWrite
    const latest = () => revision === this.revision
    if (!image) {
      const text = typeof item === 'string' ? item : messageText(item)
      const write = async () => {
        if (!latest()) return false
        await this.invoke('manual_copy_text', { text })
        return latest()
      }
      try {
        return await (queue ? queue(write) : write())
      } catch (error) {
        if (!latest()) return false
        throw new Error(typeof error === 'string' && /[一-鿿]/.test(error) ? error : '复制失败，请稍后重试。')
      }
    }

    const job = new ImageJob('手动', () => {
      if (!latest()) return
      for (const [url, cached] of this.entries) if (cached === image) this.discard(url)
      this.prune()
    })
    const current = () => latest() && !job.expired && !image.controller.signal.aborted && image.until > Date.now()
    try {
      const bytes = await job.wait(image.bytes)
      if (!current()) return false
      job.stage = '排队'
      const write = async () => {
        if (!current()) return false
        if (focusedWriter()) {
          try {
            job.stage = '转换'
            const png = await preparedPng(image, bytes)
            if (!current()) return false
            if (focusedWriter()) {
              job.stage = '浏览器写入'
              await navigator.clipboard.write([new ClipboardItem({'image/png': png})])
              return current()
            }
          } catch {
            if (!current()) return false
            job.record('转原生')
          }
        }
        return job.native(() => this.invoke('manual_copy_image', bytes), current)
      }
      return await job.wait(queue ? queue(() => job.wait(write())) : write())
    } catch (error) {
      if (!latest()) return false
      if (job.expired) throw error
      if (job.stage === '下载') {
        job.record('失败')
        if (error instanceof ApiError) throw error
        throw new Error('原图下载失败，请检查网络后重试。')
      }
      throw error
    } finally {
      job.close()
    }
  }
}
