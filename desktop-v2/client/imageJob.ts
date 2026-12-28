// Shared by the panel and background receiver. Never persist payloads, URLs or raw exceptions.
type Stage = '权限检查' | '下载' | '排队' | '转换' | '浏览器写入' | '系统写入'
const diagnostics: string[] = []
export function imageDiagnostics() { return diagnostics.slice() }

export function recordImageEvent(fields: (string | number)[]) {
  if (diagnostics.length >= 32) diagnostics.shift()
  diagnostics.push([new Date().toTimeString().slice(0, 8), ...fields].filter(Boolean).join(' '))
}

export class ImageJob {
  stage: Stage = '下载'
  expired = false
  private attempt = 0
  private readonly start = Date.now()
  private timer?: ReturnType<typeof setTimeout>
  private readonly deadline: Promise<never>

  constructor(private readonly mode: '手动' | '自动', private readonly abort: () => void) {
    let rejectTimeout!: (reason: Error) => void
    this.deadline = new Promise<never>((_, reject) => { rejectTimeout = reject })
    this.rejectTimeout = rejectTimeout
    this.resume()
  }

  private readonly rejectTimeout: (error: Error) => void
  resume() {
    this.close()
    this.timer = setTimeout(() => {
      this.expired = true
      this.record('超时')
      this.rejectTimeout(new Error('图片' + this.stage + '超时，请重试。'))
      this.abort()
    }, 20_000)
  }

  // Race both queue admission and the running task so the queue also recovers.
  wait<T>(work: Promise<T>) { return Promise.race([work, this.deadline]) }
  close() { clearTimeout(this.timer) }

  record(result: '超时' | '失败' | '重试' | '恢复' | '转原生', code = '') {
    recordImageEvent([this.mode, this.stage, result, this.attempt ? '第' + this.attempt + '次' : '',
      Date.now() - this.start + 'ms', code])
  }

  async native(write: () => Promise<unknown>, current: () => boolean) {
    this.stage = '系统写入'
    for (const delay of [0, 120, 360]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay))
      if (this.expired || !current()) return false
      this.attempt++
      try {
        await write()
        if (this.expired || !current()) return false
        if (delay) this.record('恢复')
        return true
      } catch (error) {
        if (this.expired || !current()) return false
        const reason = typeof error === 'string' ? error : ''
        const code = reason.match(/(?:os error |Win32 |error code: )(\d{1,10})/)?.[1]
        const busy = /剪贴板暂时被占用|held by another party/.test(reason)
        const transient = busy || /系统未能写入剪贴板|SetClipboardData failed|Failed to empty the clipboard/.test(reason)
        const retry = transient && this.attempt < 3
        const detail = code ? 'Win32 ' + code : busy ? 'busy' : ''
        this.record(retry ? '重试' : '失败', detail)
        if (!retry) {
          if (busy) throw new Error('剪贴板暂时被占用，请稍后重试。')
          if (transient) throw new Error('图片写入失败，已尝试 3 次。' + (code ? '（Win32 ' + code + '）' : ''))
          if (/^(无法解析图片|图片超过|图片不可用|图片格式无效)/.test(reason)) throw new Error(reason)
          throw new Error('图片复制失败，请稍后重试。')
        }
      }
    }
    return false
  }
}
