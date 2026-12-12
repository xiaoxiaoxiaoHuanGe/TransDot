import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import {
  Check,
  ChevronLeft,
  Ellipsis,
  Maximize2,
  Minus,
  Pin,
  PinOff,
  Settings2,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react'
import type { Panel, PanelAction } from './api'

type ToolProps = {
  icon: LucideIcon
  label: string
  hint?: string
  active?: boolean
  disabled?: boolean
  onClick: () => void
  className?: string
}

export function Tool({ icon: Icon, label, active, hint, disabled, onClick, className = '' }: ToolProps) {
  return (
    <button
      type="button"
      className={'tool ' + className}
      aria-label={label}
      title={hint || label}
      disabled={disabled}
      aria-pressed={active}
      onClick={onClick}
    >
      <Icon />
    </button>
  )
}

export function TitleBar({
  panel,
  act,
  status,
  ready,
  extra,
}: {
  panel: Panel
  act: (a: PanelAction) => void
  status: string
  ready: boolean
  extra?: string
}) {
  return (
    <header className="titlebar">
      <div
        className="caption"
        onMouseDown={(event) => {
          if (event.button === 0 && event.detail === 1) {
            event.preventDefault()
            act('drag')
          }
        }}
      >
        <span className="app-icon" aria-hidden="true" />
        <strong>{panel.quick ? '快速发送' : 'TransDot'}</strong>
        <span className="connection" data-live={status === '已连接'} title={extra || status} role="status">
          <i />
          {extra || status}
        </span>
      </div>
      {ready &&
        (panel.quick ? (
          <Tool icon={Maximize2} label="展开主窗口" onClick={() => act('expand')} />
        ) : (
          <>
            <Tool
              icon={Zap}
              label="快速发送"
              hint={'快速发送 · ' + panel.shortcut}
              onClick={() => act('quick')}
            />
            <Tool
              icon={panel.pinned ? PinOff : Pin}
              active={panel.pinned}
              label={panel.pinned ? '取消置顶' : '窗口置顶'}
              onClick={() => act('pin')}
            />
          </>
        ))}
      {!ready && <Tool icon={Settings2} label="连接设置" onClick={() => act('settings')} />}
      {!panel.quick && <Tool icon={Minus} label="最小化" onClick={() => act('minimize')} />}
      <Tool
        icon={X}
        label={panel.quick ? '收起快发窗' : '隐藏到托盘'}
        hint={panel.quick ? '收起 · ' + panel.shortcut.replace('Super', 'Win') + ' / Esc' : '收起 · Esc'}
        className="close"
        onClick={() => act('hide')}
      />
    </header>
  )
}

export function Flyout({
  label,
  children,
  openAt,
  close,
}: {
  label: string
  children: ReactNode
  openAt?: { x: number; y: number }
  close?: () => void
}) {
  const [expanded, setExpanded] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const id = useId()
  const visible = !!openAt || expanded
  const closeRef = useRef(close)
  closeRef.current = close
  const dismiss = () => {
    setExpanded(false)
    closeRef.current?.()
  }
  useLayoutEffect(() => {
    const menu = popup.current,
      button = trigger.current
    if (!visible || !menu || !button) return
    const rect = button.getBoundingClientRect()
    const y = openAt?.y ?? rect.bottom + 4
    const x = openAt?.x ?? rect.right - menu.offsetWidth
    menu.style.left = Math.max(6, Math.min(window.innerWidth - menu.offsetWidth - 8, x)) + 'px'
    menu.style.top =
      Math.max(
        6,
        y + menu.offsetHeight + 6 < window.innerHeight ? y : (openAt?.y ?? rect.top) - menu.offsetHeight - 4
      ) + 'px'
    const items = () => Array.from(menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
    items()[0]?.focus({ preventScroll: true })
    const outside = (event: Event) => {
      if (event.target instanceof Node && !button.parentElement?.contains(event.target)) dismiss()
    }
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        dismiss()
        button.focus({ preventScroll: true })
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const buttons = items()
        const change = event.key === 'ArrowDown' ? 1 : -1
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
        buttons[(index + buttons.length + change) % buttons.length]?.focus()
      }
    }
    document.addEventListener('keydown', key, true)
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside)
    document.addEventListener('scroll', outside, true)
    window.addEventListener('resize', dismiss)
    window.addEventListener('blur', dismiss)
    return () => {
      document.removeEventListener('keydown', key, true)
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside)
      document.removeEventListener('scroll', outside, true)
      window.removeEventListener('resize', dismiss)
      window.removeEventListener('blur', dismiss)
    }
  }, [visible, openAt])
  return (
    <div className="flyout">
      <button
        className="tool"
        ref={trigger}
        title={label}
        aria-label={label}
        aria-expanded={visible}
        aria-controls={visible ? id : undefined}
        onClick={() => (visible ? dismiss() : setExpanded(true))}
      >
        <Ellipsis />
      </button>
      {visible && (
        <div
          className="flyout-panel"
          id={id}
          ref={popup}
          role="group"
          aria-label={label}
          onClick={(e) => {
            if (e.target instanceof Element && e.target.closest('button')) dismiss()
          }}
        >
          {children}
        </div>
      )}
    </div>
  )
}

export function Sheet({
  title,
  onClose,
  children,
  className = '',
}: {
  title: string
  onClose: () => void
  children: ReactNode
  className?: string
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  useEffect(() => {
    const el = ref.current!
    el.showModal()
    return () => el.close()
  }, [])
  return (
    <dialog
      className={'sheet ' + className}
      ref={ref}
      aria-labelledby={id}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      onClick={(event) => {
        if (event.target === ref.current) onClose()
      }}
    >
      <section>
        <header>
          <h2 id={id}>{title}</h2>
          <Tool icon={X} label="关闭" onClick={onClose} />
        </header>
        {children}
      </section>
    </dialog>
  )
}

export function Notice({ text, isError, onClose }: { text: string; isError?: boolean; onClose: () => void }) {
  return (
    <div className={isError ? 'notice failure' : 'notice'} role={isError ? 'alert' : 'status'}>
      {!isError && <Check />}
      <span>{text}</span>
      {isError && <Tool icon={X} label="关闭提示" onClick={onClose} />}
    </div>
  )
}

export function Back({ onClick }: { onClick: () => void }) {
  return <Tool icon={ChevronLeft} label="返回记录" onClick={onClick} />
}
