import { downloadImage, DownloadError, type Transfer } from './imageDownload'
import { ImageJob } from './imageJob'
import { ApiError, filePath, messageText, type Message } from './api'

const MiB = 1024 * 1024
const limit = 12 * MiB
const ttl = 90_000
type Entry = { progress: Transfer; controller: AbortController; bytes: Promise<Uint8Array<ArrayBuffer>>; png?: Promise<Blob>; size: number; until: number; id: string }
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

export class PanelClipboard {
  private entries = new Map<string, Entry>()
  private revision = 0
  private active?: Entry
  private timer?: ReturnType<typeof setTimeout>
  constructor(private invoke: Invoke = (name, args) => window.__TAURI_INTERNALS__.invoke(name, args)) {}

  clear() {
    this.revision++
    this.active = undefined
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
      if (Number.isFinite(next)) this.timer = setTimeout(() => this.prune(), Math.max(1, Math.min(2147483647, next - now)))
    }
  }

  private image(item: Message, manual = false) {
    const file = item.file
    const url = filePath(file?.download_url)
    const expires = file?.expires_at ? Date.parse(file.expires_at) : Infinity
    if (!url?.endsWith('/download') || file?.status !== 'available' || !(expires > Date.now()))
      throw new Error('原图已过期或不可用。')
    if (file.size_bytes > limit) throw new Error('图片超过 12 MB，请下载原图。')
    this.prune()
    const hit = this.entries.get(url)
    if (hit && hit.id === item.id &&
        (!manual || hit.progress.foreground || hit.progress.ready || Date.now() - hit.progress.lastProgress < 5000)) {
      if (manual) hit.progress.foreground = true
      return hit
    }
    if (hit) this.discard(url)
    const controller = new AbortController()
    const progress: Transfer = { lastProgress: Date.now(), received: 0, ready: false, foreground: manual }
    const entry: Entry = {
      controller, progress, size: file.size_bytes, id: item.id, until: expires,
      bytes: downloadImage(url, file.size_bytes, controller.signal, manual ? '手动' : '预载', progress)
        .then(result => result.bytes),
    }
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
    entry.bytes.then(() => {
      if (this.entries.get(url) !== entry) return
      progress.ready = true
      entry.until = Math.min(expires, Date.now() + ttl)
      trim()
      this.prune()
    }, discard)
    this.prune()
    return entry
  }

  async preview(item: Message) {
    if (item.file && item.file.size_bytes > limit) return null
    const entry = this.image(item, true)
    const bytes = await entry.bytes
    if (entry.controller.signal.aborted || entry.until <= Date.now()) throw new DownloadError('原图已失效。')
    return new Blob([bytes], { type: item.file?.mime_type || '' })
  }

  warm(items: Message[]) {
    // A live feed refresh must never let speculative work evict the user's copy.
    if (this.active) return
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

  async copy(item: Message | string, notify?: (text: string) => void) {
    const revision = ++this.revision
    this.active = undefined
    const image = typeof item !== 'string' && item.type === 'image' ? this.image(item, true) : undefined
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

    this.active = image
    const job = new ImageJob('手动', () => {
      if (!latest()) return
      for (const [url, cached] of this.entries) if (cached === image) this.discard(url)
      this.prune()
    })
    const current = () => latest() && !job.expired && !image.controller.signal.aborted && image.until > Date.now()
    try {
      job.close() // The streaming reader owns the deadline until all bytes arrive.
      image.progress.notify = text => { if (current()) notify?.(text) }
      if (!image.progress.ready) notify?.('图片下载 ' + Math.floor(image.progress.received * 100 / image.size) + '%')
      const bytes = await image.bytes
      job.resume()
      if (current()) notify?.('正在复制图片')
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
        if (image.controller.signal.aborted) return false
        if (error instanceof ApiError || error instanceof DownloadError) throw error
        throw new Error('原图下载失败，请检查网络后重试。')
      }
      throw error
    } finally {
      if (latest()) this.active = undefined
      if (this.active !== image) image.progress.notify = undefined
      job.close()
    }
  }
}
