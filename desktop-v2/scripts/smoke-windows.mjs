// End-to-end local-only test of the release binary on a disposable CI runner.
// No Web UI is served by this API. A successful session therefore requires
// the installed WebView2 document, IPC origin guard and JS to work together.
import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, writeFile, unlink } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocketServer } from 'ws'

assert.equal(process.platform, 'win32')
assert.equal(process.env.GITHUB_ACTIONS, 'true')
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted')
const profile = join(process.env.APPDATA, 'com.transdot.desktop.light')
const path = join(profile, 'desktop-v2.json')
const exe = resolve('src-tauri/target/release/transdot_desktop.exe')
let snapshots = 0
let sockets = 0
let fetches = 0
const service = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const json = (body) => {
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(body))
  }
  console.log(req.method, url.pathname)
  if (url.pathname === '/api/v1/auth/session') {
    res.setHeader('Set-Cookie', 'test_session=ci; SameSite=Strict; HttpOnly; Path=/')
    return json({
      authenticated: true,
      device_id: 'desktop-ci',
      display_name: 'Test PC',
      authorization_mode: 'trusted',
    })
  }
  if (url.pathname === '/api/v1/messages') {
    if (req.headers.cookie !== 'test_session=ci') {
      res.writeHead(401)
      return res.end()
    }
    snapshots++
    return json({ messages: [] })
  }
  if (url.pathname === '/api/v1/history') return json({ device_id: 'desktop-ci', allowed: true })
  if (url.pathname === '/api/v1/instance/info')
    return json({ initialized: true, capabilities: ['message_edit_v1'] })
  if (url.pathname !== '/favicon.ico') fetches++
  res.writeHead(404)
  res.end()
})
const ws = new WebSocketServer({ server: service, path: '/ws' })
ws.on('connection', () => {
  sockets++
})
service.listen(0, '127.0.0.1')
await once(service, 'listening')
const serverUrl = 'http://127.0.0.1:' + service.address().port
const launch = (...args) => spawn(exe, args, { stdio: 'inherit', windowsHide: true })
let app
let created = false
async function until(predicate, ms, what) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (app.exitCode !== null) throw new Error('Unexpected app exit: ' + app.exitCode)
    if (predicate()) return
    await delay(100)
  }
  throw new Error(
    'Timeout awaiting ' +
      what +
      ' (snapshots=' +
      snapshots +
      ', sockets=' +
      sockets +
      ', unexpected=' +
      fetches +
      ')'
  )
}
try {
  await mkdir(profile, { recursive: true })
  // Exclusive creation protects an existing settings file even on a misconfigured runner.
  await writeFile(path, JSON.stringify({ serverUrl, copyEnabled: false, shortcut: 'Ctrl+Alt+T' }), {
    flag: 'wx',
  })
  created = true
  app = launch('--hidden')
  await once(app, 'spawn')
  await until(() => sockets === 1 && snapshots >= 2, 45000, 'packaged panel, authenticated REST and WebSocket')
  const before = snapshots
  const second = launch('--quick')
  const [code] = await once(second, 'exit')
  assert.equal(code, 0)
  await until(() => snapshots > before, 10000, 'a native quick invocation to refresh the running panel')
  assert.equal(sockets, 1, 'opening quick mode must reuse the initial connection')
  assert.equal(fetches, 0, 'no requests to a hosted Web UI are permitted')
  console.log('Embedded client, bridge, cookies and quick activation passed.')
} finally {
  if (app?.pid && app.exitCode === null) app.kill()
  for (const client of ws.clients) client.terminate()
  ws.close()
  service.close()
  service.closeAllConnections()
  if (created) await unlink(path)
}
