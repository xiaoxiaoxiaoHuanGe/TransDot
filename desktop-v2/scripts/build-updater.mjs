import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
const cwd = new URL('../updater/', import.meta.url)
const opts = { cwd, stdio: 'inherit', env: { ...process.env, CGO_ENABLED: '0' } }
execFileSync('go', ['test', './...'], opts)
execFileSync('go', ['build', '-trimpath', '-buildvcs=false', `-ldflags=-s -w -X main.current=${version}`, '-o', '../src-tauri/tdot-update.exe', '.'],
  { ...opts, env: { ...opts.env, GOOS: 'windows', GOARCH: 'amd64' } })
