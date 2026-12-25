import { useCallback, useEffect, useRef, useState } from 'react'
import {
  api,
  errorText,
  unauthorized,
  type Access,
  type FeedListener,
  type Message,
  type Page,
  type Session,
} from './api'
import { PanelClipboard } from './clipboard'
import { saveDeviceName } from './Pairing'

export type Alert = (text: string, failure?: boolean) => void
export type Status = '同步中' | '已连接' | '重连中' | '同步失败'

export function ordered(items: Message[]) {
  return [...items].sort(
    (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id.localeCompare(a.id)
  )
}

export function merge(items: Message[], update: Message[]) {
  const map = new Map(items.map((item) => [item.id, item]))
  for (const item of update) {
    const existing = map.get(item.id)
    if ((existing?.revision ?? 0) <= (item.revision ?? 0)) map.set(item.id, item)
  }
  return ordered([...map.values()])
}

export function useInbox(
  session: Session,
  invalidate: () => void,
  onIdentity: (session: Session) => void,
  alert: Alert
) {
  const [clipboard] = useState(() => new PanelClipboard())
  const [messages, setMessages] = useState<Message[]>([])
  const [connected, setConnected] = useState<Status>('同步中')
  const [cursor, setCursor] = useState('')
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [history, setHistory] = useState<Access>()
  const [permissions, setPermissions] = useState(0)
  const [canEdit, setCanEdit] = useState(false)
  const [lanDiscovery, setLanDiscovery] = useState(false)
  const [deviceName, setDeviceName] = useState(session.display_name || 'Windows 电脑')
  const [lifetime] = useState(() => new AbortController())
  const signal = lifetime.signal
  const epoch = useRef(0)
  const hasOlderPages = useRef(false)
  const live = useRef(false)
  const [search, setSearch] = useState('')
  const [results, setResults] = useState<Message[] | null>(null)
  const [searching, setSearching] = useState(false)

  const fail = useCallback(
    (error: unknown) => {
      if (signal.aborted) return
      if (unauthorized(error)) invalidate()
      else alert(errorText(error), true)
    },
    [alert, signal, invalidate]
  )

  const upsert = useCallback(
    (item: Message) => {
      if (!item?.id || signal.aborted) return
      setMessages((prev) => merge(prev, [item]))
      setResults((prev) => prev?.map((row) => (row.id === item.id ? item : row)) ?? null)
    },
    [signal]
  )
  const remove = useCallback((ids: Set<string>) => {
    ids.forEach(id => clipboard.forget(id))
    setMessages((prev) => prev.filter((item) => !ids.has(item.id)))
    setResults((prev) => prev?.filter((item) => !ids.has(item.id)) ?? null)
  }, [])
  const rename = useCallback(
    (id: string, name: string) => {
      if (id === session.device_id) {
        setDeviceName(name)
        saveDeviceName(name)
      }
      const update = (item: Message) =>
        item.source_device_id === id ? { ...item, source_device_name: name } : item
      setMessages((prev) => prev.map(update))
      setResults((prev) => prev?.map(update) ?? null)
    },
    [session.device_id]
  )

  const changeHistory = useCallback(
    (access: Access) => {
      if (access.device_id !== session.device_id) return
      setHistory(access)
      // All cached pages, open previews and pending searches share this boundary.
      clipboard.clear()
      epoch.current++
      setPermissions(epoch.current)
      setCursor('')
      setMessages([])
      setResults(null)
      setSearch('')
      hasOlderPages.current = false
      setLoading(true)
    },
    [session.device_id]
  )

  useEffect(() => {
    const feed = window.__transdotDesktopReceiver
    const listener: FeedListener = (...args) => {
      if (signal.aborted) return
      const [type, data] = args
      switch (type) {
        case 'connection':
          live.current = data
          setConnected(data ? '已连接' : '重连中')
          break
        case 'syncError':
          setConnected('同步失败')
          setLoading(false)
          break
        case 'snapshot':
          setLoading(false)
          setConnected(live.current ? '已连接' : '重连中')
          if (!hasOlderPages.current) {
            setMessages(ordered(data.messages))
            setCursor(data.next_before || '')
          } else setMessages((prev) => merge(prev, data.messages))
          break
        case 'message.created':
        case 'message.shared':
          upsert(data)
          break
        case 'message.updated': {
          const replace = (item: Message) => item.id === data.id
            ? { ...data, shared_history: item.shared_history } : item
          setMessages(prev => prev.map(replace))
          setResults(prev => prev?.map(replace) ?? null)
          break
        }
        case 'message.deleted':
          remove(new Set([data.message_id]))
          break
        case 'device.updated':
          rename(data.id, data.display_name)
          break
        case 'history.changed':
          changeHistory(data)
          break
        case 'file.expired': {
          clipboard.forget(data.message_id)
          const expire = (m: Message): Message =>
            m.id === data.message_id && m.file ? { ...m, file: { ...m.file, status: 'expired' } } : m
          setMessages((prev) => prev.map(expire))
          setResults((prev) => prev?.map(expire) ?? null)
          break
        }
        case 'identity':
          onIdentity(data)
          break
        case 'invalid':
          invalidate()
          break
        case 'copyError':
          alert('自动复制未完成，可在列表中手动复制。', true)
          break
      }
    }
    feed.start(session.device_id, listener)
    void api<{ capabilities?: string[] }>('instance/info', { signal })
      .then((info) => {
        setCanEdit(info.capabilities?.includes('message_edit_v1') || false)
        setLanDiscovery(info.capabilities?.includes('lan_discovery_v1') || false)
      })
      .catch(() => {})
    if (session.authorization_mode !== 'temporary') {
      const initial = epoch.current
      void api<Access>('history', { signal })
        .then((access) => {
          if (initial === epoch.current) setHistory(access)
        })
        .catch((e) => {
          if (unauthorized(e)) fail(e)
        })
    }
    const check = () => {
      if (
        session.authorization_mode === 'temporary' &&
        !(Date.parse(session.authorization_expires_at || '') > Date.now())
      )
        invalidate()
    }
    const timer =
      session.authorization_mode === 'temporary'
        ? window.setTimeout(
            check,
            Math.max(0, Date.parse(session.authorization_expires_at || '') - Date.now() + 1)
          )
        : undefined
    document.addEventListener('visibilitychange', check)
    window.addEventListener('focus', check)
    return () => {
      clipboard.clear()
      lifetime.abort()
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', check)
      window.removeEventListener('focus', check)
      feed.stop()
    }
  }, [session, alert, fail, upsert, remove, rename, changeHistory, invalidate, onIdentity, lifetime, signal])

  useEffect(() => {
    const query = search.trim()
    if (!query) {
      setSearching(false)
      setResults(null)
      return
    }
    const current = epoch.current
    const ctrl = new AbortController()
    setSearching(true)
    const timeout = window.setTimeout(async () => {
      try {
        const response = await api<{ results: Message[] }>('search?q=' + encodeURIComponent(query), {
          signal: ctrl.signal,
        })
        if (!ctrl.signal.aborted && current === epoch.current) setResults(response.results)
      } catch (error) {
        if (!ctrl.signal.aborted) fail(error)
      } finally {
        if (!ctrl.signal.aborted) setSearching(false)
      }
    }, 220)
    return () => {
      window.clearTimeout(timeout)
      ctrl.abort()
    }
  }, [search, fail])

  const more = async () => {
    if (!cursor || loadingMore) return
    const current = epoch.current
    setLoadingMore(true)
    try {
      const page = await api<Page>('messages?limit=50&before=' + encodeURIComponent(cursor), { signal })
      if (current !== epoch.current) return
      hasOlderPages.current = true
      setMessages((prev) => merge(prev, page.messages))
      setCursor(page.next_before || '')
    } catch (error) {
      fail(error)
    } finally {
      setLoadingMore(false)
    }
  }
  const requestAccess = async () => {
    const current = epoch.current
    try {
      const data = await api<Access>('history/request', { method: 'POST', signal })
      if (current === epoch.current) setHistory(data)
    } catch (error) {
      fail(error)
    }
  }
  const query = (value: string) => {
    setResults(null)
    setSearch(value)
  }
  return {
    messages,
    connected,
    loading,
    cursor,
    loadingMore,
    more,
    history,
    clipboard,
    permissions,
    requestAccess,
    search,
    query,
    results,
    searching,
    deviceName,
    canEdit,
    lanDiscovery,
    upsert,
    remove,
    fail,
    rename,
    signal,
    epoch,
  }
}
export type Inbox = ReturnType<typeof useInbox>
