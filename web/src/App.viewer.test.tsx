// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import App from './App'

const image = (id: string) => ({
  id, type: 'image', source_device_id: 'phone', source_device_type: 'android_master',
  created_at: '2026-12-14T00:00:00Z', batch_id: 'album',
  file: {
    id, original_filename: id + '.png', status: 'available', size_bytes: 321,
    download_url: '/files/' + id, thumbnail_url: '/thumb/' + id,
  },
})

let root: Root
let container: HTMLDivElement
let events: (type: string, data: object) => Promise<void>
let deletes: string[]
let fail: boolean
const get = (selector: string) => container.querySelector<HTMLElement>(selector)!
const click = (selector: string) => act(async () => get(selector).click())
const key = (key: string) => act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key })) })
const open = () => click('.image-tile:nth-child(2) button')
const current = () => get('.viewer-stage img')?.getAttribute('alt')

beforeEach(async () => {
  deletes = []
  fail = false
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('WebSocket', class {
    onmessage?: (message: {data: string}) => void
    constructor() {
      events = async (type, data) => {
        await act(async () => this.onmessage?.({ data: JSON.stringify({ type, data }) }))
      }
    }
    close() {}
  })
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    const json = (body: object, status = 200) => new Response(JSON.stringify(body), { status })
    if (path === '/api/v1/auth/session') return json({ authenticated: true, device_id: 'web', device_type: 'windows_browser' })
    if (path === '/api/v1/instance/info') return json({ initialized: true })
    if (path === '/api/v1/history') return json({ allowed: true })
    if (path === '/api/v1/messages?limit=50') return json({ messages: ['a', 'b', 'c'].map(image) })
    if (init.method === 'DELETE') {
      deletes.push(path)
      return fail ? json({ error: { message: '无法删除图片' } }, 403) : new Response(null, { status: 204 })
    }
    throw new Error('Unexpected request ' + path)
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => root.render(<App />))
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

it('previews the original at its actual size, downloads by name and resets zoom between images', async () => {
  await open()
  expect([...container.querySelectorAll('.viewer-actions > *')].map(e => e.textContent)).toEqual(['删除', '查看原图', '下载图片'])
  expect(get('.viewer-actions a').getAttribute('download')).toBe('b.png')
  expect(get('.viewer-actions a').getAttribute('href')).toBe('/files/b')
  await click('.viewer-actions [aria-pressed]')
  expect(get('.viewer-stage img').getAttribute('src')).toBe('/files/b')
  expect(get('.viewer-stage').classList.contains('viewer-stage--original')).toBe(true)
  await key('Escape')
  expect(get('.viewer-actions [aria-pressed]').getAttribute('aria-pressed')).toBe('false')
  await click('.viewer-actions [aria-pressed]')
  await key('ArrowRight')
  expect(current()).toBe('c.png')
  expect(get('.viewer-actions [aria-pressed]').getAttribute('aria-pressed')).toBe('false')
  await key('Escape')
  expect(get('.viewer')).toBeNull()
})

it('confirms deletion of just the displayed image and keeps the next or previous photo open', async () => {
  await open()
  await click('.viewer-delete')
  expect(get('.confirm-dialog').textContent).toContain('b.png')
  await key('ArrowRight')
  await key('Escape')
  expect(get('.confirm-dialog')).toBeNull()
  expect(current()).toBe('b.png')
  expect(deletes).toHaveLength(0)
  for (const next of ['c.png', 'a.png', undefined]) {
    await click('.viewer-delete')
    await click('.confirm-dialog .danger-button')
    expect(current()).toBe(next)
  }
  expect(deletes).toEqual(['/api/v1/messages/b','/api/v1/messages/c','/api/v1/messages/a'])
  expect(get('.viewer')).toBeNull()
  expect(get('.image-tile')).toBeNull()
})

it('keeps the target and exposes an inline error on failed deletes, with a safe cancel', async () => {
  await open()
  await click('.viewer-delete')
  fail = true
  await click('.confirm-dialog .danger-button')
  expect(get('.confirm-dialog [role="alert"]').textContent).toContain('无法删除图片')
  await click('.confirm-dialog button')
  expect(current()).toBe('b.png')
  expect(get('.confirm-dialog')).toBeNull()
})

it('tracks expirations, remote deletions and access changes without reusing stale images', async () => {
  await open()
  await events('message.deleted', { message_id: 'a' })
  expect(current()).toBe('b.png')
  expect(get('.viewer header').textContent).toContain('1 / 2')
  await events('file.expired', { message_id: 'b' })
  expect(get('.viewer-stage img').getAttribute('src')).toBe('/thumb/b')
  expect(get('.viewer-actions a')).toBeNull()
  expect(get('.viewer-actions').textContent).toContain('原图已过期')
  await click('.viewer-delete')
  await events('message.deleted', { message_id: 'b' })
  expect(get('.confirm-dialog')).toBeNull()
  expect(current()).toBe('c.png')
  await events('history.changed', { device_id: 'web', allowed: false })
  expect(get('.viewer')).toBeNull()
  expect(deletes).toHaveLength(0)
})

it('deletes only the displayed image without clearing an unrelated multi-selection', async () => {
  await click('button[aria-label="更多操作"]')
  const choose = [...container.querySelectorAll<HTMLButtonElement>('.action-panel button')].find(b => b.textContent === '选择消息')!
  await act(async () => choose.click())
  await click('.message-selection input')
  await open()
  await click('.viewer-delete')
  await click('.delete-backdrop .danger-button')
  await key('Escape')
  expect(deletes).toEqual(['/api/v1/messages/b'])
  expect(get('.selection-count')?.textContent).toContain('已选 1')
  expect(container.querySelector<HTMLInputElement>('.message-selection input')?.checked).toBe(true)
})
