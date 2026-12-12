// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import App from './App'

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status })
const message = (id: string, text: string) => ({
  id, type: 'text', source_device_id: 'computer', source_device_type: 'windows_browser',
  text_content: text, created_at: '2026-12-13T00:00:00Z', revision: 3,
})

let root: Root
let container: HTMLDivElement
let input: HTMLTextAreaElement
let writes: { path: string, method?: string, text: string, revision?: number }[]
let respond: (value: Response) => void

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('WebSocket', class { close() {} })
  writes = []
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (path === '/api/v1/auth/session') return json({ authenticated: true, device_id: 'computer', device_type: 'windows_browser' })
    if (path === '/api/v1/instance/info') return json({ initialized: true, capabilities: ['message_edit_v1'] })
    if (path === '/api/v1/history') return json({ allowed: true })
    if (path === '/api/v1/messages?limit=50') return json({ messages: [message('existing', '旧消息')] })
    if (init.method === 'POST' || init.method === 'PATCH') {
      writes.push({ path, method: init.method, ...JSON.parse(String(init.body)) })
      return new Promise<Response>((resolve) => { respond = resolve })
    }
    throw new Error('Unexpected request ' + path)
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => root.render(<App />))
  input = container.querySelector('textarea')!
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

const typeText = (text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text)
  input.dispatchEvent(new Event('input', { bubbles: true }))
})

async function enter(options: KeyboardEventInit = {}, keyCode = 13) {
  const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options })
  Object.defineProperty(event, 'keyCode', { value: keyCode })
  await act(async () => { input.dispatchEvent(event) })
  return event.defaultPrevented
}

it('lets the IME accept a candidate and Shift+Enter insert a line break without sending', async () => {
  await typeText('中文')
  expect(await enter({ isComposing: true })).toBe(false)
  expect(await enter({}, 229)).toBe(false)
  expect(await enter({ shiftKey: true })).toBe(false)
  expect(writes).toEqual([])
  expect(input.value).toBe('中文')
})

it('clears the submitted message immediately and leaves the next draft intact when the response arrives', async () => {
  await typeText('第一条')
  expect(await enter()).toBe(true)
  expect(input.value).toBe('')
  await typeText('第二条')
  await act(async () => respond(json(message('first', '第一条'))))
  expect(input.value).toBe('第二条')
  await enter()
  expect(writes.map(write => write.text)).toEqual(['第一条', '第二条'])
  await act(async () => respond(json(message('second', '第二条'))))
  expect(input.value).toBe('')
})

it('restores an unsent draft after a failed button submission', async () => {
  await typeText('待发送')
  await act(async () => container.querySelector<HTMLButtonElement>('.send-button')!.click())
  expect(input.value).toBe('')
  await act(async () => respond(json({ error: { message: '发送失败' } }, 503)))
  expect(input.value).toBe('待发送')
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('发送失败')
})

it('keeps a new draft as well as the unsent message after an error', async () => {
  await typeText('未发出')
  await enter()
  await typeText('继续输入')
  await act(async () => respond(json({ error: { message: '发送失败' } }, 503)))
  expect(input.value).toBe('未发出\n继续输入')
  expect(writes).toHaveLength(1)
})

it('preserves the draft when editing, cancelling and then saving an older message', async () => {
  const edit = async () => {
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="更多消息操作"]')!.click())
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="编辑文本"]')!.click())
  }
  await typeText('保留这条草稿')
  await edit()
  expect(input.value).toBe('旧消息')
  await typeText('改动')
  await act(async () => container.querySelector<HTMLButtonElement>('.composer-edit-state button')!.click())
  expect(input.value).toBe('保留这条草稿')
  await edit()
  await typeText('修订')
  await enter()
  expect(writes).toEqual([{ path: '/api/v1/messages/existing', method: 'PATCH', text: '修订', revision: 3 }])
  await act(async () => respond(json(message('existing', '修订'))))
  expect(input.value).toBe('保留这条草稿')
})
