import { afterEach, expect, test, vi } from 'vitest'
import { uploadBinary, canRetryUpload } from './uploadBinary'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function start() {
  vi.useFakeTimers()
  const abort = vi.fn()
  const xhr = { upload: {}, open: vi.fn(), setRequestHeader: vi.fn(), send: vi.fn(), abort }
  vi.stubGlobal('XMLHttpRequest', class { constructor() { return xhr } })
  const controller = new AbortController()
  const report = vi.fn()
  const promise = uploadBinary('/api/v1/uploads/test', new Blob(['test']), 'video/mp4', controller.signal,
    (status, code, message) => Object.assign(new Error(message), { status, code }), report)
  const req = xhr as unknown as XMLHttpRequest
  const progress = (loaded: number) => req.upload.onprogress!.call(req, { loaded, total: 1000, lengthComputable: true } as ProgressEvent<XMLHttpRequest>)
  const complete = (status: number) => {
    Object.assign(xhr, { status, response: status === 201 ? { id: 'ok' } : null })
    req.onload!.call(req, {} as ProgressEvent<XMLHttpRequest>)
  }
  return { abort, controller, promise, progress, complete, report }
}

test('slow ongoing transfer stays live and waits for a receipt', async () => {
  const task = start()
  for (const bytes of [10, 11, 999, 1000]) {
    vi.advanceTimersByTime(80_000)
    task.progress(bytes)
  }
  expect(task.report.mock.calls.flat()).toEqual([1, 99, 100])
  vi.advanceTimersByTime(110_000)
  task.complete(201)
  await expect(task.promise).resolves.toEqual({ id: 'ok' })
  expect(vi.getTimerCount()).toBe(0)
  expect(task.abort).not.toHaveBeenCalled()
})

test('repeated byte count never hides a stalled upload', async () => {
  const task = start()
  task.progress(1)
  vi.advanceTimersByTime(60_000)
  task.progress(1)
  vi.advanceTimersByTime(30_000)
  await expect(task.promise).rejects.toThrow('停滞')
  expect(task.abort).toHaveBeenCalledOnce()
})

test('missing receipt does not automatically replay the upload', async () => {
  const task = start()
  task.progress(1000)
  vi.advanceTimersByTime(120_000)
  await expect(task.promise).rejects.toThrow('回执超时')
  expect(task.abort).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

test('HTML proxy rejection needs no JSON and is not retryable', async () => {
  const task = start()
  task.complete(413)
  await expect(task.promise).rejects.toThrow('超过服务器上传限制（413）')
  expect(canRetryUpload(413)).toBe(false)
  expect(canRetryUpload(410, 'UPLOAD_EXPIRED')).toBe(false)
  expect(canRetryUpload(503)).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

test('revocation cancels once and clears timers', async () => {
  const task = start()
  task.controller.abort()
  await expect(task.promise).rejects.toMatchObject({ name: 'AbortError' })
  expect(task.abort).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})
