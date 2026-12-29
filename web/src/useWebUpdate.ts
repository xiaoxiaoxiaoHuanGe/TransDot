import { useEffect, useState } from 'react'

export function entry(html: string) {
  // Compare just the bundled entry. Never inject server-returned markup into the page.
  return html.match(/<script\b[^>]*\bsrc=["'](\/assets\/index-[\w-]+\.js)["']/i)?.[1]
}

export function useWebUpdate() {
  const [available, setAvailable] = useState(false)
  useEffect(() => {
    const current = entry(document.head.innerHTML)
    if (!current) return
    let stopped = false
    let next = 0
    let request: AbortController | undefined
    async function check() {
      if (stopped || document.hidden || Date.now() < next || request) return
      const controller = new AbortController()
      request = controller
      const timeout = setTimeout(() => controller.abort(), 10_000)
      next = Date.now() + 15 * 60_000
      try {
        const res = await fetch('/', { cache: 'no-store', credentials: 'omit', redirect: 'error', signal: controller.signal })
        if (!res.ok || !res.headers.get('content-type')?.includes('text/html')) return
        const latest = entry(await res.text())
        if (stopped || !latest) return
        setAvailable(latest !== current)
        next = Date.now() + 24 * 60 * 60_000
      } catch { /* checking for a new shell must not interrupt a session */ }
      finally { clearTimeout(timeout); request = undefined }
    }
    const first = setTimeout(check, 8000)
    const timer = setInterval(check, 15 * 60_000)
    document.addEventListener('visibilitychange', check)
    return () => {
      stopped = true
      clearTimeout(first)
      clearInterval(timer)
      document.removeEventListener('visibilitychange', check)
      request?.abort()
    }
  }, [])
  return available
}
