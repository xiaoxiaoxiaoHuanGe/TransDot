import { ApiError } from './api'
import { recordImageEvent } from './imageJob'

const maxBytes = 12 * 1024 * 1024
const totalBudget = 180_000
export type Transfer = {
  received: number
  lastProgress: number
  ready: boolean
  foreground: boolean
  notify?: (text: string) => void
}
export class DownloadError extends Error {}

// A header deadline bounds connection setup. Each new chunk refreshes the idle
// deadline, never the overall budget. Partial bytes live only inside this job.
export async function downloadImage(url: string, size: number, signal: AbortSignal,
  mode: '自动' | '手动' | '预载', progress?: Transfer) {
  if (!Number.isSafeInteger(size) || size <= 0 || size > maxBytes) throw new DownloadError('图片大小无效。')
  const started = Date.now()
  let offset = 0, validator = '', type = ''
  let bytes: Uint8Array<ArrayBuffer> | undefined
  const report = (event: string, attempt: number, status: number) => {
    recordImageEvent([mode, '下载', event, '第' + attempt + '次', status ? 'HTTP ' + status : '未收到响应',
      offset + '/' + size + ' B', Date.now() - started + 'ms'])
  }
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (signal.aborted) throw new DownloadError('下载已取消。')
    const controller = new AbortController()
    let reject!: (reason: Error) => void
    // Keep only the active read's reject callback, even with thousands of tiny chunks.
    const wait = <T>(pending: Promise<T>) => new Promise<T>((resolve, fail) => {
      reject = fail
      pending.then(resolve, fail)
    })
    let timer: ReturnType<typeof setTimeout>
    let status = 0, stalled = false
    const cancel = () => {
      reject?.(new DownloadError('图片下载超时，请重试。'))
      controller.abort()
    }
    const arm = (ms: number) => {
      clearTimeout(timer)
      const remaining = started + totalBudget - Date.now()
      if (remaining <= 0) {
        stalled = true
        throw new DownloadError('图片下载超时，请重试。')
      }
      timer = setTimeout(() => { stalled = true; cancel() }, Math.min(remaining, ms))
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      arm(10_000)
      const headers: Record<string, string> = {}
      if (offset && validator) {
        headers.Range = 'bytes=' + offset + '-'
        headers['If-Range'] = validator
      } else offset = 0
      const res = await wait(fetch(url, {
        credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal, headers,
      }))
      status = res.status
      if (!res.ok) throw new ApiError(status, '', '原图下载失败，请重试。')
      const mime = res.headers.get('content-type')?.split(';')[0].toLowerCase() || ''
      if (!mime.startsWith('image/') || !res.body) throw new DownloadError('原图格式不可用，请下载原图。')
      if (status === 206) {
        if (!headers.Range || mime !== type || res.headers.get('content-range') !== 'bytes ' + offset + '-' + (size - 1) + '/' + size ||
            (res.headers.get('etag') !== validator && res.headers.get('last-modified') !== validator))
          throw new DownloadError('续传校验失败，请重新复制。')
      } else {
        offset = 0
        type = mime
        const etag = res.headers.get('etag')
        validator = etag?.startsWith('"') ? etag : res.headers.get('last-modified') || ''
      }
      bytes ??= new Uint8Array(size)
      const reader = res.body.getReader()
      arm(12_000)
      let percent = -1
      while (true) {
        const chunk = await wait(reader.read())
        if (chunk.done) break
        if (!chunk.value.length) continue
        if (offset + chunk.value.length > size) throw new DownloadError('图片大小不符，请重新复制。')
        bytes.set(chunk.value, offset)
        offset += chunk.value.length
        if (progress) {
          progress.lastProgress = Date.now()
          progress.received = offset
          const next = Math.floor(offset * 100 / size)
          if (percent !== next) progress.notify?.('图片下载 ' + next + '%')
          percent = next
        }
        arm(12_000)
      }
      if (offset !== size) throw new TypeError('truncated')
      if (attempt > 1) report('恢复', attempt, status)
      return { bytes, type }
    } catch (error) {
      controller.abort()
      if (signal.aborted) throw new DownloadError('下载已取消。')
      const temporary = stalled || error instanceof TypeError || (error instanceof Error && error.message === 'Failed to fetch') ||
        [408, 500, 502, 503, 504].includes(status)
      const retry = temporary && attempt === 1 && Date.now() - started < totalBudget && (!progress || progress.foreground)
      report((stalled ? '停滞' : '失败') + (retry ? '，重试' : ''), attempt, status)
      if (!retry) {
        if (stalled) throw new DownloadError('图片下载超时，请重试。')
        throw error
      }
      progress?.notify?.('图片下载重试中')
    } finally {
      clearTimeout(timer!)
      signal.removeEventListener('abort', cancel)
    }
  }
  throw new DownloadError('图片下载失败，请重试。')
}
