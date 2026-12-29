import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Window } from 'happy-dom'
import { runInNewContext } from 'node:vm'

test('settings requests a download, never installs automatically and respects transfer guard', async () => {
  const html = readFileSync('ui/index.html', 'utf8')
  const window = new Window()
  const document = window.document
  document.body.innerHTML = html.split('<body>')[1].split('<script>')[0]
  const calls = []
  const info = { Current: '2.5.4', Version: '2.5.5', Notes: '<script>untrusted</script>', Size: 4194304 }
  window.__TAURI_INTERNALS__ = {
    async invoke(name, args) {
      if (name === 'get_settings') return { dark: false }
      assert.equal(name, 'app_update')
      calls.push(args.action)
      if (args.action === 'install') throw '请先完成传输并处理草稿。'
      return { ...info, Ready: args.action === 'download' }
    },
  }
  runInNewContext(html.split('<script>')[1].split('</script>')[0], { window, document, setTimeout })
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const el = id => document.getElementById(id)
  await tick()
  assert.equal(el('release').hidden, true)
  el('check').click()
  await tick()
  assert.equal(el('release').hidden, false)
  assert.equal(el('notes').childElementCount, 0)
  el('apply').click()
  await tick()
  assert.deepEqual(calls, ['status', 'check', 'download'])
  assert.equal(el('apply').textContent, '退出并安装')
  el('apply').click()
  await tick()
  assert.match(el('updateStatus').textContent, /草稿/)
  await window.happyDOM.close()
})
