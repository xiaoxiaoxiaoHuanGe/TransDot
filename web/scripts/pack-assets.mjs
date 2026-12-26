import { readdir, readFile, writeFile } from 'node:fs/promises'
import { brotliCompressSync, gzipSync } from 'node:zlib'

// Only static, content-hashed build output. Credentials and API responses
// never pass through the compressor.
const directory = new URL('../dist/assets/', import.meta.url)
for (const name of await readdir(directory)) {
  if (!/\.(?:css|js)$/.test(name)) continue
  const data = await readFile(new URL(name, directory))
  if (data.length < 1024) continue
  for (const [suffix, compressed] of [['br', brotliCompressSync(data)], ['gz', gzipSync(data, { level: 9 })]]) {
    if (compressed.length < data.length) {
      await writeFile(new URL(name + '.' + suffix, directory), compressed)
    }
  }
}
