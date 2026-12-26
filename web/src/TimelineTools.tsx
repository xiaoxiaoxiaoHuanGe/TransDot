import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'

const paths = {
  image: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM3 17l5-5 4 4 4-5 5 6M15 7h.1',
  file: 'M20 11 11 20a5.7 5.7 0 0 1-8-8l9-9a4 4 0 0 1 5.7 5.7l-9 9a2 2 0 0 1-2.8-2.8l8-8',
  send: 'm3 4 18 8-18 8 2-8-2-8Zm2 8h9',
  device: 'M4 4h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1ZM8 20h8m-4-4v4',
  phone: 'M7 2h10a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Zm4 16h2',
  select: 'M4 6h2m4 0h10M4 12h2m4 0h10M3 18l1.5 1.5L8 16m2 2h10',
  download: 'M12 3v12m-5-5 5 5 5-5M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4',
  back: 'M20 12H4m7-7-7 7 7 7',
  zoomIn: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0ZM16 16l5 5M7 10.5h7M10.5 7v7',
  zoomOut: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0ZM16 16l5 5M7 10.5h7',
  edit: 'm15 4 5 5-11 11H4v-5L15 4Z M13 6l5 5',
  check: 'm4 12 5 5L20 6',
  close: 'M6 6l12 12M6 18 18 6',
  chat: 'M8 9h8m-8 4h5M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-8l-6 4v-4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z',
}

export function TrashIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 7h15M9 7V4.8h6V7M7 7l.8 12h8.4L17 7M10 10.5v5M14 10.5v5" /></svg>
}

export function Glyph({ name }: { name: keyof typeof paths }) {
  return <svg className="glyph" viewBox="0 0 24 24" aria-hidden="true"><path d={paths[name]} /></svg>
}

export function SearchExcerpt({ content, query }: { content: string, query: string }) {
  const term = query.trim().split(/\s+/)[0]
  const index = content.toLowerCase().indexOf(term.toLowerCase())
  if (!term || index < 0) return <span>{content.slice(0, 110)}</span>
  const start = Math.max(0, index - 22)
  const end = Math.min(content.length, index + term.length + 64)
  return <span>
    {start > 0 && '…'}{content.slice(start, index)}
    <mark>{content.slice(index, index + term.length)}</mark>
    {content.slice(index + term.length, end)}{end < content.length && '…'}
  </span>
}

// The timeline scrolls independently. Keep the menu inside the visible edge
// of the list and dismiss it when its anchor moves.
export function ActionMenu({ label, children }: { label: string, children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const id = useId()
  useLayoutEffect(() => {
    if (!open || !panel.current || !anchor.current) return
    const el = panel.current
    const button = anchor.current
    const bounds = button.getBoundingClientRect()
    const container = button.closest('.timeline-list')?.getBoundingClientRect()
    const bottom = container?.bottom ?? window.innerHeight
    const top = container?.top ?? 0
    el.style.left = Math.max(8, Math.min(bounds.right - el.offsetWidth, window.innerWidth - el.offsetWidth - 12)) + 'px'
    el.style.top = Math.max(top + 4, bounds.bottom + 6 + el.offsetHeight <= bottom ? bounds.bottom + 6 : bounds.top - el.offsetHeight - 6) + 'px'
    el.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true })
    const dismiss = () => setOpen(false)
    const outside = (event: Event) => {
      if (event.target instanceof Node && !button.parentElement?.contains(event.target)) dismiss()
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { dismiss(); button.focus({ preventScroll: true }) }
    }
    document.addEventListener('keydown', escape)
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    document.addEventListener('scroll', outside, true)
    window.addEventListener('resize', dismiss)
    return () => {
      document.removeEventListener('keydown', escape)
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
      document.removeEventListener('scroll', outside, true)
      window.removeEventListener('resize', dismiss)
    }
  }, [open])
  return (
    <div className="action-menu">
      <button type="button" ref={anchor} aria-label={label} title={label} className="tool-icon"
        aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}>
        <svg viewBox="0 0 24 24" aria-hidden="true">{[5,12,19].map(x => <circle key={x} cx={x} cy="12" r="1.65" fill="currentColor" stroke="none" />)}</svg>
      </button>
      {open && <div ref={panel} id={id} role="group" aria-label={label} className="action-panel"
        onClick={event => {
          if (event.target instanceof Element && event.target.closest('button') && !event.target.closest('.theme-switch')) setOpen(false)
        }}>{children}</div>}
    </div>
  )
}

export function CopyButton({ label, onCopy }: { label: string, onCopy: () => Promise<boolean> }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1600)
    return () => window.clearTimeout(timer)
  }, [copied])
  return <button className="tool-icon copy-button" type="button" aria-label={label} title={copied ? '已复制' : label}
    data-copied={copied} onClick={async () => setCopied(await onCopy())}>
    {copied ? <Glyph name="check" /> : <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="12" height="13" rx="2.5" /><path d="M15 8V5.5A2.5 2.5 0 0 0 12.5 3h-7A2.5 2.5 0 0 0 3 5.5v8A2.5 2.5 0 0 0 5.5 16H8" /></svg>}
  </button>
}
