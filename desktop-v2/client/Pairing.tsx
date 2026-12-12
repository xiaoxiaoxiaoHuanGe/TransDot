import { useEffect, useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { LockKeyhole, Monitor, Pencil, RefreshCw, Server, ShieldCheck, WifiOff } from 'lucide-react'
import { api, ApiError, errorText, getSession, unauthorized, type PairCode, type Session } from './api'
import { Tool } from './controls'

const nameKey = 'transdot.browser_device_name_v1'
export function savedDeviceName() {
  try {
    return localStorage.getItem(nameKey) || 'Windows 电脑'
  } catch {
    return 'Windows 电脑'
  }
}
export function saveDeviceName(name: string) {
  try {
    localStorage.setItem(nameKey, name)
  } catch {
    /* Display name is also stored by the server. */
  }
}

type Flow = 'pairing' | 'bootstrap' | 'rebind'
type Stage =
  | { state: 'loading' }
  | { state: 'revoked' | 'error' | 'expired' | 'rejected'; message?: string }
  | { state: 'code'; kind: Flow; code: PairCode }

export function Pairing({
  onReady,
  revoked = false,
  rebind = false,
  settings,
  onCancel,
}: {
  onReady: (session: Session) => void
  revoked?: boolean
  rebind?: boolean
  settings: () => void
  onCancel?: () => void
}) {
  const [stage, setStage] = useState<Stage>({ state: revoked ? 'revoked' : 'loading' })
  const [attempt, setAttempt] = useState(revoked ? -1 : 0)
  const [name, setName] = useState(savedDeviceName)
  const [editName, setEditName] = useState(false)
  const [now, setNow] = useState(Date.now)
  const [recovering, setRecovering] = useState(false)
  const refresh = () => {
    setEditName(false)
    setAttempt((n) => Math.max(1, n + 1))
  }

  useEffect(() => {
    if (attempt < 0) return
    const controller = new AbortController()
    const { signal } = controller
    setStage({ state: 'loading' })
    setRecovering(false)
    const start = async () => {
      let kind: Flow = 'rebind'
      if (!rebind) {
        try {
          const session = await getSession(signal)
          if (!signal.aborted) onReady(session)
          return
        } catch (e) {
          if (!unauthorized(e)) throw e
          if (attempt === 0 && e instanceof ApiError && ['DEVICE_REVOKED', 'DEVICE_EXPIRED'].includes(e.code)) {
            setStage({ state: 'revoked', message: errorText(e) })
            return
          }
        }
        const info = await api<{ initialized: boolean }>('instance/info', { signal })
        kind = info.initialized ? 'pairing' : 'bootstrap'
      }
      if (signal.aborted) return
      const code = await api<PairCode>(kind + '/sessions', {
        method: 'POST',
        body: kind === 'pairing' ? { device_name: name } : undefined,
        signal,
      })
      if (signal.aborted) return
      if (!code.qr_payload || !code.session_id || !Number.isFinite(Date.parse(code.expires_at)))
        throw new Error('无法读取配对码，请检查服务器地址。')
      setNow(Date.now())
      setStage({ state: 'code', kind, code })
    }
    void start().catch((error) => {
      if (!signal.aborted) setStage({ state: 'error', message: errorText(error) })
    })
    return () => controller.abort()
  }, [attempt, rebind, name, onReady])

  useEffect(() => {
    if (stage.state === 'expired' && !rebind) {
      const reopen = (event: Event) => {
        if ((event as CustomEvent).detail?.focus) refresh()
      }
      window.addEventListener('tdot-panel', reopen)
      return () => window.removeEventListener('tdot-panel', reopen)
    }
    if (stage.state === 'error') {
      window.addEventListener('online', refresh)
      return () => window.removeEventListener('online', refresh)
    }
    if (stage.state !== 'code') return
    const { kind, code } = stage
    const controller = new AbortController()
    const signal = controller.signal
    const deadline = Date.parse(code.expires_at)
    let approved = false
    let disconnected = false
    let retry = 0
    const tick = window.setInterval(() => {
      setNow(Date.now())
      if (Date.now() >= deadline && !approved) setStage({ state: 'expired' })
    }, 1000)
    const poll = async () => {
      try {
        if (disconnected && !approved && kind !== 'rebind') {
          // Headers (including the cookie) may have arrived before a failed read.
          try {
            const session = await getSession(signal)
            if (!signal.aborted) onReady(session)
            return
          } catch (e) {
            if (!unauthorized(e)) throw e
          }
        }
        if (!approved) {
          const response = await api<{ status: string }>(
            kind + '/sessions/' + encodeURIComponent(code.session_id) + '/status',
            { signal }
          )
          if (signal.aborted) return
          if (response.status === 'expired' || response.status === 'rejected') {
            setStage({ state: response.status })
            return
          }
          approved = response.status === 'approved' || response.status === 'consumed'
        }
        if (approved) {
          const session = await getSession(signal)
          if (!signal.aborted) onReady(session)
          return
        }
        disconnected = false
        setRecovering(false)
      } catch (error) {
        if (signal.aborted) return
        if (error instanceof ApiError && error.status < 500) {
          setStage(
            ['PAIRING_INVALID', 'PAIRING_EXPIRED'].includes(error.code)
              ? { state: 'expired' }
              : { state: 'error', message: errorText(error) }
          )
          return
        }
        disconnected = true
        setRecovering(true)
      }
      if (!signal.aborted) retry = window.setTimeout(poll, Math.max(1, code.poll_interval_seconds || 2) * 1000)
    }
    void poll()
    return () => {
      controller.abort()
      window.clearInterval(tick)
      window.clearTimeout(retry)
    }
  }, [stage, onReady])

  if (stage.state === 'loading')
    return (
      <section className="empty" role="status">
        <i className="spinner" />
        正在连接…
      </section>
    )
  if (stage.state !== 'code') {
    const problem = stage.state === 'error'
    const title =
      stage.state === 'revoked'
        ? '此设备需要重新授权'
        : stage.state === 'rejected'
          ? '手机已拒绝配对'
          : stage.state === 'expired'
            ? '配对码已过期'
            : '暂时无法连接'
    const label = problem ? '重试连接' : stage.state === 'revoked' ? '重新连接' : '生成新配对码'
    return (
      <section className="empty auth-message">
        {problem ? <WifiOff /> : <LockKeyhole />}
        <h1>{title}</h1>
        <p>
          {stage.message ||
            (stage.state === 'revoked' ? '请重新扫码并在手机上确认。' : '需要连接时，请获取新的二维码。')}
        </p>
        <button className="primary" aria-label={label} onClick={refresh}>
          <RefreshCw />
          {label}
        </button>
        {onCancel ? (
          <button className="link" onClick={onCancel}>
            取消
          </button>
        ) : (
          <button className="link" onClick={settings}>
            <Server />
            {location.host}
          </button>
        )}
      </section>
    )
  }
  const { kind, code } = stage
  const seconds = Math.max(0, Math.ceil((Date.parse(code.expires_at) - now) / 1000))
  const browser = kind === 'pairing'
  return (
    <section className={'pairing' + (rebind ? ' rebind' : '')}>
      <h1>{browser ? '连接这台电脑' : rebind ? '重新绑定手机' : '首次绑定手机'}</h1>
      <p>
        {browser
          ? '在手机上点「添加浏览器」，扫码或输入配对码。'
          : rebind
            ? '新手机扫码确认后，旧手机将失去访问权限。'
            : '在手机上点「扫码连接服务器」，核对地址和指纹。'}
      </p>
      <div className="pair-card">
        <div className="qr">
          <QRCodeSVG value={code.qr_payload} size={210} marginSize={3} level="M" />
        </div>
        {code.pairing_code && (
          <strong className="pair-number">
            {code.pairing_code.slice(0, 3)} {code.pairing_code.slice(3)}
          </strong>
        )}
        {code.instance_fingerprint && <strong>实例指纹 {code.instance_fingerprint}</strong>}
        <div className="pair-expiry" role="status">
          {recovering ? '正在恢复连接…' : seconds + ' 秒后失效'}
          <Tool label="刷新二维码" icon={RefreshCw} onClick={refresh} />
        </div>
      </div>
      {browser &&
        (editName ? (
          <form
            className="inline-form"
            onSubmit={(event) => {
              event.preventDefault()
              const value = String(new FormData(event.currentTarget).get('name')).trim()
              if (!value) return
              saveDeviceName(value)
              setName(value)
              refresh()
            }}
          >
            <input name="name" defaultValue={name} maxLength={64} required autoFocus aria-label="设备名称" />
            <button type="submit" className="subtle">
              更新配对码
            </button>
          </form>
        ) : (
          <button className="link device" onClick={() => setEditName(true)}>
            <Monitor />
            <span>{name}</span>
            <Pencil />
          </button>
        ))}
      {!rebind && (
        <button className="link" onClick={settings} title="更换服务器">
          <Server />
          {location.host}
        </button>
      )}
      {browser && (
        <p className="privacy">
          <ShieldCheck />
          公用电脑请选择「临时 1 小时」
        </p>
      )}
    </section>
  )
}
