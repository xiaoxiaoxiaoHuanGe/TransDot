// @vitest-environment happy-dom
import { expect, test, vi } from 'vitest'
import { prepareUpload } from './uploadBody'

test('send a named document as one unmodified file part when offered by the server', async () => {
  const file = new File(['<p>示例</p>'], '示例.html', {type: 'text/html'})
  const headers = vi.fn()
  const body = prepareUpload(file, file.type, 'multipart', headers)
  expect(headers.mock.calls).toEqual([['X-File-Size', String(file.size)]])
  expect(body).toBeInstanceOf(FormData)
  const part = (body as FormData).get('file') as File
  expect(part.name).toBe(file.name)
  expect(await part.text()).toBe(await file.text())
  expect(part.type).toBe('text/html')
})

test('a legacy ticket and a thumbnail still send a raw body', () => {
  for (const mime of ['image/jpeg', 'text/html']) {
    const file = new File(['bytes'], 'example', {type: mime})
    const headers = vi.fn()
    expect(prepareUpload(file, mime, undefined, headers)).toBe(file)
    expect(headers.mock.calls).toEqual([['Content-Type', mime]])
  }
})

test('300 MiB document remains within the proxy body limit', () => {
  const file = new File([], 'large.html', { type: 'text/html' })
  Object.defineProperty(file, 'size', { value: 300 * 1024 * 1024 })
  const headers = vi.fn()
  expect(prepareUpload(file, file.type, 'multipart', headers)).toBe(file)
  expect(headers.mock.calls).toEqual([['Content-Type', 'text/html']])
})
