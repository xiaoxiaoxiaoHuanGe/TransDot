import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { CornerDownLeft, ImagePlus, Paperclip, Radio } from 'lucide-react'
import { api, errorText, maxText, textBytes, unauthorized, type Message, type Panel } from './api'
import type { Alert, Inbox } from './useInbox'
import { Tool } from './controls'

export function Composer({
  panel,
  inbox,
  alert,
  input,
  upload,
  lan,
  dismiss,
  browse,
  focusVersion,
}: {
  panel: Panel
  inbox: Inbox
  alert: Alert
  input: RefObject<HTMLTextAreaElement | null>
  upload: (files: File[], paste?: boolean) => void
  lan: () => void
  dismiss: () => void
  browse: () => void
  focusVersion: number
}) {
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const current = useRef(draft)
  const visit = useRef(focusVersion)
  const images = useRef<HTMLInputElement>(null)
  const files = useRef<HTMLInputElement>(null)
  const busy = useRef(false)
  const bytes = textBytes(draft)
  const tooLarge = bytes > maxText
  current.current = draft
  visit.current = focusVersion
  const isQuick = useRef(panel.quick)
  isQuick.current = panel.quick

  useLayoutEffect(() => {
    const field = input.current
    if (!field) return
    field.style.height = 'auto'
    field.style.height = field.scrollHeight + 'px'
  }, [input, draft, panel.quick])
  useEffect(() => {
    if (!document.querySelector('dialog[open]')) input.current?.focus({ preventScroll: true })
  }, [input, focusVersion, panel.quick])

  const send = async () => {
    if (busy.current || !draft.trim() || tooLarge) return
    busy.current = true
    const version = visit.current
    const epoch = inbox.epoch.current
    setSending(true)
    setDraft('')
    input.current?.focus()
    try {
      const sent = await api<Message>('messages/text', { body: { text: draft }, signal: inbox.signal })
      if (inbox.signal.aborted || epoch !== inbox.epoch.current) return
      if (!sent.id) throw new Error('未收到发送回执。')
      inbox.upsert(sent)
      // A slow acknowledgement must not dismiss a later invocation or draft.
      if (
        panel.quick &&
        isQuick.current &&
        visit.current === version &&
        !current.current &&
        !document.querySelector('dialog[open]')
      )
        dismiss()
      else alert('已发送')
    } catch (error) {
      if (inbox.signal.aborted) return
      if (unauthorized(error)) inbox.fail(error)
      else {
        setDraft((next) => (next ? draft + '\n' + next : draft))
        alert(errorText(error) + ' 文字已保留，请确认后重试。', true)
      }
    } finally {
      busy.current = false
      setSending(false)
    }
  }
  const choose = (e: React.ChangeEvent<HTMLInputElement>) => {
    const items = Array.from(e.currentTarget.files || [])
    e.currentTarget.value = ''
    upload(items)
  }
  return (
    <section className="composer" aria-label="快速输入">
      <textarea
        ref={input}
        rows={1}
        value={draft}
        aria-label="发送文字"
        autoComplete="off"
        spellCheck={false}
        placeholder="输入文字，或粘贴内容…"
        title="Enter 发送 · Shift + Enter 换行"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            if (!e.repeat) void send()
          } else if (e.key === 'ArrowDown' && (!draft || e.altKey)) {
            e.preventDefault()
            browse()
          }
        }}
      />
      <div className="composer-bar">
        <Tool icon={ImagePlus} label="发送图片" onClick={() => images.current?.click()} />
        <Tool icon={Paperclip} label="发送文件" onClick={() => files.current?.click()} />
        {!panel.quick && <Tool icon={Radio} label="局域网快传" onClick={lan} />}
        {bytes > maxText * 0.85 && (
          <small className={tooLarge ? 'danger' : ''}>{Math.ceil(bytes / 1024)} / 100 KB</small>
        )}
        <button
          aria-busy={sending}
          className="primary send"
          disabled={sending || !draft.trim() || tooLarge}
          onClick={() => void send()}
          aria-label="发送"
          title="发送 · Enter"
        >
          {sending ? '发送中' : '发送'}
          <CornerDownLeft />
        </button>
      </div>
      <input type="file" ref={images} hidden multiple accept="image/*" onChange={choose} />
      <input type="file" ref={files} hidden multiple onChange={choose} />
    </section>
  )
}
