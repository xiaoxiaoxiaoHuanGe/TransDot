import { useCallback, useEffect, useState } from 'react'
import { native, type Panel, type PanelAction, type Session } from './api'
import { Notice, TitleBar } from './controls'
import { Pairing } from './Pairing'
import { Workspace } from './Workspace'
import { applyTheme, parseThemeMode, type ThemeMode } from '../../web/src/appearance'

const initial: Panel = { quick: false, pinned: false, copyEnabled: false, shortcut: 'Ctrl+Alt+T' }

export function Desktop() {
  const [panel, setPanel] = useState(initial)
  const [bridge, setBridge] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [focusVersion, setFocusVersion] = useState(0)
  const [session, setSession] = useState<Session>()
  const [revoked, setRevoked] = useState(false)
  const [notice, setNotice] = useState<{ text: string; failure: boolean }>()
  const [theme, setTheme] = useState<ThemeMode>(() => applyTheme())
  const alert = useCallback((text: string, failure = false) => setNotice({ text, failure }), [])

  useEffect(() => {
    if (!notice || notice.failure) return
    const id = window.setTimeout(() => setNotice(undefined), 1500)
    return () => window.clearTimeout(id)
  }, [notice])
  const changeTheme = (next: ThemeMode) => {
    try {
      localStorage.setItem('transdot-theme', next)
    } catch {
      /* The session can still change theme. */
    }
    setTheme(next)
  }
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)')
    const apply = () => {
      const resolved = theme === 'system' ? (media.matches ? 'dark' : 'light') : parseThemeMode(theme)
      document.documentElement.dataset.theme = resolved
      if (bridge === 'ready' && resolved !== 'system') void native(resolved).catch(() => {})
    }
    apply()
    media.addEventListener('change', apply)
    return () => media.removeEventListener('change', apply)
  }, [theme, bridge])

  const act = useCallback(
    (action: PanelAction) => {
      void native(action)
        .then((info) => {
          if (action !== 'drag' && action !== 'minimize') setPanel(info)
        })
        .catch(() => alert('桌面操作未完成，请从托盘重试。', true))
    },
    [alert]
  )
  useEffect(() => {
    if (!window.__TAURI_INTERNALS__?.invoke || !window.__transdotDesktopReceiver) return
    let active = true
    const timeout = window.setTimeout(() => setBridge('failed'), 10000)
    const update = (event: Event) => {
      const state = (event as CustomEvent<Panel>).detail
      setPanel(state)
      if (state.focus) {
        setFocusVersion((n) => n + 1)
        window.__transdotDesktopReceiver?.refresh()
      }
    }
    window.addEventListener('tdot-panel', update)
    void native('state')
      .then((state) => {
        if (active) {
          setPanel(state)
          setBridge('ready')
        }
      })
      .catch(() => {
        if (active) setBridge('failed')
      })
      .finally(() => window.clearTimeout(timeout))
    return () => {
      active = false
      window.clearTimeout(timeout)
      window.removeEventListener('tdot-panel', update)
    }
  }, [])
  const ready = useCallback(
    (identity: Session) => {
      setSession(identity)
      setRevoked(false)
      setNotice(undefined)
      act('ready')
    },
    [act]
  )
  const invalidate = useCallback(() => {
    setRevoked(true)
    setSession(undefined)
    setNotice(undefined)
    act('locked')
  }, [act])

  if (bridge === 'failed' || !window.__transdotDesktopReceiver || !window.__TAURI_INTERNALS__?.invoke) {
    return (
      <main className="window">
        <section className="empty">
          <h1>桌面组件未就绪</h1>
          <button className="primary" onClick={() => location.reload()}>
            重新加载
          </button>
        </section>
      </main>
    )
  }
  if (bridge === 'loading')
    return (
      <main className="window">
        <div className="empty" role="status">
          <i className="spinner" />
          正在打开面板…
        </div>
      </main>
    )
  return (
    <main className="window">
      {session ? (
        <Workspace
          key={session.device_id}
          session={session}
          onIdentity={ready}
          invalidate={invalidate}
          panel={panel}
          act={act}
          alert={alert}
          focusVersion={focusVersion}
          theme={theme}
          changeTheme={changeTheme}
        />
      ) : (
        <>
          <TitleBar panel={panel} act={act} status={revoked ? '等待授权' : '连接设备'} ready={false} />
          <Pairing revoked={revoked} onReady={ready} settings={() => act('settings')} />
        </>
      )}
      {notice && <Notice text={notice.text} isError={notice.failure} onClose={() => setNotice(undefined)} />}
    </main>
  )
}
