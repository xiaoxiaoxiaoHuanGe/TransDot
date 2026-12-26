import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { Message } from './api'

const overscan = 6

// Keep coordinates in the full list for Home/End and arrow navigation. The
// panel has one- and two-line rows, so estimates are replaced as rows mount.
export function useRecordWindow(
  list: RefObject<HTMLDivElement | null>,
  rows: Message[],
  compact: boolean,
) {
  const [heights] = useState(() => new WeakMap<Message, number>())
  const pendingFocus = useRef<number | null>(null)
  const [version, invalidate] = useState(0)
  const [view, setView] = useState({ top: 0, height: 400, width: 0 })
  const offsets = useMemo(() => {
    if (compact) return null
    const result = [0]
    for (const row of rows) result.push(result[result.length - 1] + (heights.get(row) || 66))
    return result
  }, [rows, compact, version, heights])

  // Quick rows are one line. Avoid rebuilding thousands of offsets on every
  // incoming message. Full panel measurements disappear with the row objects.
  const offset = (index: number) => offsets ? offsets[index] : index * 48

  const sync = useCallback(() => {
    const el = list.current
    if (!el) return
    const top = el.scrollTop
    const height = el.clientHeight || 400
    const width = el.clientWidth
    setView(prev => prev.top === top && prev.height === height && prev.width === width
      ? prev : { top, height, width })
  }, [list])
  useLayoutEffect(() => {
    const el = list.current
    if (!el) return
    sync()
    el.addEventListener('scroll', sync, { passive: true })
    const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : undefined
    resize?.observe(el)
    return () => {
      resize?.disconnect()
      el.removeEventListener('scroll', sync)
    }
  }, [list, sync, compact])

  function at(y: number) {
    if (!offsets) return Math.min(rows.length, Math.floor(y / 48))
    let low = 0, high = rows.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (offsets[mid + 1] <= y) low = mid + 1
      else high = mid
    }
    return low
  }
  const top = Math.min(view.top, Math.max(0, offset(rows.length) - view.height))
  const first = Math.max(0, at(top) - overscan)
  const end = Math.min(rows.length, at(top + view.height) + overscan + 1)

  function focus(index: number) {
    const button = list.current?.querySelectorAll<HTMLButtonElement>('[data-record]')[index - first]
    if (!button) return false
    button.focus({ preventScroll: true })
    button.scrollIntoView?.({ block: 'nearest' })
    return true
  }
  function focusRecord(index: number) {
    if (index < 0 || index >= rows.length || !list.current || focus(index)) return
    pendingFocus.current = index
    list.current.scrollTop = offset(index)
    sync()
  }
  useLayoutEffect(() => {
    const el = list.current
    if (!el) return
    const target = pendingFocus.current
    if (target !== null && focus(target)) pendingFocus.current = null
    if (compact) return
    let changed = false
    el.querySelectorAll<HTMLElement>('.record').forEach((record, i) => {
      const row = rows[first + i]
      const height = record.offsetHeight
      if (row && height && height !== heights.get(row)) {
        heights.set(row, height)
        changed = true
      }
    })
    if (changed) invalidate(n => n + 1)
  }, [rows, first, end, compact, list, view, heights])

  return {
    first, items: rows.slice(first, end), before: offset(first),
    after: offset(rows.length) - offset(end), focusRecord, sync,
  }
}
