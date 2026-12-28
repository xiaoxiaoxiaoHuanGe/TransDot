import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
const {PanelClipboard}=createRequire(import.meta.url)('../client/clipboard.ts')
const img = (id='a', size=3) => ({type:'image',id,file:{status:'available',size_bytes:size,download_url:'/api/v1/files/'+id+'/download'}})
const ok = () => new Response(new Uint8Array([1,2,3]),{headers:{'content-type':'image/jpeg'}})
function fixture(t) {
  const writes=[]
  const panel=new PanelClipboard(async (command,payload)=>writes.push([command,payload]))
  t.after(()=>panel.clear())
  const requests=t.mock.method(globalThis,'fetch',async()=>ok())
  return {panel,requests,writes}
}
test('preload and repeated clicks share the original JPEG bytes and only explicit commands write',async t=>{
  const {panel,requests,writes}=fixture(t)
  panel.warm([img()])
  assert.equal(writes.length,0)
  assert.equal(await panel.copy(img()),true)
  await panel.copy(img())
  assert.equal(requests.mock.callCount(),1)
  assert.deepEqual(writes,[['manual_copy_image',new Uint8Array([1,2,3])],['manual_copy_image',new Uint8Array([1,2,3])]])
  panel.forget('a')
  await panel.copy(img())
  assert.equal(requests.mock.callCount(),2)
  panel.clear()
  await panel.copy(img())
  assert.equal(requests.mock.callCount(),3)
})
test('preload only two recent small images, evict old ones and block expired or oversized originals',async t=>{
  const {panel,requests}=fixture(t)
  panel.warm([img('big',5*1024**2),img('b'),img('c')])
  assert.equal(requests.mock.callCount(),1)
  await panel.copy(img('a'))
  await panel.copy(img('c'))
  await panel.copy(img('b'))
  assert.equal(requests.mock.callCount(),4)
  const old=img('a')
  old.file.expires_at=new Date(0).toISOString()
  await assert.rejects(panel.copy(old),/过期/)
  await assert.rejects(panel.copy(img('x',13*1024**2)),/12 MB/)
  assert.equal(requests.mock.callCount(),4)
})
test('eviction and removal cancel outstanding preloads',async t=>{
  const {panel,requests}=fixture(t)
  const signals=[]
  requests.mock.mockImplementation((_url,{signal})=>new Promise((_resolve,reject)=>{
    signals.push(signal)
    signal.addEventListener('abort',()=>reject(new Error('cancelled')),{once:true})
  }))
  panel.warm([img('1'),img('2')])
  panel.warm([img('3')])
  assert.deepEqual(signals.map(s=>s.aborted),[true,false,false])
  panel.forget('2')
  assert.deepEqual(signals.map(s=>s.aborted),[true,true,false])
  panel.clear()
  assert.ok(signals.every(s=>s.aborted))
})

test('a slow image cannot replace newer text or survive removal or logout',async t=>{
  const {panel,requests,writes}=fixture(t)
  for (const change of ['text','forget','clear']) {
    let resolve
    requests.mock.mockImplementationOnce(()=>new Promise(done=>resolve=done))
    const pending=panel.copy(img(change))
    if(change==='text') await panel.copy('最新文字')
    else if(change==='forget') panel.forget(change)
    else panel.clear()
    resolve(ok())
    assert.equal(await pending,false)
  }
  assert.deepEqual(writes,[['manual_copy_text',{text:'最新文字'}]])
})
test('failed downloads can be retried and native errors are localized',async t=>{
  const {panel,requests}=fixture(t)
  requests.mock.mockImplementationOnce(async()=>{throw Error('Failed to fetch')})
  await assert.rejects(panel.copy(img()),/原图下载失败/)
  assert.equal(await panel.copy(img()),true)
  const failed=new PanelClipboard(async()=>{throw Error('Document is not focused')})
  await assert.rejects(failed.copy('copy'),/复制失败/)
})

test('focused image copy uses cached PNG, falls back once on focus loss, no duplicate writes',async t=>{
  const {panel,writes}=fixture(t)
  let encodes=0, browser=0
  const saved=new Map()
  function stub(name,value){
    saved.set(name,Object.getOwnPropertyDescriptor(globalThis,name))
    Object.defineProperty(globalThis,name,{value,configurable:true})
  }
  t.after(()=>{for(const [key,desc] of saved) if(desc) Object.defineProperty(globalThis,key,desc); else delete globalThis[key]})
  stub('document',{hasFocus:()=>true})
  stub('ClipboardItem',class {constructor(data){this.data=data}})
  stub('createImageBitmap',async()=>({width:3,height:2,close(){}}))
  stub('OffscreenCanvas',class {
    getContext(){return {drawImage(){}}}
    async convertToBlob(){encodes++; return new Blob(['png'],{type:'image/png'})}
  })
  stub('navigator',{clipboard:{write:async ([item])=>{
    assert.equal(item.data['image/png'].type,'image/png')
    if(++browser===2) throw Error('Document is not focused')
  }}})
  await panel.copy(img())
  assert.equal(writes.length,0)
  await panel.copy(img())
  assert.equal(browser,2)
  assert.equal(encodes,1)
  assert.equal(writes.length,1)
  document.hasFocus=()=>false
  await panel.copy(img())
  assert.equal(browser,2)
  assert.equal(writes.length,2)
})
test('image busy retries reuse one download and stop on success',async t=>{
  const {panel,requests}=fixture(t)
  let n=0
  panel.invoke=async()=>{if(++n<3) throw '系统未能写入剪贴板，请重试。'}
  assert.equal(await panel.copy(img()),true)
  assert.equal(n,3)
  assert.equal(requests.mock.callCount(),1)
})
test('a new text stops image retries, invalid images never retry',async t=>{
  const {panel}=fixture(t)
  let n=0
  panel.invoke=async name=>{if(name==='manual_copy_image'){n++;throw '剪贴板暂时被占用，请稍后重试。'}}
  const pending=panel.copy(img())
  await new Promise(resolve=>setTimeout(resolve,15))
  await panel.copy('new')
  assert.equal(await pending,false)
  assert.equal(n,1)
  panel.invoke=async()=>{n++;throw '无法解析图片，请下载原图。'}
  await assert.rejects(panel.copy(img()),/无法解析/)
  assert.equal(n,2)
})
test('a stalled download times out, aborts and evicts its cache entry',async t=>{
  const {panel,requests}=fixture(t)
  t.mock.timers.enable({apis:['setTimeout']})
  let signal
  requests.mock.mockImplementationOnce((_,init)=>{signal=init.signal;return new Promise(()=>{})})
  const pending=assert.rejects(panel.copy(img()),/下载.*超时/)
  t.mock.timers.tick(21000)
  await pending
  assert.ok(signal.aborted)
  assert.equal(await panel.copy(img()),true)
})
test('an unacknowledged native image is never replayed after timeout',async t=>{
  const {panel}=fixture(t)
  t.mock.timers.enable({apis:['setTimeout']})
  let n=0
  panel.invoke=async()=>{n++;return new Promise(()=>{})}
  const pending=assert.rejects(panel.copy(img()),/超时/)
  await new Promise(resolve=>setImmediate(resolve))
  t.mock.timers.tick(21000)
  await pending
  assert.equal(n,1)
})
test('bounded failure diagnostics retain only stage, timing and numeric OS code',async t=>{
  const {panel}=fixture(t)
  const {imageDiagnostics}=createRequire(import.meta.url)('../client/imageJob.ts')
  let calls=0
  panel.invoke=async()=>{calls++;throw '系统未能写入剪贴板，请重试。 Win32 5 SECRET-PAYLOAD'}
  await assert.rejects(panel.copy(img()),/3 次.*Win32 5/)
  assert.equal(calls,3)
  const rows=imageDiagnostics().slice(-3)
  assert.ok(rows.every(row=>row.includes('Win32 5')&&!row.includes('SECRET')))
  assert.ok(rows.at(-1).includes('失败'))
})
