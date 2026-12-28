import test from 'node:test'
import assert from 'node:assert/strict'
import {buildSync} from 'esbuild'
import {fileURLToPath} from 'node:url'
import vm from 'node:vm'

const script = buildSync({entryPoints:[fileURLToPath(new URL('../src-tauri/src/inject.js', import.meta.url))],bundle:true,write:false}).outputFiles[0].text
const settle = () => new Promise(resolve => setImmediate(resolve))
const phoneText = id => ({id, type:'text', source_device_id:'phone-1', text_content:id})

async function createMockReceiver() {
  const calls = []
  const sockets = []
  const events = []
  const server = {deviceId:'own-desktop', nextPage:null}
  let latestMessages = []
  let pollCallback = null
  let retryCallback = null
  const location = {
    origin: 'https://transdot.example.com:9004',
    href: 'https://transdot.example.com:9004/',
    protocol: 'https:',
  }
  class FakeWebSocket {
    constructor(url) { this.url = url; sockets.push(this) }
    close() { this.closed = true; this.onclose?.() }
    receive(type, data) { this.onmessage?.({data:JSON.stringify({type, data})}) }
  }
  const page = {
    location,
    __TRANSDOT_TRUSTED_ORIGIN__: location.origin,
    __TAURI__: {core: {invoke: async (name, args) => {
      calls.push({name, args})
      if (name === 'clipboard_enabled') return true
      return undefined
    }}},
    addEventListener() {},
  }
  page.top = page
  const document = {readyState: 'complete',getElementById() {return null}}
  const environment = {
    window: page, location, document, WebSocket: FakeWebSocket,
    URL, AbortController, Uint8Array, console,
    setTimeout(callback) { retryCallback = callback; return 1 },
    clearTimeout() { retryCallback = null },
    setInterval(callback) { pollCallback = callback; return 1 },
    clearInterval() { pollCallback = null },
    fetch: async (path, init) => {
      if (!server.deviceId) return {ok:false, status:401}
      if (path.startsWith('/api/v1/files/')) return server.download(path,init)
      if (path === '/api/v1/auth/session') {
        return {ok:true,json:async()=>({authenticated:true,device_id:server.deviceId})}
      }
      assert.equal(path, '/api/v1/messages?limit=50')
      if (server.nextPage) {
        const nextPage = server.nextPage
        server.nextPage = null
        return nextPage
      }
      return {ok:true,json:async()=>({messages:latestMessages})}
    },
  }
  vm.runInNewContext(script, environment)
  page.__transdotDesktopReceiver?.start?.(server.deviceId, (type, data) => events.push({type, data}))
  for(let n=0;n<5;n++) await new Promise(resolve=>setImmediate(resolve))
  assert.equal(sockets.length,1,'paired session starts realtime listener')
  assert.match(sockets[0].url, /^wss:\/\//)
  return {
    calls, sockets, page, server, events, setLatestMessages: items=>{ latestMessages = items },
    get polling() { return !!pollCallback },
    get retryScheduled() { return !!retryCallback },
    copies: () => calls.filter(x => x.name === 'copy_text').map(x => x.args.text),
    poll: async () => { pollCallback?.(); await settle() },
    retry: async () => { const fn = retryCallback; retryCallback = null; fn(); await settle() },
  }
}

test('the history view shares the receiver socket, including manual-only messages', async()=>{
  const r = await createMockReceiver()
  assert.equal(r.events[0]?.type, 'snapshot')
  const msg = {...phoneText('manual'), source_authorization_mode:'temporary'}
  r.sockets[0].receive('message.created', msg)
  await settle()
  assert.ok(r.events.some(e=>e.type==='message.created' && e.data.id==='manual'))
  assert.equal(r.sockets.length, 1)
  assert.deepEqual(r.copies(), [])
  r.sockets[0].receive('device.revoked', {id:r.server.deviceId})
  assert.ok(r.events.some(e=>e.type==='invalid'))
})

test('unchanged calibration skips duplicate snapshots but repairs divergence after a live change', async () => {
  const r = await createMockReceiver()
  const snapshots = () => r.events.filter(e => e.type === 'snapshot').length
  const initial = snapshots()
  await r.poll()
  assert.equal(snapshots(), initial)
  r.sockets[0].receive('message.created', phoneText('gone'))
  await r.poll()
  assert.equal(snapshots(), initial + 1)
  r.setLatestMessages([phoneText('new')])
  await r.poll()
  await r.poll()
  assert.equal(snapshots(), initial + 2)
  assert.deepEqual(r.copies().filter(x => x === 'new'), ['new'])
})

test('granting history never copies a newly visible older message',async()=>{
  const r=await createMockReceiver()
  r.setLatestMessages([phoneText('earlier')])
  r.sockets[0].receive('history.changed',{device_id:r.server.deviceId,allowed:true})
  await settle()
  await r.poll()
  assert.deepEqual(r.copies(),[])
  r.sockets[0].receive('message.created',phoneText('live'))
  await settle()
  assert.deepEqual(r.copies(),['live'])
})

test('stopping the view cancels pending writes, polling and connection retries',async()=>{
  const r=await createMockReceiver()
  r.sockets[0].receive('message.created',phoneText('before-stop'))
  r.page.__transdotDesktopReceiver.stop()
  await settle()
  assert.deepEqual(r.copies(),[])
  assert.equal(r.polling,false)
  assert.ok(r.sockets[0].closed)
  assert.equal(r.retryScheduled,false)
  assert.equal(r.sockets.length,1)
})

test('revoking a different browser leaves the clipboard socket connected', async () => {
  const r = await createMockReceiver()
  r.sockets[0].receive('device.revoked', {id:'other-desktop'})
  assert.ok(!r.sockets[0].closed)
})

test('temporary browser messages never replace trusted clipboard text via socket or polling', async () => {
  const r = await createMockReceiver()
  const browser = (id, mode) => ({
    id, type:'text', source_device_type:'windows_browser', source_device_id:'other-browser',
    source_authorization_mode:mode, text_content:id,
  })
  r.sockets[0].receive('message.created', browser('trusted', 'trusted'))
  r.sockets[0].receive('message.created', browser('manual', 'temporary'))
  await settle()
  r.setLatestMessages([browser('polled', 'temporary')])
  await r.poll()
  assert.deepEqual(r.copies(), ['trusted'])
  r.sockets[0].receive('message.created', {...phoneText('mobile'), source_device_type:'android_master'})
  await settle()
  assert.deepEqual(r.copies(), ['trusted', 'mobile'])
})

test('temporary images and unknown authorization modes do not reach native clipboard handling', async () => {
  const r = await createMockReceiver()
  r.sockets[0].receive('message.created', {...phoneText('img'), type:'image', source_authorization_mode:'temporary'})
  r.sockets[0].receive('message.created', {...phoneText('unrecognized'), source_authorization_mode:'unknown'})
  await settle()
  assert.equal(r.calls.filter(x => x.name === 'clipboard_enabled').length, 0)
})

const photo = id => ({...phoneText(id),type:'image',file:{
  status:'available',size_bytes:8,download_url:'/api/v1/files/'+id+'/download'
}})
test('an existing PNG takes the binary bridge with no canvas or base64 copy', async () => {
  const r = await createMockReceiver()
  const bytes = new Uint8Array([137,80,78,71,13,10,26,10])
  r.server.download = async () => new Response(bytes, {headers:{'Content-Type':'image/png'}})
  r.sockets[0].receive('message.created',photo('native'))
  await settle()
  await settle()
  assert.deepEqual(r.calls.find(c=>c.name==='copy_image_png')?.args,bytes)
})

test('an expired photo aborts the outstanding fetch before any clipboard write', async () => {
  const r = await createMockReceiver()
  let request
  r.server.download = (_path, init) => new Promise((_resolve,reject) => {
    request=init.signal
    request.addEventListener('abort',()=>reject(new Error('cancelled')),{once:true})
  })
  r.sockets[0].receive('message.created',photo('pending'))
  await settle()
  assert.equal(request?.aborted,false)
  r.sockets[0].receive('file.expired',{message_id:'pending'})
  await settle()
  assert.equal(request.aborted,true)
  assert.equal(r.calls.some(c=>c.name==='copy_image_png'),false)
  assert.equal(r.events.some(e=>e.type==='copyError'),false)
})

test('only this receiver’s expiry stops the session and requires a new baseline', async () => {
  const r = await createMockReceiver()
  r.sockets[0].receive('device.expired', {id:'other-browser'})
  assert.ok(r.polling)
  r.sockets[0].receive('device.expired', {id:r.server.deviceId})
  assert.equal(r.polling, false)
  r.server.deviceId = 'new-desktop'
  r.setLatestMessages([phoneText('history')])
  await r.retry()
  await r.poll()
  assert.deepEqual(r.copies(), [])
  r.sockets[1].receive('message.created', phoneText('new'))
  await settle()
  assert.deepEqual(r.copies(), ['new'])
})

test('own revocation stops polling and cancels a pending clipboard write', async () => {
  const r = await createMockReceiver()
  r.sockets[0].receive('message.created', phoneText('pending'))
  r.sockets[0].receive('device.revoked', {id:r.server.deviceId})
  await settle()
  assert.deepEqual(r.copies(), [])
  assert.ok(r.sockets[0].closed)
  assert.equal(r.polling, false)
})

test('a 401 from message polling suspends the old receiver until reauthorization', async () => {
  const r = await createMockReceiver()
  r.server.deviceId = null
  await r.poll()
  assert.equal(r.polling, false)
  assert.ok(r.sockets[0].closed)
  await r.retry()
  assert.equal(r.sockets.length, 1)
  r.server.deviceId = 'new-desktop'
  await r.retry()
  assert.equal(r.sockets.length, 2)
  assert.ok(r.polling)
})

test('re-pairing discards in-flight pages from the revoked session', async () => {
  const r = await createMockReceiver()
  let finish
  r.server.nextPage = new Promise(resolve => { finish = resolve })
  await r.poll()
  r.sockets[0].receive('device.revoked', {id:r.server.deviceId})
  r.server.deviceId = 'new-desktop'
  await r.retry()
  finish({ok:true, json:async()=>({messages:[phoneText('old')]})})
  await settle()
  assert.deepEqual(r.copies(), [])
})

test('changed identity after a missed revocation seeds history before receiving new text', async () => {
  const r = await createMockReceiver()
  r.sockets[0].close()
  r.server.deviceId = 'new-desktop'
  r.setLatestMessages([phoneText('history')])
  await r.retry()
  await r.poll()
  assert.deepEqual(r.copies(), [])
  r.sockets[1].receive('message.created', phoneText('fresh'))
  await settle()
  assert.deepEqual(r.copies(), ['fresh'])
})

test('Android text message really invokes the native clipboard command',async()=>{
  const {calls,sockets} = await createMockReceiver()
  sockets[0].onopen?.()
  sockets[0].onmessage({data:JSON.stringify({
    type:'message.created',
    data:{id:'android-1',type:'text',source_device_id:'phone-1',text_content:'hello 中文'},
  })})
  for(let n=0;n<8;n++) await new Promise(resolve=>setImmediate(resolve))
  assert.equal(calls.filter(call=>call.name==='copy_text').length,1)
  assert.equal(calls.find(call=>call.name==='copy_text').args.text,'hello 中文')
  assert.ok(calls.some(call=>call.name==='receiver_diagnostic' && call.args.status.includes('已写入')))
})

test('self-sent messages and duplicate realtime events never overwrite the clipboard',async()=>{
  const {calls,sockets} = await createMockReceiver()
  const send = data => sockets[0].onmessage({data:JSON.stringify({type:'message.created',data})})
  send({id:'own-1',type:'text',source_device_id:'own-desktop',text_content:'self'})
  const other={id:'remote-1',type:'text',source_device_id:'phone-1',text_content:'once'}
  send(other)
  send(other)
  for(let n=0;n<8;n++) await new Promise(resolve=>setImmediate(resolve))
  assert.equal(calls.filter(call=>call.name==='copy_text').length,1)
})

test('REST fallback copies a newly arrived Android message when WebSocket misses it',async()=>{
  const {calls, setLatestMessages, poll} = await createMockReceiver()
  setLatestMessages([{
    id:'poll-new',type:'text',source_device_id:'phone-1',
    text_content:'REST fallback copied me',created_at:'2026-10-23T10:00:00Z',
  }])
  await poll()
  for(let n=0;n<8;n++) await new Promise(resolve=>setImmediate(resolve))
  assert.equal(calls.filter(x=>x.name==='copy_text').length,1)
  assert.equal(calls.find(x=>x.name==='copy_text').args.text,'REST fallback copied me')
})
test('initial REST baseline never copies historical messages',async()=>{
  const {calls, setLatestMessages, poll} = await createMockReceiver()
  await poll()
  assert.equal(calls.filter(x=>x.name==='copy_text').length,0)
})
test('the same message arriving via WebSocket and REST copies only once',async()=>{
  const {calls,sockets,setLatestMessages,poll} = await createMockReceiver()
  const msg={id:'dup-id',type:'text',source_device_id:'phone-1',text_content:'once',created_at:'2026-10-23T10:00:00Z'}
  sockets[0].onmessage({data:JSON.stringify({type:'message.created',data:msg})})
  setLatestMessages([msg])
  await poll()
  for(let n=0;n<8;n++) await new Promise(resolve=>setImmediate(resolve))
  assert.equal(calls.filter(x=>x.name==='copy_text').length,1)
})

test('remote webview bridge self-test writes through native clipboard API',async()=>{
  const {calls,sockets,page} = await createMockReceiver()
  assert.equal(sockets.length,1)
  assert.equal(typeof page.__transdotDesktopTest,'function')
  await page.__transdotDesktopTest()
  assert.ok(calls.some(call=>call.name==='copy_text' && call.args.text.includes('桌面消息接收链路测试成功')))
  assert.ok(calls.some(call=>call.name==='receiver_diagnostic' && call.args.status.includes('链路测试成功')))
})

test('a slow REST response cannot roll back a newer socket change',async()=>{
  const r=await createMockReceiver()
  let done
  r.server.nextPage=new Promise(resolve=>{done=resolve})
  await r.poll()
  r.sockets[0].receive('message.created',phoneText('live'))
  r.setLatestMessages([phoneText('live')])
  done({ok:true,json:async()=>({messages:[]})})
  await settle()
  assert.deepEqual(r.events.filter(e=>e.type==='snapshot').at(-1).data.messages.map(x=>x.id),['live'])
  assert.deepEqual(r.copies(),['live'])
})

test('manual write cancels pending auto copy, suppresses collisions and releases after error', async()=>{
  const r=await createMockReceiver()
  const send=id=>r.sockets[0].receive('message.created',phoneText(id))
  send('old')
  let release
  const pending=r.page.__transdotDesktopReceiver.manualWrite(()=>new Promise((_,reject)=>{release=reject}))
  await settle()
  send('during')
  await settle()
  release(Error('failed'))
  await assert.rejects(pending,/failed/)
  send('after')
  await settle()
  assert.deepEqual(r.copies(),['after'])
})
test('a timed out background download aborts without disabling later text',async()=>{
  const r=await createMockReceiver()
  let signal
  r.server.download=(_,init)=>{signal=init.signal;return new Promise(()=>{})}
  r.sockets[0].receive('message.created',photo('hung'))
  await settle()
  const first=signal
  await r.retry()
  assert.equal(first.aborted,true)
  assert.notEqual(signal,first)
  await r.retry()
  assert.equal(signal.aborted,true)
  assert.ok(r.events.some(e=>e.type==='copyError'))
  r.sockets[0].receive('message.created',phoneText('next'))
  await settle()
  assert.deepEqual(r.copies(),['next'])
})
test('manual copy cancels an automatic retry before the second IPC write',async()=>{
  const r=await createMockReceiver()
  r.server.download=async()=>new Response(new Uint8Array(8),{headers:{'Content-Type':'image/png'}})
  let n=0
  const invoke=r.page.__TAURI__.core.invoke
  r.page.__TAURI__.core.invoke=async(name,args)=>{
    if(name==='copy_image_png'){n++;throw 'The native clipboard is not accessible due to being held by another party.'}
    return invoke(name,args)
  }
  r.sockets[0].receive('message.created',photo('retry'))
  await settle()
  const manual=r.page.__transdotDesktopReceiver.manualWrite(async()=>true)
  await r.retry()
  assert.equal(await manual,true)
  assert.equal(n,1)
  assert.ok(!r.events.some(e=>e.type==='copyError'))
})
test('automatic image timeout covers stalled permission check and reports no private details',async()=>{
  const r=await createMockReceiver()
  const invoke=r.page.__TAURI__.core.invoke
  r.page.__TAURI__.core.invoke=(name,args)=> name==='clipboard_enabled'?new Promise(()=>{}):invoke(name,args)
  r.sockets[0].receive('message.created',photo('private-name'))
  await settle()
  await r.retry()
  assert.ok(r.events.some(e=>e.type==='copyError'))
  assert.ok(r.calls.some(c=>c.name==='receiver_diagnostic' && /权限.*超时/.test(c.args.status)))
  assert.ok(!JSON.stringify(r.calls).includes('private-name'))
})
