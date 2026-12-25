// End-to-end local-only test of the release binary on a disposable CI runner.
// No Web UI is served by this API. A successful session therefore requires
// the installed WebView2 document, IPC origin guard and JS to work together.
import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, readFile, rm, writeFile, unlink } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { networkInterfaces } from 'node:os'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocketServer } from 'ws'

assert.equal(process.platform, 'win32')
assert.equal(process.env.GITHUB_ACTIONS, 'true')
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted')
assert.ok(process.env.RUNNER_TEMP && process.env.USERPROFILE)
const token = randomUUID()
const stem = 'TransDot-CI-' + token
const downloads = join(process.env.USERPROFILE, 'Downloads')
const original = join(downloads, stem + '.bin')
const received = join(downloads, stem + ' (1).bin')
const size = 1024 * 1024 + 37
const digest = data => createHash('sha256').update(data).digest('hex')
const expected = digest(Buffer.alloc(size).map((_, i) => i % 251))
const runnerTemp = resolve(process.env.RUNNER_TEMP)
const peerPath = '/rtc-' + token
const session = 'session-' + token
const hostIPs = Object.values(networkInterfaces()).flat()
  .filter(entry => entry && entry.family === 'IPv4' && !entry.internal)
  .map(entry => entry.address)

// Runs in an isolated headless Edge profile. The fixture never serves the
// desktop panel or the file; only the test phone's signaling passes over WS.
function phone(name, size, hash) {
  const pc = new RTCPeerConnection({iceServers: []})
  const ws = new WebSocket('ws://' + location.host + location.pathname)
  const signal = (type, data) => ws.send(JSON.stringify({type, data}))
  const fail = error => signal('failed', String(error))
  window.addEventListener('error', e => fail(e.message))
  window.addEventListener('unhandledrejection', e => fail(e.reason))
  pc.onicecandidate = ({candidate: ice}) => {
    if (ice?.type === 'host') signal('lan.ice', {
      candidate: ice.candidate, sdp_mid: ice.sdpMid, sdp_mline_index: ice.sdpMLineIndex,
    })
  }
  const pending = []
  let chain = Promise.resolve()
  ws.onmessage = ({data: raw}) => {
    chain = chain.then(async () => {
      const {type, data} = JSON.parse(raw)
      if (type === 'lan.offer') {
        await pc.setRemoteDescription({type:'offer', sdp:data.sdp})
        const answer = await pc.createAnswer()
        await pc.setLocalDescription(answer)
        signal('lan.answer', {sdp:answer.sdp})
        for (const ice of pending) await pc.addIceCandidate(ice)
      } else if (type === 'lan.ice') {
        const ice = {candidate:data.candidate, sdpMid:data.sdp_mid, sdpMLineIndex:data.sdp_mline_index}
        if (pc.remoteDescription) await pc.addIceCandidate(ice)
        else pending.push(ice)
      }
    }).catch(fail)
  }
  pc.ondatachannel = ({channel}) => {
    const control = (type, details = {}) => channel.send(JSON.stringify({type, file_id:'local', ...details}))
    channel.onmessage = event => {
      const reply = JSON.parse(event.data)
      if (reply.type === 'file_accept') {
        const data = new Uint8Array(size).map((_, i) => i % 251)
        for (let pos = 0; pos < size; pos += 65536) channel.send(data.subarray(pos, pos + 65536))
        control('file_complete', {sha256:hash})
      } else if (reply.type === 'file_verified' && reply.file_id === 'local') {
        signal('verified')
      } else if (reply.type !== 'queue_complete') fail(reply.type + ' ' + reply.code)
    }
    const offer = () => control('file_offer',{name,size,mime:'application/octet-stream'})
    if (channel.readyState === 'open') offer()
    else channel.onopen = offer
  }
}
const profile = join(process.env.APPDATA, 'com.transdot.desktop.light')
const path = join(profile, 'desktop-v2.json')
const exe = join(runnerTemp, 'TransDot Install', 'transdot_desktop.exe')
// Tauri patches the bundle marker for NSIS and restores the build output.
const built = await readFile(resolve('src-tauri/target/release/transdot_desktop.exe'))
const marker = built.indexOf('__TAURI_BUNDLE_TYPE_VAR_UNK')
assert.ok(marker >= 0, 'Expected Tauri bundle marker in build output')
built.write('__TAURI_BUNDLE_TYPE_VAR_NSS', marker, 'ascii')
assert.equal(digest(await readFile(exe)), digest(built), 'Unexpected changes in installed executable')
let snapshots = 0
let sockets = 0
let fetches = 0
let lan, edge, phoneSocket, failure, edgeProfile
let offered = false
let verified = false
let createdOriginal = false
const service = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const json = (body) => {
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(body))
  }
  console.log(req.method, url.pathname)
  if (url.pathname === peerPath) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    return res.end('<!doctype html><script>(' + phone.toString() + ')(' +
      JSON.stringify(stem + '.bin') + ',' + size + ',' + JSON.stringify(expected) + ')</script>')
  }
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
    return json({ initialized: true, capabilities: ['message_edit_v1', 'lan_discovery_v1'] })
  if (url.pathname !== '/favicon.ico') fetches++
  res.writeHead(404)
  res.end()
})
const ws = new WebSocketServer({ server: service })
const tellDesktop = (type, data) => lan.send(JSON.stringify({type,data:{session_id:session,data}}))
// Both peers run on this runner. Resolve obfuscated host-only candidates
// locally, so the virtual machine does not need working multicast DNS.
function relay(type, data, send) {
  if (type === 'lan.ice' && hostIPs.length && /\S+\.local\s/i.test(data.candidate)) {
    for (const address of hostIPs) send(type,{...data,candidate:data.candidate.replace(/\S+\.local(?=\s)/i,address)})
  } else send(type,data)
}
ws.on('connection', (client, req) => {
  if (req.url === peerPath) {
    phoneSocket = client
    client.on('message', raw => {
      const {type, data} = JSON.parse(raw)
      if (type === 'verified') verified = true
      else if (type === 'failed') failure = new Error('Edge RTC peer: ' + data)
      else if (type === 'lan.answer' || type === 'lan.ice') relay(type, data, tellDesktop)
    })
    tellDesktop('lan.peer_online',{id:'phone-ci',name:'Phone',kind:'android',temporary:false})
    return
  }
  if (req.url !== '/ws' || req.headers.cookie !== 'test_session=ci') return client.terminate()
  sockets++
  client.on('message', raw => {
    const packet = JSON.parse(raw)
    if (packet.type === 'lan.ready') {
      try {
        assert.deepEqual(packet.data,{kind: 'desktop', standby: true})
        assert.ok(!lan || lan === client, 'only one LAN signaling socket')
        lan = client
      } catch (error) { failure = error }
    } else if (client === lan && packet.session_id === session && phoneSocket) {
      if (packet.type === 'lan.offer' && packet.data?.sdp) offered = true
      if (packet.type === 'lan.cancel') failure = new Error('Desktop RTC negotiation timed out')
      if (packet.type === 'lan.offer' || packet.type === 'lan.ice') {
        relay(packet.type,packet.data,(type,data) => phoneSocket.send(JSON.stringify({type,data})))
      }
    }
  })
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
    if (failure) throw failure
    if (edge && edge.exitCode !== null) throw new Error('Unexpected Edge exit: ' + edge.exitCode)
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
  await until(() => sockets === 2 && lan && snapshots >= 2, 45000, 'hidden panel, timeline and LAN standby')
  assert.equal(ws.clients.size, 2)
  console.log('Trusted desktop is listening in the background.')
  const edgePath = join(process.env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe')
  await access(edgePath)
  edgeProfile = await mkdtemp(join(runnerTemp,'transdot-rtc-'))
  await mkdir(downloads,{recursive:true})
  await writeFile(original,'keep',{flag:'wx'})
  createdOriginal = true
  edge = spawn(edgePath, [
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-sync', '--user-data-dir=' + edgeProfile, serverUrl + peerPath,
  ], {windowsHide:true, stdio:'ignore'})
  await once(edge, 'spawn')
  await until(() => offered, 30000, 'a desktop WebRTC offer')
  await until(() => verified, 30000, 'WebView2 validated and committed the file')
  assert.equal(await readFile(original,'utf8'),'keep','must not overwrite an existing file')
  const bytes = await readFile(received)
  assert.equal(bytes.length,size)
  assert.equal(digest(bytes),expected)
  console.log('Hidden WebView2 LAN receive, Downloads, duplicate naming and SHA-256 passed.')
  const before = snapshots
  const second = launch('--quick')
  const [code] = await once(second, 'exit')
  assert.equal(code, 0)
  await until(() => snapshots > before, 10000, 'a native quick invocation to refresh the running panel')
  assert.equal(sockets, 2, 'quick mode must reuse both timeline and LAN connections')
  assert.equal(fetches, 0, 'no requests to a hosted Web UI are permitted')
  console.log('Embedded client, bridge, cookies and quick activation passed.')
} finally {
  if (app?.pid && app.exitCode === null) app.kill()
  if (edge?.pid && edge.exitCode === null) edge.kill()
  for (const client of ws.clients) client.terminate()
  ws.close()
  service.close()
  service.closeAllConnections()
  if (created) await unlink(path)
  if (createdOriginal) {
    await unlink(original)
    await unlink(received).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
  if (edgeProfile && dirname(resolve(edgeProfile)) === runnerTemp) {
    await rm(edgeProfile, {recursive:true, force:true, maxRetries:8, retryDelay:250})
  }
}
