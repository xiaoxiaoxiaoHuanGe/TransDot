import { prepareUpload } from './uploadBody'

export const oversized = '超过服务器上传限制（413），请缩小文件。'

export function canRetryUpload(status: number, code?: string) {
  return status !== 413 && !['FILE_TOO_LARGE', 'BATCH_TOO_LARGE', 'UPLOAD_EXPIRED'].includes(code || '')
}

export function uploadBinary<T>(
  path: string, body: Blob, contentType: string, signal: AbortSignal,
  errorFor: (status: number, code: string, message: string) => Error,
  onProgress?: (percent: number) => void, format?: 'multipart',
): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    if (!/^\/api\/v1\/uploads\/[\w-]+(\/thumbnail)?$/.test(path)) throw new Error('上传地址无效。')
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', path)
    xhr.responseType = 'json'
    xhr.withCredentials = true
    xhr.setRequestHeader('Accept', 'application/json')
    const payload = prepareUpload(body, contentType, format, (key, value) => xhr.setRequestHeader(key, value))
    let timer: ReturnType<typeof setTimeout>
    let loaded = 0
    let percent = -1
    let done = false
    const cancel = () => {
      finish()
      reject(new DOMException('上传已取消', 'AbortError'))
      xhr.abort()
    }
    function finish() {
      done = true
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
    }
    // Limit inactivity, never total transfer time. A missing receipt may hide a successful upload.
    function arm(receipt: boolean) {
      clearTimeout(timer)
      timer = setTimeout(() => {
        finish()
        reject(new Error(receipt ? '回执超时，请先检查是否已发送。' : '上传停滞，请检查网络后重试。'))
        xhr.abort()
      }, receipt ? 120_000 : 90_000)
    }
    function report(value: number) {
      if (value !== percent) onProgress?.(value)
      percent = value
    }
    xhr.upload.onprogress = e => {
      if (done || e.loaded <= loaded) return
      loaded = e.loaded
      const complete = e.lengthComputable && loaded >= e.total
      arm(complete)
      if (e.lengthComputable && e.total) report(complete ? 100 : Math.floor(100 * loaded / e.total))
    }
    xhr.upload.onload = () => {
      if (done) return
      arm(true)
      report(100)
    }
    xhr.onerror = () => {
      finish()
      reject(new Error(percent === 100 ? '连接中断，请先检查是否已发送。' : '网络中断，请检查网络后重试。'))
    }
    xhr.onabort = () => {
      finish()
      reject(new DOMException('上传已取消', 'AbortError'))
    }
    xhr.onload = () => {
      if (done) return
      finish()
      if (xhr.status >= 200 && xhr.status < 300) return resolve(xhr.response)
      const error = xhr.response?.error
      const fallback = xhr.status === 403 ? '上传被拒绝（403），请检查服务器的文件上传策略。' : '上传失败（HTTP ' + xhr.status + '）'
      reject(errorFor(xhr.status, error?.code || '', xhr.status === 413 ? oversized : error?.message || fallback))
    }
    signal.addEventListener('abort', cancel, { once: true })
    arm(false)
    try { xhr.send(payload) } catch (error) {
      finish()
      reject(error)
    }
  })
}
