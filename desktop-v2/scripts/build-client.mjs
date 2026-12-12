import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const dir = fileURLToPath(new URL('../', import.meta.url))
const result = await build({
  absWorkingDir: dir,
  entryPoints: ['client/main.tsx'],
  outfile: 'build/bundle.js',
  bundle: true,
  format: 'iife',
  minify: true,
  target: 'chrome110',
  loader: { '.svg': 'dataurl' },
  write: false,
  legalComments: 'inline',
  nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url))],
  define: { 'process.env.NODE_ENV': '"production"' },
})
const file = (extension) => result.outputFiles.find((item) => item.path.endsWith(extension)).text
const receiver = await readFile(new URL('../src-tauri/src/inject.js', import.meta.url), 'utf8')
const js = (receiver + '\n' + file('.js')).replace(/\r\n?/g, '\n').replace(/<\/script/gi, '<\\/script')
const hash = createHash('sha256').update(js).digest('base64')
const html = [
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'sha256-' +
    hash +
    "'; style-src 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' wss: ws: ipc: http://ipc.localhost https://ipc.localhost; base-uri 'none'; form-action 'none'\">",
  '<title>TransDot</title><style>',
  file('.css'),
  '</style></head>',
  '<body><div id="root"></div><script>',
  js,
  '</script></body></html>',
].join('')
await mkdir(new URL('../build/', import.meta.url), { recursive: true })
await writeFile(new URL('../build/client.html', import.meta.url), html)
console.log('Packaged Windows UI: ' + Math.ceil(Buffer.byteLength(html) / 1024) + ' KiB')
