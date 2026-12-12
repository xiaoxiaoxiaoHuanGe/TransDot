// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import App from './App'

const auth = '/api/v1/auth/session'
const pairing = '/api/v1/pairing/sessions'
const bootstrap = '/api/v1/bootstrap/sessions'
const messages = '/api/v1/messages?limit=50'
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const unauthorized = (code = 'UNAUTHORIZED') => json({ error: { code } }, 401)
const identity = (id: string) => json({ authenticated: true, device_id: id, device_type: 'windows_browser' })
const qr = () => json({
  session_id: 'fresh', pairing_code: '123456', qr_payload: 'qr', poll_interval_seconds: 2,
  expires_at: new Date(Date.now() + 120000).toISOString(),
})

class Socket {
  static opened: Socket[] = []
  readyState = 1
  send = vi.fn()
  constructor() { Socket.opened.push(this) }
  onmessage?: (event: { data: string }) => void
  onopen?: () => void
  onclose?: () => void
  close() { this.readyState = 3; this.onclose?.() }
  revoke(id: string) { this.onmessage?.({ data: JSON.stringify({ type: 'device.revoked', data: { id } }) }) }
}

let root: Root
let container: HTMLDivElement
let paths: string[]
let routes: Record<string, () => Response | Promise<Response>>
const render = () => act(async () => { root.render(<App />) })
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const retry = () => act(async () => { container.querySelector<HTMLButtonElement>('.state-panel button')!.click() })

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('WebSocket', Socket)
  Socket.opened = []
  paths = []
  routes = {
    [auth]: () => identity('old'),
    '/api/v1/instance/info': () => json({ initialized: true }),
    '/api/v1/history': () => json({ allowed: true }),
    [messages]: () => json({ messages: [] }),
    [pairing]: qr,
    [pairing + '/fresh/status']: () => json({ status: 'pending' }),
  }
  vi.stubGlobal('fetch', async (path: string) => {
    paths.push(path)
    return routes[path]()
  })
  container = document.createElement('div')
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it.each([
  ['trusted', true, true], ['trusted', false, false], ['temporary', true, false], [undefined, true, false],
] as const)('only trusted sessions on discovery servers listen in standby (%s, %s)', async (mode, discovery, standby) => {
  routes[auth] = () => json({ authenticated: true, device_id: 'browser', authorization_mode: mode,
    authorization_expires_at: mode === 'temporary' ? new Date(Date.now() + 3600000).toISOString() : undefined })
  routes['/api/v1/instance/info'] = () => json({ capabilities: discovery ? ['lan_discovery_v1'] : [] })
  await render()
  expect(Socket.opened).toHaveLength(standby ? 2 : 1)
  if (standby) {
    const socket = Socket.opened[1]
    await act(async () => socket.onopen?.())
    expect(JSON.parse(socket.send.mock.calls.at(-1)![0])).toMatchObject({ type: 'lan.ready', data: { kind: 'web', standby: true } })
  }
  await act(async () => container.querySelector<HTMLButtonElement>('.lan-mode-command')!.click())
  expect(Socket.opened).toHaveLength(2)
  const lan = Socket.opened[1]
  if (!standby) await act(async () => lan.onopen?.())
  expect(JSON.parse(lan.send.mock.calls.at(-1)![0])).toMatchObject({ type: 'lan.ready', data: { kind: 'web', standby: false } })
  await act(async () => container.querySelector<HTMLButtonElement>('.lan-back')!.click())
  expect(lan.readyState).toBe(standby ? 1 : 3)
})

it('offers a new pairing after revocation, even in the original bootstrap tab', async () => {
  routes[auth] = () => unauthorized()
  routes['/api/v1/instance/info'] = () => json({ initialized: false })
  routes[bootstrap] = qr
  routes[bootstrap + '/fresh/status'] = () => {
    routes[auth] = () => identity('old')
    return json({ status: 'approved' })
  }
  await render()
  await act(async () => Socket.opened[0].revoke('old'))
  await retry()
  expect(paths.filter(p => p === bootstrap)).toHaveLength(1)
  expect(paths.filter(p => p === pairing)).toHaveLength(1)
  expect(container.textContent).toContain('123 456')
})

it('checks authorization when the socket closes without a revocation event', async () => {
  await render()
  routes[auth] = () => unauthorized('DEVICE_REVOKED')
  await act(async () => Socket.opened[0].close())
  await advance(2000)
  expect(container.querySelector('.state-panel button')?.textContent).toBe('重新连接')
  expect(paths).not.toContain(pairing)
  await advance(15000)
  expect(Socket.opened).toHaveLength(1)
  await retry()
  expect(container.textContent).toContain('123 456')
})

it('rechecks existing credentials on startup retry instead of making a new QR', async () => {
  routes[auth] = () => { throw new TypeError('offline') }
  await render()
  routes[auth] = () => identity('old')
  await retry()
  expect(paths).not.toContain(pairing)
  expect(Socket.opened).toHaveLength(1)
})

it('recovers an authorized session when network returns after an offline startup', async () => {
  routes[auth] = () => { throw new TypeError('offline') }
  await render()
  routes[auth] = () => identity('old')
  await act(async () => { window.dispatchEvent(new Event('online')) })
  expect(Socket.opened).toHaveLength(1)
  expect(paths).not.toContain(pairing)
})

it('recovers a login cookie issued just before losing the pairing response', async () => {
  routes[auth] = () => unauthorized()
  routes[pairing + '/fresh/status'] = () => {
    routes[auth] = () => identity('new')
    routes[pairing + '/fresh/status'] = () => unauthorized('PAIRING_INVALID')
    throw new TypeError('connection lost after response headers')
  }
  await render()
  await advance(5000)
  expect(Socket.opened).toHaveLength(1)
  expect(paths.filter(p => p === pairing)).toHaveLength(1)
})

it('keeps a valid session through a dropped socket and ignores other device revocations', async () => {
  await render()
  await act(async () => Socket.opened[0].revoke('other'))
  await act(async () => Socket.opened[0].close())
  routes[auth] = () => json({}, 503)
  await advance(900)
  routes[auth] = () => identity('old')
  await act(async () => { window.dispatchEvent(new Event('online')) })
  await advance(5000)
  expect(Socket.opened).toHaveLength(2)
  expect(paths).not.toContain(pairing)
})

it('keeps the same QR through a network failure and retries login after approval', async () => {
  routes[auth] = () => unauthorized('DEVICE_REVOKED')
  let polls = 0
  let checks = 0
  routes[pairing + '/fresh/status'] = () => {
    if (++polls === 1) throw new TypeError('offline')
    routes[auth] = () => ++checks === 1 ? json({}, 503) : identity('new')
    return json({ status: 'approved' })
  }
  await render()
  await retry()
  expect(container.textContent).toContain('123 456')
  await advance(6000)
  expect(paths.filter(p => p === pairing)).toHaveLength(1)
  expect(polls).toBe(2)
  expect(Socket.opened).toHaveLength(1)
})

it('does not overlap slow pairing polls or retry after rejection', async () => {
  routes[auth] = () => unauthorized()
  let finish!: (value: Response) => void
  const slow = new Promise<Response>(resolve => { finish = resolve })
  routes[pairing + '/fresh/status'] = () => slow
  await render()
  await advance(5000)
  await act(async () => finish(json({ status: 'rejected' })))
  await advance(5000)
  expect(paths.filter(p => p.endsWith('/status'))).toHaveLength(1)
})

it('pulls messages again after subscribing if the initial snapshot was already in flight', async () => {
  let finish!: (value: Response) => void
  routes[messages] = () => new Promise(resolve => { finish = resolve })
  await render()
  await act(async () => Socket.opened[0].onopen?.())
  routes[messages] = () => json({ messages: [] })
  await act(async () => finish(json({ messages: [] })))
  expect(paths.filter(p => p === messages)).toHaveLength(2)
})

it('limits the temporary UI and clears it at expiry even if offline', async () => {
  routes[auth] = () => json({
    authenticated: true, device_id: 'guest', authorization_mode: 'temporary',
    authorization_expires_at: new Date(Date.now() + 3600000).toISOString(),
  })
  routes['/api/v1/history'] = () => json({ allowed: false })
  await render()
  expect(container.textContent).toContain('临时授权')
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="更多操作"]')!.click())
  expect(container.textContent).not.toContain('重新绑定手机')
  expect(container.textContent).not.toContain('申请查看历史')
  await advance(3600000)
  expect(container.querySelector('.state-panel button')?.textContent).toBe('重新连接')
  expect(paths).not.toContain(pairing)
})

it('honors only this device’s expiry event and preserves trusted controls', async () => {
  routes[auth] = () => json({ authenticated: true, device_id: 'old', authorization_mode: 'trusted' })
  await render()
  const expire = (id: string) => act(async () => {
    Socket.opened[0].onmessage?.({ data: JSON.stringify({ type: 'device.expired', data: { id } }) })
  })
  await expire('other')
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="更多操作"]')!.click())
  expect(container.textContent).toContain('重新绑定手机')
  await expire('old')
  expect(container.querySelector('.state-panel button')?.textContent).toBe('重新连接')
})

it('keeps common actions visible and moves settings into a dismissible menu', async () => {
  await render()
  expect(container.textContent).not.toContain('重新绑定手机')
  for (const label of ['添加照片', '添加文件', '搜索消息']) {
    expect(container.querySelector(`button[aria-label="${label}"]`)).toBeTruthy()
  }
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="更多操作"]')!.click())
  expect(container.textContent).toContain('批量下载')
  await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
  expect(container.textContent).not.toContain('批量下载')
})

it('opens search from the keyboard and can leave a search context for the latest messages', async () => {
  const item = { id: '1', source_device_id: 'phone', source_device_type: 'android_master', type: 'text', text_content: '历史内容'.repeat(60) + 'old', created_at: new Date().toISOString() }
  routes['/api/v1/search?q=old'] = () => json({ results: [item] })
  routes['/api/v1/messages/1/context'] = () => json({ target_message_id: '1', messages: [item] })
  await render()
  await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true })) })
  const field = container.querySelector<HTMLInputElement>('.search-form input')!
  expect(field).toBeTruthy()
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'old')
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => { container.querySelector<HTMLFormElement>('.search-form')!.requestSubmit() })
  expect(container.querySelector('.search-result mark')?.textContent).toBe('old')
  expect(container.querySelector('.search-result')!.textContent!.length).toBeLessThan(180)
  await act(async () => container.querySelector<HTMLButtonElement>('.search-result')!.click())
  expect(container.textContent).toContain('历史内容')
  routes[messages] = () => json({ messages: [{ ...item, id: '2', text_content: '最新消息' }] })
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="回到最新消息"]')!.click())
  expect(container.textContent).toContain('最新消息')
  expect(container.textContent).not.toContain('历史内容')
})
