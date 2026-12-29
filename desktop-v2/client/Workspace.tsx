import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  CheckCheck,
  CheckSquare,
  Clipboard,
  CloudOff,
  Copy,
  Download,
  FileUp,
  Image,
  Inbox as InboxIcon,
  LoaderCircle,
  Monitor,
  Moon,
  Pencil,
  Radio,
  RefreshCw,
  Search,
  Settings2,
  Smartphone,
  Sun,
  Trash2,
  X,
} from 'lucide-react'
import { downloadFilesInBrowser } from '../../web/src/browserDownloads'
import { filePath, messageText, type Message, type Panel, type PanelAction, type Session } from './api'
import { useInbox, type Alert } from './useInbox'
import { useUploads } from './transfers'
import { Composer } from './Composer'
import { RecordRow } from './Records'
import { useRecordWindow } from './useRecordWindow'
import { Flyout, Sheet, TitleBar, Tool } from './controls'
import { type Overlay, RecordDialog } from './Dialogs'
import { Pairing } from './Pairing'
import { Lan } from './Lan'

const tabs = { all: '全部', text: '文字', image: '图片', file: '文件' } as const
type Tab = keyof typeof tabs
type Mode = 'system' | 'light' | 'dark'

export function Workspace({
  session,
  panel,
  act,
  focusVersion,
  alert,
  invalidate,
  onIdentity,
  theme,
  changeTheme,
}: {
  session: Session
  panel: Panel
  act: (a: PanelAction) => void
  focusVersion: number
  alert: Alert
  invalidate: () => void
  onIdentity: (s: Session) => void
  theme: Mode
  changeTheme: (m: Mode) => void
}) {
  const inbox = useInbox(session, invalidate, onIdentity, alert)
  const [uploadSuccess, setUploadSuccess] = useState<number>()
  const uploads = useUploads(inbox, alert, () => { if (panel.quick) setUploadSuccess(focusVersion) })
  const input = useRef<HTMLTextAreaElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const [filter, setFilter] = useState<Tab>('all')
  const [finding, setFinding] = useState(false)
  const [overlay, setOverlay] = useState<Overlay>()
  const [lan, setLan] = useState(false)
  const [lanReceived, setLanReceived] = useState(0)
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [drag, setDrag] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const temporary = session.authorization_mode === 'temporary'
  const quick = panel.quick
  const shownLan = lan && !quick
  const standby = session.authorization_mode === 'trusted' && inbox.lanDiscovery
  useEffect(() => {
    if (shownLan) setLanReceived(0)
  }, [shownLan])
  const query = !quick && finding ? inbox.search.trim() : ''
  const busyOverlay = !!overlay || !!uploads.duplicates
  const rows = useMemo(() => {
    if (quick) return inbox.messages
    const matches = query
      ? [
          ...(inbox.results ||
            inbox.messages.filter((m) => messageText(m).toLowerCase().includes(query.toLowerCase()))),
        ].sort((a, b) => Number(b.type === 'text') - Number(a.type === 'text'))
      : inbox.messages
    return filter === 'all' ? matches : matches.filter((m) => m.type === filter)
  }, [quick, inbox.messages, query, inbox.results, filter])
  const currentItem =
    overlay && 'id' in overlay
      ? inbox.messages.find((item) => item.id === overlay.id) ||
        inbox.results?.find((item) => item.id === overlay.id)
      : undefined
  const windowed = useRecordWindow(list, rows, quick)
  const { focusRecord, sync } = windowed
  const chosen = selected.size ? rows.filter((item) => selected.has(item.id)) : []
  const downloads = chosen.flatMap((m) => {
    const url = filePath(m.file?.download_url)
    return url && m.file?.status === 'available' ? [url] : []
  })
  const cancelSelection = () => {
    setSelected(new Set())
    setSelecting(false)
  }
  const toggle = (id: string) =>
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  const finishSearch = () => {
    inbox.query('')
    setFinding(false)
    input.current?.focus()
  }
  const startSearch = () => {
    if (quick) act('expand')
    setFinding(true)
    searchInput.current?.focus()
  }
  useEffect(() => {
    if (finding && !quick) searchInput.current?.focus()
  }, [finding, quick])
  useEffect(() => {
    if (list.current) list.current.scrollTop = 0
    sync()
  }, [query, filter, quick, focusVersion, sync])
  useEffect(() => {
    if (!inbox.permissions) return
    setOverlay(undefined)
    cancelSelection()
  }, [inbox.permissions])
  useEffect(() => {
    if (quick && busyOverlay && overlay?.type !== 'details') act('expand')
  }, [quick, busyOverlay, overlay?.type, act])
  const [transfer, setTransfer] = useState<string>()
  const [copying, setCopying] = useState<string>()
  const request = useRef(0)
  useEffect(() => {
    if (!quick || temporary || inbox.signal.aborted) return
    const timer = window.setTimeout(() => inbox.clipboard.warm(rows), 90)
    return () => window.clearTimeout(timer)
  }, [quick, temporary, rows, focusVersion, inbox.clipboard, inbox.signal])

  useEffect(() => {
    if (uploadSuccess === undefined) return
    setUploadSuccess(undefined)
    if (!uploads.preparing && !uploads.tasks.length && quick && uploadSuccess === focusVersion && !busyOverlay && !input.current?.value &&
        !document.querySelector('.composer [aria-busy=true]')) act('hide')
  }, [uploadSuccess, uploads.preparing, uploads.tasks, quick, focusVersion, busyOverlay, act])

  const copy = useCallback(
    async (item: Message) => {
      const id = ++request.current
      setTransfer(undefined)
      setCopying(item.id)
      try {
        if (!await inbox.clipboard.copy(item, setTransfer) || inbox.signal.aborted) return false
        alert(item.type === 'image' ? '已复制图片' : item.type === 'text' ? '已复制' : '已复制文件名')
        return true
      } catch (e) {
        inbox.fail(e)
        return false
      } finally {
        if (id === request.current) { setCopying(undefined); setTransfer(undefined) }
      }
    },
    [alert, inbox.fail, inbox.signal, inbox.clipboard]
  )
  const download = async () => {
    setDownloading(true)
    try {
      const count = await downloadFilesInBrowser(downloads, inbox.signal)
      alert('已发起 ' + count + ' 个下载')
      cancelSelection()
    } catch (e) {
      inbox.fail(e)
    } finally {
      setDownloading(false)
    }
  }
  const copySelection = async () => {
    try {
      if (!await inbox.clipboard.copy(chosen.map(messageText).join('\n'))) return
      alert('已复制 ' + chosen.length + ' 条文字或文件名')
      cancelSelection()
    } catch (e) {
      inbox.fail(e)
    }
  }

  const handleRowKey = (e: KeyboardEvent<HTMLButtonElement>, item: Message, index: number) => {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault()
      if (index === 0 && e.key === 'ArrowUp') (finding && !quick ? searchInput : input).current?.focus()
      else focusRecord(index + (e.key === 'ArrowUp' ? -1 : 1))
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault()
      focusRecord(e.key === 'Home' ? 0 : rows.length - 1)
    } else if (!selecting && (e.key === 'Enter' || (e.ctrlKey && e.key.toLowerCase() === 'c'))) {
      e.preventDefault()
      if (!e.repeat) void copy(item)
    } else if (!quick && !selecting && !item.shared_history && e.key === 'Delete') {
      e.preventDefault()
      setOverlay({ type: 'delete', ids: [item.id] })
    }
  }

  useEffect(() => {
    const key = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented || busyOverlay) return
      if (event.key === 'Escape') {
        event.preventDefault()
        if (quick) act('hide')
        else if (shownLan) setLan(false)
        else if (selecting) cancelSelection()
        else if (finding) finishSearch()
        else act('hide')
      } else if (!shownLan && !selecting && event.ctrlKey && ['k', 'f'].includes(event.key.toLowerCase())) {
        event.preventDefault()
        startSearch()
      } else if (
        !shownLan &&
        event.ctrlKey &&
        event.key === 'Enter' &&
        document.activeElement === searchInput.current &&
        rows.length
      ) {
        event.preventDefault()
        void copy(rows[0])
      }
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  })

  const userMenu = (
    <Flyout label="更多操作">
      <button onClick={() => setOverlay({ type: 'rename' })} title="修改本机名称">
        <Monitor />
        <span>{inbox.deviceName}</span>
        <Pencil />
      </button>
      <div className="themes">
        {(
          [
            ['system', '跟随系统', Monitor],
            ['light', '浅色', Sun],
            ['dark', '深色', Moon],
          ] as const
        ).map(([mode, label, Icon]) => (
          <button
            key={mode}
            aria-pressed={mode === theme}
            aria-label={label}
            title={label}
            onClick={() => changeTheme(mode)}
          >
            <Icon />
            {mode === 'system' ? '系统' : label}
          </button>
        ))}
      </div>
      <hr />
      <button disabled={!rows.length} onClick={() => setSelecting(true)}>
        <CheckSquare />
        批量操作
      </button>
      <button onClick={() => setLan(true)}>
        <Radio />
        局域网快传
      </button>
      {!temporary && (
        <button onClick={() => setOverlay({ type: 'rebind' })}>
          <Smartphone />
          重新绑定手机
        </button>
      )}
      <button aria-label="桌面设置" onClick={() => act('settings')}>
        <Settings2 />
        桌面设置
      </button>
    </Flyout>
  )
  const expiry =
    temporary && session.authorization_expires_at
      ? '临时 · ' +
        new Date(session.authorization_expires_at).toLocaleTimeString('zh-CN', {
          hour: '2-digit',
          minute: '2-digit',
        }) +
        ' 到期'
      : undefined
  return (
    <div
      data-update-busy={!!(uploads.preparing || uploads.tasks.length || downloading || copying || busyOverlay)}
      className={'workspace' + (quick ? ' compact' : '')}
      onPaste={(event) => {
        if (busyOverlay || shownLan) return
        const items = Array.from(event.clipboardData.items || [])
          .flatMap((item) => (item.kind === 'file' ? [item.getAsFile()] : []))
          .filter((file): file is File => !!file)
        const files = items.length ? items : Array.from(event.clipboardData.files)
        if (files.length) {
          event.preventDefault()
          void uploads.start(files, true)
        } else if (
          !selecting &&
          !(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)
        ) {
          const text = event.clipboardData.getData('text/plain')
          if (text && input.current) {
            event.preventDefault()
            const field = input.current
            field.focus()
            const start = field.selectionStart
            field.setRangeText(text, start, field.selectionEnd, 'end')
            field.dispatchEvent(new Event('input', { bubbles: true }))
          }
        }
      }}
      onDragOver={(e) => {
        e.preventDefault()
        if (!shownLan && !busyOverlay && e.dataTransfer.types.includes('Files')) setDrag(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrag(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        setDrag(false)
        if (!shownLan && !busyOverlay) void uploads.start(Array.from(e.dataTransfer.files))
      }}
    >
      <TitleBar
        ready
        panel={panel}
        status={inbox.connected}
        extra={inbox.connected === '已连接' ? transfer || expiry : undefined}
        act={act}
      />
      <div className="desk" hidden={shownLan}>
        <Composer
          input={input}
          panel={panel}
          inbox={inbox}
          alert={alert}
          focusVersion={focusVersion}
          upload={uploads.start}
          lan={() => setLan(true)}
          dismiss={() => act('hide')}
          browse={() => focusRecord(0)}
        />
        {!quick && lanReceived > 0 && (
          <button className="lan-receipt link" onClick={() => setLan(true)}>
            <Download />快传已接收 {lanReceived} 个文件
          </button>
        )}
        {(uploads.preparing > 0 || uploads.tasks.length > 0) && (
          <section className="upload-queue" aria-label="发送进度">
            {uploads.preparing > 0 && <span>正在准备文件…</span>}
            {uploads.tasks.map((task) => (
              <div className="task" key={task.ticket.upload_id}>
                <FileUp />
                <div>
                  <strong>{task.file.name}</strong>
                  {task.error ? (
                    <small className="danger">{task.error}</small>
                  ) : (
                    task.progress === 100 ? <small>等待服务器确认</small> : <progress aria-label="上传进度" value={task.progress} max="100" />
                  )}
                </div>
                {task.error && (
                  <>
                    {task.canRetry !== false && <Tool icon={RefreshCw} label="重试上传" onClick={() => void uploads.retry(task)} />}
                    <Tool
                      icon={X}
                      label="移除失败任务"
                      onClick={() => uploads.discard(task.ticket.upload_id)}
                    />
                  </>
                )}
              </div>
            ))}
          </section>
        )}
        {!quick && (
          <section className="filters" aria-label="筛选和搜索">
            {selecting ? (
              <>
                <button
                  className="link"
                  onClick={() =>
                    setSelected(chosen.length === rows.length ? new Set() : new Set(rows.map((m) => m.id)))
                  }
                >
                  <CheckCheck />
                  {chosen.length === rows.length ? '取消全选' : '全选当前'}
                </button>
                <span>已选 {chosen.length}</span>
                <span className="grow" />
                <Tool
                  icon={Copy}
                  label="复制所选文字和文件名"
                  disabled={!chosen.length}
                  onClick={() => void copySelection()}
                />
                <Tool
                  icon={Download}
                  label="批量下载"
                  disabled={downloading || !downloads.length}
                  onClick={() => void download()}
                />
                <Tool
                  icon={Trash2}
                  label="删除所选"
                  disabled={!chosen.length || chosen.some(item => item.shared_history)}
                  onClick={() => setOverlay({ type: 'delete', ids: chosen.map((m) => m.id) })}
                />
                <Tool icon={X} label="退出多选" onClick={cancelSelection} />
              </>
            ) : finding ? (
              <div className="search">
                <Search />
                <input
                  autoFocus
                  value={inbox.search}
                  ref={searchInput}
                  type="search"
                  placeholder="搜索文字或文件名"
                  aria-label="搜索文字或文件名"
                  onChange={(e) => inbox.query(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
                    if (e.key === 'ArrowDown' || (e.key === 'Enter' && !e.ctrlKey)) {
                      e.preventDefault()
                      focusRecord(0)
                    }
                  }}
                />
                {inbox.searching && <LoaderCircle className="spin" />}
                <Tool icon={X} label="退出搜索" onClick={finishSearch} />
              </div>
            ) : (
              <>
                <div className="tabs">
                  {(Object.keys(tabs) as Tab[]).map((tab) => (
                    <button
                      key={tab}
                      className="tab"
                      aria-label={tab === 'all' ? '全部记录' : '只看' + tabs[tab]}
                      aria-pressed={filter === tab}
                      onClick={() => setFilter(tab)}
                    >
                      {tabs[tab]}
                    </button>
                  ))}
                </div>
                <span className="grow" />
                <Tool icon={Search} label="搜索" hint="搜索 · Ctrl + F" onClick={startSearch} />
                {userMenu}
              </>
            )}
          </section>
        )}
        <div className="records" ref={list} aria-label="最近记录" role="region">
          {!quick && !temporary && inbox.history && !inbox.history.allowed && (
            <div className="history-notice">
              {inbox.history.status === 'pending' ? (
                '等待手机批准历史访问'
              ) : (
                <button className="link" onClick={() => void inbox.requestAccess()}>
                  申请查看更早的记录
                </button>
              )}
            </div>
          )}
          {windowed.before > 0 && <div aria-hidden="true" style={{ height: windowed.before }} />}
          {windowed.items.map((item, i) => (
            <RecordRow
              key={item.id}
              item={item}
              own={item.source_device_id === session.device_id}
              editable={inbox.canEdit}
              compact={quick}
              selected={selected.has(item.id) && !quick}
              selecting={!quick && selecting}
              onSelect={() => toggle(item.id)}
              query={query}
              copying={copying === item.id}
              onCopy={() => copy(item)}
              onOpen={() => setOverlay({ type: 'details', id: item.id, original: item })}
              onEdit={() => setOverlay({ type: 'edit', id: item.id, original: item })}
              onDelete={() => setOverlay({ type: 'delete', ids: [item.id] })}
              onKey={(e) => handleRowKey(e, item, windowed.first + i)}
            />
          ))}
          {windowed.after > 0 && <div aria-hidden="true" style={{ height: windowed.after }} />}
          {!rows.length && (
            <div className="empty records-empty">
              {inbox.loading || (query && inbox.searching) ? (
                <i className="spinner" />
              ) : inbox.connected === '同步失败' ? (
                <>
                  <CloudOff />
                  <button className="link" onClick={() => window.__transdotDesktopReceiver.refresh()}>
                    重新同步
                  </button>
                </>
              ) : (
                <>
                  {query ? <Search /> : filter === 'image' ? <Image /> : <InboxIcon />}
                  <span>
                    {query ? '没有匹配的记录' : filter === 'all' ? '暂无记录' : '暂无' + tabs[filter] + '记录'}
                  </span>
                </>
              )}
            </div>
          )}
          {!query && !!inbox.cursor && (
            <button className="load-more link" disabled={inbox.loadingMore} onClick={() => void inbox.more()}>
              {inbox.loadingMore ? '正在加载…' : '加载更早记录'}
            </button>
          )}
        </div>
        {!quick && (
          <footer>
            <button
              className="copy-state"
              onClick={() => act('settings')}
              title={
                panel.copyEnabled
                  ? '手机和可信网页发来的新内容会自动复制，点击打开设置'
                  : '点击打开设置以启用自动复制'
              }
            >
              <Clipboard />
              {panel.copyEnabled ? '自动复制已开启' : '自动复制已暂停'}
            </button>
            <button className="shortcut" onClick={() => act('settings')} title="设置快发快捷键">
              {panel.shortcut
                .replace('Super', 'Win')
                .split('+')
                .map((k) => (
                  <kbd key={k}>{k}</kbd>
                ))}
            </button>
          </footer>
        )}
      </div>
      {(lan || standby) && (
        <div className="lan-host" hidden={!shownLan}>
          <Lan active={lan} background={standby} onBack={() => setLan(false)}
            onReceived={(count) => { if (!shownLan) setLanReceived(n => n + count) }} />
        </div>
      )}
      {drag && (
        <div className="drop" role="status">
          <FileUp />
          松开发送到时间线
        </div>
      )}
      {overlay &&
        (overlay.type === 'rebind' ? (
          <Sheet title="重新绑定手机" onClose={() => setOverlay(undefined)}>
            <Pairing
              rebind
              onReady={() => setOverlay(undefined)}
              onCancel={() => setOverlay(undefined)}
              settings={() => act('settings')}
            />
          </Sheet>
        ) : (
          <RecordDialog
            key={overlay.type}
            overlay={overlay}
            item={currentItem}
            inbox={inbox}
            copy={copy}
            alert={alert}
            deviceId={session.device_id}
            close={() => setOverlay(undefined)}
            remove={(ids) => {
              inbox.remove(new Set(ids))
              cancelSelection()
            }}
            edit={(item) => setOverlay({ type: 'edit', id: item.id, original: item })}
          />
        ))}
      {uploads.duplicates && (
        <Sheet title="检测到重复粘贴" onClose={() => uploads.resolveDuplicates([])}>
          <p>{uploads.duplicates.repeated.length} 个文件已添加过。</p>
          <div className="buttons">
            <button
              className="subtle"
              onClick={() =>
                uploads.resolveDuplicates([...uploads.duplicates!.fresh, ...uploads.duplicates!.repeated])
              }
            >
              仍然全部发送
            </button>
            <button
              className="primary"
              disabled={!uploads.duplicates.fresh.length}
              onClick={() => uploads.resolveDuplicates(uploads.duplicates!.fresh)}
            >
              只发送新文件
            </button>
          </div>
        </Sheet>
      )}
    </div>
  )
}
