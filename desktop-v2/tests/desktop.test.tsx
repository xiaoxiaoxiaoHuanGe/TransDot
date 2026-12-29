import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import React, { act } from 'react'
import type { Root } from 'react-dom/client'

const view = new Window({ url: 'https://example.test/.transdot/panel' })
for (const [key, value] of Object.entries({
  window: view,
  document: view.document,
  navigator: view.navigator,
  location: view.location,
  HTMLElement: view.HTMLElement,
  Node: view.Node,
  Element: view.Element,
  HTMLTextAreaElement: view.HTMLTextAreaElement,
  HTMLInputElement: view.HTMLInputElement,
  CustomEvent: view.CustomEvent,
  Event: view.Event,
  KeyboardEvent: view.KeyboardEvent,
  localStorage: view.localStorage,
  matchMedia: view.matchMedia.bind(view),
  IS_REACT_ACT_ENVIRONMENT: true,
}))
  Object.defineProperty(globalThis, key, { configurable: true, value })
let root: Root
let host: HTMLDivElement
const messages = [
  {
    id: 'a',
    type: 'text',
    source_device_id: 'phone',
    source_device_type: 'android_master',
    text_content: '第一条文字',
    created_at: '2026-12-11T08:00:00Z',
    revision: 1,
  },
  {
    id: 'b',
    type: 'text',
    source_device_id: 'pc',
    source_device_type: 'windows_browser',
    text_content: '今天的清单',
    created_at: '2026-12-12T09:00:00Z',
    revision: 1,
  },
  {
    id: 'c',
    type: 'file',
    source_device_id: 'pc',
    source_device_type: 'windows_browser',
    created_at: '2026-12-12T09:01:00Z',
    file: {
      original_filename: '清单.pdf',
      size_bytes: 25040,
      status: 'available',
      download_url: '/api/v1/files/doc/download',
    },
  },
]
const identity = {
  authenticated: true,
  device_id: 'pc',
  display_name: '工作电脑',
  authorization_mode: 'trusted',
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
let panel: { quick: boolean; pinned: boolean; copyEnabled: boolean; shortcut: string }
let actions: string[], written: string[], copied: string[], starts: number, stopped: number, refreshed: number
let emit: (event: string, data?: any) => void
let routes: Record<string, (method: string, body?: any) => Response | Promise<Response>>
const mount = async () => {
  const { createRoot } = await import('react-dom/client')
  const { Desktop } = await import('../client/Desktop')
  root = createRoot(host)
  await act(async () => root.render(<Desktop />))
}
const byLabel = (label: string) => host.querySelector<HTMLButtonElement>('[aria-label="' + label + '"]')
const click = async (label: string) => {
  const target = byLabel(label)
  assert.ok(target, 'missing ' + label + ' in ' + host.textContent?.slice(0, 240))
  await act(async () => target.click())
}
const input = () => host.querySelector<HTMLTextAreaElement>('textarea')!
const enterText = async (value: string, el: HTMLTextAreaElement | HTMLInputElement = input()) => {
  const type = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement
  await act(async () => {
    Object.getOwnPropertyDescriptor(type.prototype, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const key = async (code: string, options: KeyboardEventInit = {}, target: EventTarget = input()) => {
  const evt = new KeyboardEvent('keydown', { key: code, bubbles: true, cancelable: true, ...options })
  await act(async () => {
    target.dispatchEvent(evt)
  })
  return evt
}
const mode = async (quick: boolean) => {
  panel.quick = quick
  await act(async () => {
    window.dispatchEvent(new CustomEvent('tdot-panel', { detail: { ...panel, focus: true } }))
  })
}

beforeEach(() => {
  view.document.body.innerHTML = ''
  host = document.createElement('div')
  document.body.append(host)
  panel = { quick: false, pinned: false, copyEnabled: true, shortcut: 'Ctrl+Alt+T' }
  actions = []
  written = []
  copied = []
  starts = 0
  stopped = 0
  refreshed = 0
  localStorage.clear()
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async () => { throw new Error('Document is not focused') } },
  })
  Object.assign(window, {
    __TAURI_INTERNALS__: {
      invoke: async (name: string, { action, text }: any = {}) => {
        if (name === 'manual_copy_text') { copied.push(text); return }
        if (name === 'panel_action') {
          actions.push(action)
          if (action === 'expand') panel.quick = false
          if (action === 'pin') panel.pinned = !panel.pinned
          return { ...panel }
        }
        throw new Error('unexpected command ' + name)
      },
    },
    __transdotDesktopReceiver: {
      start(id: string, fn: typeof emit) {
        assert.equal(id, 'pc')
        starts++
        emit = fn
        emit('snapshot', { messages })
        emit('connection', true)
      },
      stop() {
        stopped++
      },
      refresh() {
        refreshed++
      },
    },
  })
  routes = {
    '/api/v1/auth/session': () => json(identity),
    '/api/v1/instance/info': () =>
      json({ initialized: true, capabilities: ['message_edit_v1', 'history_access_v1'] }),
    '/api/v1/history': () => json({ allowed: true, device_id: 'pc' }),
    '/api/v1/messages/text': (_, body) => {
      written.push(body.text)
      return json(
        { ...messages[1], id: 'd', text_content: body.text, created_at: new Date().toISOString() },
        201
      )
    },
  }
  globalThis.fetch = async (path, init = {}) => {
    const fn = routes[String(path)]
    assert.ok(fn, 'unexpected request ' + path)
    return fn(init.method || 'GET', init.body ? JSON.parse(String(init.body)) : undefined)
  }
})
afterEach(async () => {
  if (root) await act(async () => root.unmount())
  host.remove()
})

function simulateLanServer() {
  const sockets: any[] = []
  class LocalSocket {
    readyState = 1
    sent: any[] = []
    constructor() {
      sockets.push(this)
      queueMicrotask(() => this.onopen?.())
    }
    send(value: string) { this.sent.push(JSON.parse(value)) }
    close() { this.readyState = 3 }
  }
  globalThis.WebSocket = LocalSocket as any
  return sockets
}

test('trusted computers wait for a phone before the user opens LAN, reuse the socket, and stop on revocation', async () => {
  const sockets = simulateLanServer()
  routes['/api/v1/instance/info'] = () => json({ capabilities:['lan_discovery_v1'] })
  await mount()
  assert.equal(sockets.length,1)
  assert.deepEqual(sockets[0].sent[0].data,{kind:'desktop',standby:true})
  await click('局域网快传')
  assert.equal(sockets.length,1)
  assert.deepEqual(sockets[0].sent.at(-1).data,{kind:'desktop',standby:false})
  assert.ok(byLabel('打开下载文件夹'))
  assert.equal(host.querySelector<HTMLButtonElement>('.lan .primary')?.disabled,false)
  await key('Escape')
  assert.equal(sockets[0].sent.at(-1).data.standby,true)
  await act(async () => emit('invalid'))
  assert.equal(sockets[0].readyState,3)
})

for (const temporary of [true,false]) {
  test((temporary?'temporary authorization':'legacy server')+' connects only inside LAN', async () => {
    const sockets = simulateLanServer()
    if (temporary) {
      routes['/api/v1/auth/session'] = () => json({...identity, authorization_mode:'temporary',
        authorization_expires_at:new Date(Date.now()+3600000).toISOString()})
      routes['/api/v1/instance/info'] = () => json({capabilities:['lan_discovery_v1']})
    }
    await mount()
    assert.equal(sockets.length,0)
    await click('局域网快传')
    assert.equal(sockets.length,1)
    assert.equal(sockets[0].sent[0].type,'lan.ready')
    if (temporary) assert.equal(sockets[0].sent[0].data.standby,false)
    assert.ok(byLabel('打开下载文件夹'))
    await key('Escape')
    assert.equal(sockets[0].readyState,3)
  })
}

test('desktop LAN defaults to Downloads, allows a custom folder and can reset it', async () => {
  simulateLanServer()
  const folder={kind:'directory',name:'收件箱',queryPermission:async ()=>'granted'}
  Object.assign(window,{showDirectoryPicker:async()=>folder})
  await mount()
  await click('局域网快传')
  await click('更改接收文件夹')
  assert.match(host.textContent!,/收件箱/)
  await click('恢复系统下载文件夹')
  assert.ok(byLabel('打开下载文件夹'))
  assert.doesNotMatch(host.textContent!,/收件箱/)
})

test('the Downloads writer preserves binary views, ordered offsets, completion and abort', async () => {
  const {downloadSink} = await import('../client/Lan')
  const calls: any[] = []
  window.__TAURI_INTERNALS__.invoke = async (name, payload, options) => {
    calls.push({name,payload,options})
    if (name === 'lan_begin') return {id:'ticket',name:'包 (1).zip'} as any
    return undefined as any
  }
  const data = new Uint8Array([99,1,2,3,4,5])
  const offer = {name:'包.zip',size:5,mime:'application/zip'}
  const writer = await downloadSink.open(offer)
  assert.equal(writer.name,'包 (1).zip')
  await writer.write(data.subarray(1,4))
  await writer.write(data.subarray(4))
  await writer.close()
  const cancelled = await downloadSink.open(offer)
  await cancelled.abort()
  assert.deepEqual(calls.map(x => x.name),['lan_begin','lan_append','lan_append','lan_finish','lan_begin','lan_abort'])
  assert.deepEqual(calls[1].payload,new Uint8Array([1,2,3]))
  assert.deepEqual(calls[2].options.headers,{'x-tdot-file':'ticket','x-tdot-offset':'3'})
  assert.deepEqual(calls[3].payload,{id:'ticket'})
})

test('a single newest-first list lets the user copy and filter without any chat bubbles', async () => {
  await mount()
  assert.ok(input())
  assert.ok(host.textContent!.indexOf('今天的清单') < host.textContent!.indexOf('第一条文字'))
  assert.equal(host.querySelector('.message-bubble'), null)
  await click('复制文字')
  assert.deepEqual(copied, ['今天的清单'])
  await click('只看文字')
  assert.doesNotMatch(host.textContent!, /清单\.pdf/)
  assert.match(host.textContent!, /第一条文字/)
})

test('opening quick mode focuses the same draft, supports paste, and expands without reconnecting', async () => {
  await mount()
  await enterText('未发的草稿')
  await mode(true)
  assert.equal(document.activeElement, input())
  assert.equal(input().value, '未发的草稿')
  await click('展开主窗口')
  assert.ok(actions.includes('expand'))
  assert.equal(input().value, '未发的草稿')
  assert.equal(starts, 1)
})

test('quick send waits for server success, guards IME and Shift+Enter, Esc returns to the last app', async () => {
  await mount()
  await mode(true)
  await enterText('中文输入')
  await key('Enter', { isComposing: true })
  await key('Enter', { shiftKey: true })
  assert.equal(written.length, 0)
  await key('Enter')
  assert.deepEqual(written, ['中文输入'])
  assert.equal(input().value, '')
  assert.equal(actions.at(-1), 'hide')
  await mode(true)
  await enterText('保留我')
  await key('Escape')
  assert.equal(actions.at(-1), 'hide')
  assert.equal(input().value, '保留我')
})

test('quick records scroll beyond three, right click copies or shows full text without expanding', async () => {
  await mount()
  await mode(true)
  await act(async () => emit('message.created', {...messages[1], id:'extra', created_at:new Date().toISOString()}))
  assert.equal(host.querySelectorAll('[data-record]').length,4)
  const openMenu = async () => {
    const event = new view.MouseEvent('contextmenu', {bubbles:true, cancelable:true,clientX:25,clientY:260})
    await act(async () => { host.querySelector('[data-record]')!.dispatchEvent(event as any) })
    assert.equal(event.defaultPrevented,true)
    return [...host.querySelectorAll<HTMLButtonElement>('.flyout-panel button')]
  }
  const buttons = await openMenu()
  assert.deepEqual(buttons.map(b => b.textContent),['复制文字','查看全文'])
  await act(async () => buttons[0].click())
  assert.deepEqual(copied,['今天的清单'])
  const more = await openMenu()
  await act(async () => more[1].click())
  assert.ok(host.querySelector('.full-text'))
  assert.equal(actions.includes('expand'), false)
  assert.equal(actions.includes('hide'), false)
})

test('large quick histories mount a bounded window without losing keyboard access to either end', async () => {
  await mount()
  await mode(true)
  const items = Array.from({length: 60}, (_, i) => ({
    ...messages[0], id: 'entry'+i, text_content: '正文'+i, created_at: new Date(1700000000000+i).toISOString(),
  }))
  await act(async () => emit('snapshot', {messages:items}))
  assert.ok(host.querySelectorAll('[data-record]').length < 40)
  await key('ArrowDown')
  assert.equal(document.activeElement?.getAttribute('data-record'), 'entry59')
  await key('End', {}, document.activeElement!)
  assert.equal(document.activeElement?.getAttribute('data-record'), 'entry0')
  await key('Home', {}, document.activeElement!)
  assert.equal(document.activeElement?.getAttribute('data-record'), 'entry59')
  await key('ArrowUp', {}, document.activeElement!)
  assert.ok(document.activeElement === input())
})

test('an older snapshot cannot roll back an edit and a missing record is removed', async () => {
  await mount()
  await act(async () => emit('message.updated', { ...messages[0], revision:4, text_content:'保留最新编辑' }))
  await act(async () => emit('snapshot', { messages:[messages[0]] }))
  assert.match(host.textContent!,/保留最新编辑/)
  assert.equal(host.querySelector('[data-record="b"]'),null)
})

test('ignores older revisions in live edits and applies the next newer one', async () => {
  await mount()
  const update = async (revision: number) => act(async () =>
    emit('message.updated', { ...messages[0], revision, text_content: '版本' + revision }))
  await update(5)
  await update(3)
  assert.match(host.textContent!, /版本5/)
  await update(6)
  assert.match(host.textContent!, /版本6/)
})

test('manual quick copy stays open, even with automatic copying disabled', async () => {
  panel.copyEnabled = false
  await mount()
  await mode(true)
  await enterText('保留草稿')
  await click('复制文字')
  await click('复制文件名')
  assert.deepEqual(copied, ['今天的清单', '清单.pdf'])
  assert.equal(actions.includes('hide'), false)
  assert.equal(input().value, '保留草稿')
})

test('switching focus while the original downloads does not block native copy or dismiss quick send', async () => {
  await mount()
  await mode(true)
  let finish!: (response: Response) => void
  const url = '/api/v1/files/photo/download'
  const data = new Promise<Response>(resolve => { finish = resolve })
  routes[url] = () => data
  const previous = window.__TAURI_INTERNALS__.invoke
  const images: number[][] = []
  window.__TAURI_INTERNALS__.invoke = (async (name: string, args: any) => {
    if (name === 'manual_copy_image') { images.push([...args]); return }
    return previous(name, args)
  }) as typeof previous
  await act(async () => {
    emit('message.created', { ...messages[2], id: 'photo', type: 'image', created_at: new Date().toISOString(),
      file: { status:'available', original_filename:'photo.jpg', size_bytes:3, download_url:url } })
  })
  await click('复制图片')
  assert.ok(byLabel('正在复制'))
  await act(async () => {
    window.dispatchEvent(new Event('blur'))
    finish(new Response(new Uint8Array([1,2,3]), {headers:{'Content-Type':'image/jpeg'}}))
    await new Promise(resolve => setTimeout(resolve, 20))
  })
  assert.deepEqual(images, [[1,2,3]])
  assert.ok(host.querySelector('.copied'))
  assert.equal(actions.includes('hide'),false)
})

test('shared history uses original order and stays read-only on the target', async () => {
  await mount()
  const item = { ...messages[0], id:'shared', shared_history:true, created_at:'2025-02-01T01:00:00Z' }
  await act(async () => { emit('message.shared',item); emit('message.shared',item) })
  const records = [...host.querySelectorAll('[data-record]')]
  assert.equal(records.length,4)
  assert.equal(records.at(-1)?.getAttribute('data-record'),'shared')
  await act(async () => {records.at(-1)!.dispatchEvent(new view.MouseEvent('contextmenu',{bubbles:true}) as any)})
  assert.deepEqual([...host.querySelectorAll('.flyout-panel button')].map(b=>b.textContent),['复制文字','查看全文'])
  await act(async () => emit('message.deleted',{message_id:'shared'}))
  assert.equal(host.querySelector('[data-record=shared]'),null)
})

test('failed send does not dismiss quick mode or lose either draft', async () => {
  let reply!: (r: Response) => void
  routes['/api/v1/messages/text'] = () =>
    new Promise((resolve) => {
      reply = resolve
    })
  await mount()
  await mode(true)
  await enterText('第一行')
  await key('Enter')
  await enterText('第二行')
  await act(async () => reply(json({}, 503)))
  assert.equal(input().value, '第一行\n第二行')
  assert.equal(actions.includes('hide'), false)
  assert.ok(host.querySelector('[role=alert]'))
})

test('a late response cannot hide the user’s second draft or an expanded panel', async () => {
  let reply!: (r: Response) => void
  routes['/api/v1/messages/text'] = () =>
    new Promise((resolve) => {
      reply = resolve
    })
  await mount()
  await mode(true)
  await enterText('一')
  await key('Enter')
  await enterText('二')
  await mode(false)
  await act(async () => reply(json(messages[1])))
  assert.equal(input().value, '二')
  assert.equal(actions.includes('hide'), false)
})

test('Ctrl+F searches, Escape exits search before hiding, Ctrl+Enter copies the current result from search', async () => {
  await mount()
  routes['/api/v1/search?q=' + encodeURIComponent('清单')] = () => json({ results: [messages[1]] })
  await key('f', { ctrlKey: true })
  const field = host.querySelector<HTMLInputElement>('input[type=search]')!
  assert.equal(document.activeElement, field)
  await enterText('清单', field)
  await key('Enter', { ctrlKey: true }, field)
  assert.deepEqual(copied, ['今天的清单'])
  await key('Escape', {}, field)
  assert.equal(host.querySelector('input[type=search]'), null)
  assert.equal(actions.includes('hide'), false)
})

test('manual-only text is visible, updates only once, and is removed on revoke', async () => {
  await mount()
  const msg = {
    ...messages[0],
    id: 'guest',
    text_content: '临时设备内容',
    source_authorization_mode: 'temporary',
  }
  await act(async () => {
    emit('message.created', msg)
    emit('message.created', msg)
  })
  assert.equal(host.textContent!.split('临时设备内容').length, 2)
  assert.deepEqual(copied, [])
  await act(async () => emit('invalid'))
  assert.equal(stopped, 1)
  assert.doesNotMatch(host.textContent!, /临时设备内容|今天的清单/)
  assert.ok(byLabel('重新连接'))
})

test('pairing is explicit after revocation and starts a single new session', async () => {
  let created = 0
  routes['/api/v1/auth/session'] = () => json({ error: { code: 'DEVICE_REVOKED' } }, 401)
  routes['/api/v1/pairing/sessions'] = () => {
    created++
    return json({
      session_id: 'test',
      qr_payload: 'demo',
      pairing_code: '123456',
      expires_at: new Date(Date.now() + 120000).toISOString(),
    })
  }
  routes['/api/v1/pairing/sessions/test/status'] = () => json({ status: 'pending' })
  await mount()
  assert.equal(created, 0)
  await click('重新连接')
  assert.equal(created, 1)
  assert.ok(host.textContent!.includes('123 456'))
  assert.equal(starts, 0)
})

test('temporary device never exposes rebind or history escalation', async () => {
  routes['/api/v1/auth/session'] = () =>
    json({
      ...identity,
      authorization_mode: 'temporary',
      authorization_expires_at: new Date(Date.now() + 3600000).toISOString(),
    })
  routes['/api/v1/history'] = () => json({ allowed: false })
  await mount()
  assert.match(host.textContent!, /临时/)
  await click('更多操作')
  assert.doesNotMatch(host.textContent!, /重新绑定手机|申请查看历史/)
})

test('an expired session is locked and its draft never appears in a new identity', async () => {
  routes['/api/v1/auth/session'] = () =>
    json({
      ...identity,
      authorization_mode: 'temporary',
      authorization_expires_at: new Date(Date.now() - 5000).toISOString(),
    })
  await mount()
  await act(async () => {
    window.dispatchEvent(new Event('focus'))
  })
  assert.equal(input(), null)
  assert.ok(byLabel('重新连接'))
})

test('large pasted batches are rejected before any files are uploaded', async () => {
  await mount()
  const paste = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(paste, 'clipboardData', {
    value: { items: [], files: Array.from({ length: 21 }, (_, i) => new view.File(['demo'], i + '.txt')) },
  })
  await act(async () => {
    input().dispatchEvent(paste)
  })
  assert.match(host.querySelector('[role=alert]')!.textContent!, /20/)
  assert.equal(paste.defaultPrevented, true)
})

test('search and open details are cleared when history permission changes', async () => {
  await mount()
  await click('查看全文')
  assert.ok(host.querySelector('dialog'))
  await act(async () => emit('history.changed', { device_id: 'pc', allowed: false, status: 'pending' }))
  assert.doesNotMatch(host.textContent!, /今天的清单|第一条文字/)
  assert.equal(host.querySelector('dialog'), null)
})

test('pin changes native window state and settings open through a restricted action', async () => {
  await mount()
  await click('窗口置顶')
  assert.ok(byLabel('取消置顶'))
  await click('更多操作')
  await click('桌面设置')
  assert.ok(actions.includes('settings'))
})

test('keyboard cursor moves between recent records, Enter copies the highlighted text', async () => {
  await mount()
  await click('只看文字')
  await key('ArrowDown')
  await key('ArrowDown', {}, document.activeElement!)
  await key('Enter', {}, document.activeElement!)
  assert.deepEqual(copied, ['第一条文字'])
})

test('a native hotkey refreshes from the current connection and never spawns another listener', async () => {
  await mount()
  await mode(true)
  assert.equal(refreshed, 1)
  assert.equal(starts, 1)
  assert.equal(host.querySelectorAll('[data-record]').length, 3)
})

test('a second hotkey press hides without sending and reopening keeps the unsent draft and connection', async () => {
  await mount()
  await mode(true)
  await enterText('稍后再发')
  assert.match(byLabel('收起快发窗')!.title, /Ctrl\+Alt\+T/)
  panel.quick = false
  await act(async () => {
    window.dispatchEvent(new CustomEvent('tdot-panel', { detail: { ...panel, focus: false } }))
  })
  assert.equal(refreshed, 1)
  assert.equal(written.length, 0)
  await mode(true)
  assert.equal(input().value, '稍后再发')
  assert.equal(document.activeElement, input())
  assert.equal(starts, 1)
  assert.equal(stopped, 0)
  assert.equal(refreshed, 2)
})

test('a full-window menu cannot grab the keyboard from a new quick invocation', async () => {
  await mount()
  await click('更多操作')
  await mode(true)
  assert.equal(document.activeElement, input())
  assert.equal(byLabel('桌面设置'), null)
})

test('a missing desktop bridge shows a recovery screen and does not start network work', async () => {
  const calls: string[] = []
  globalThis.fetch = async (path) => {
    calls.push(String(path))
    return json(identity)
  }
  Object.assign(window, { __TAURI_INTERNALS__: undefined })
  await mount()
  assert.match(host.textContent!, /桌面组件未就绪/)
  assert.deepEqual(calls, [])
})

test('Ctrl+F from quick mode expands, then places focus in search', async () => {
  await mount()
  await mode(true)
  await key('f', { ctrlKey: true })
  assert.equal(panel.quick, false)
  assert.equal(document.activeElement, host.querySelector('input[type=search]'))
})

test('leaving a temporary session does not display a cached QR for its old identity', async () => {
  await mount()
  await act(async () => emit('invalid'))
  assert.ok(byLabel('重新连接'))
  assert.equal(host.querySelectorAll('[data-record]').length, 0)
})

test('denied native commands fail closed before requesting any user content', async () => {
  let requests = 0
  window.__TAURI_INTERNALS__.invoke = async () => {
    throw new Error('denied')
  }
  globalThis.fetch = async () => {
    requests++
    return json(identity)
  }
  await mount()
  assert.equal(requests, 0)
  assert.match(host.textContent!, /桌面组件未就绪/)
})

test('startup retries the original authorization when the network returns', async () => {
  let attempts = 0
  routes['/api/v1/auth/session'] = () => {
    if (!attempts++) throw new TypeError('offline')
    return json(identity)
  }
  await mount()
  assert.ok(byLabel('重试连接'))
  await act(async () => {
    window.dispatchEvent(new Event('online'))
  })
  assert.ok(input())
  assert.equal(starts, 1)
})

test('desktop settings follow the selected app theme, even when it differs from Windows', async () => {
  await mount()
  await click('更多操作')
  await click('深色')
  assert.equal(document.documentElement.dataset.theme, 'dark')
  assert.ok(actions.includes('dark'))
  await click('更多操作')
  await click('浅色')
  assert.ok(actions.includes('light'))
})

test('offline list recovery does not forget selection of earlier pages', async () => {
  await mount()
  const earlier = { ...messages[0], id: 'earlier', text_content: '旧内容', created_at: '2025-06-21T08:02:00Z' }
  await act(async () => emit('snapshot', { messages, next_before: 'cursor' }))
  routes['/api/v1/messages?limit=50&before=cursor'] = () => json({ messages: [earlier] })
  const older = host.querySelector<HTMLButtonElement>('.load-more')!
  await act(async () => older.click())
  await act(async () => emit('snapshot', { messages }))
  assert.match(host.textContent!, /旧内容/)
  await act(async () => emit('message.deleted', { message_id: 'earlier' }))
  assert.doesNotMatch(host.textContent!, /旧内容/)
})

test('a text edit uses the revision when the editor was opened and restores the unsent draft', async () => {
  await mount()
  await enterText('想好再发')
  await click('查看全文')
  const detailEdit = host.querySelector<HTMLButtonElement>('dialog button.subtle')!
  await act(async () => detailEdit.click())
  const field = host.querySelector<HTMLTextAreaElement>('dialog textarea')!
  assert.equal(field.value, '今天的清单')
  await enterText('更新清单', field)
  const saved: string[] = []
  routes['/api/v1/messages/b'] = (method, body) => {
    saved.push(method + ':' + body.revision)
    return json({ ...messages[1], text_content: body.text, revision: 2 })
  }
  await act(async () => host.querySelector<HTMLButtonElement>('dialog [type=submit]')!.click())
  assert.deepEqual(saved, ['PATCH:1'])
  assert.equal(input().value, '想好再发')
  assert.match(host.textContent!, /更新清单/)
})

test('an expired QR is renewed when the desktop is opened, without reusing a revoked session', async () => {
  let created = 0
  routes['/api/v1/auth/session'] = () => json({ error: { code: 'UNAUTHORIZED' } }, 401)
  routes['/api/v1/pairing/sessions'] = () => {
    created++
    return json({
      session_id: 'test',
      qr_payload: 'demo',
      pairing_code: '123456',
      expires_at: new Date(Date.now() + 120000).toISOString(),
    })
  }
  routes['/api/v1/pairing/sessions/test/status'] = () => json({ status: created === 1 ? 'expired' : 'pending' })
  await mount()
  assert.equal(created, 1)
  assert.ok(byLabel('生成新配对码'))
  await mode(false)
  assert.equal(created, 2)
  assert.match(host.textContent!, /123 456/)
})

test('thumbnail recovers after reconnect and cleans up on unmount',async()=>{
  await mount()
  await act(async()=>emit('message.created',{...messages[2],id:'recover',type:'image',created_at:new Date().toISOString(),
    file:{status:'available',original_filename:'recover.jpg',size_bytes:3,thumbnail_url:'/api/v1/files/recover/thumbnail',download_url:'/api/v1/files/recover/download'}}))
  const thumb=()=>host.querySelector<HTMLImageElement>('.kind.image img')
  assert.ok(thumb())
  await act(async()=>{thumb()!.dispatchEvent(new Event('error'))})
  assert.equal(thumb(),null)
  await act(async()=>{window.dispatchEvent(new Event('online'))})
  assert.equal(thumb()?.getAttribute('src'),'/api/v1/files/recover/thumbnail')
})

test('quick send: 413 without JSON only offers removal, transient errors allow retry', async () => {
  await mount()
  await mode(true)
  const original = globalThis.XMLHttpRequest
  let status = 413
  routes['/api/v1/upload-batches'] = () => json({ uploads: [
    { upload_id: 'test', upload_url: '/api/v1/uploads/test', kind: 'file' },
  ] })
  globalThis.XMLHttpRequest = class {
    upload = {}
    status = status
    response = null
    onload?: () => void
    open() {}
    setRequestHeader() {}
    send() { this.onload?.() }
  } as any
  try {
    for (status of [413, 503]) {
      const paste = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(paste, 'clipboardData', {
        value: { items: [], files: [new view.File(['demo'], 'test.mp4')] },
      })
      await act(async () => { input().dispatchEvent(paste) })
      assert.match(host.textContent!, status === 413 ? /超过服务器上传限制/ : /服务器暂时不可用/)
      assert.equal(!!host.querySelector('[aria-label="重试上传"]'), status === 503)
      await click('移除失败任务')
      assert.equal(host.querySelector('.task'), null)
    }
  } finally {
    globalThis.XMLHttpRequest = original
  }
})
