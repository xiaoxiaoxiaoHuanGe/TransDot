// The server orders by (created_at, id) in UTC. Web reads oldest first and
// the desktop inbox reads newest first. REST pages can overlap live events.
type Row = {
  id: string
  created_at: string
  revision?: number
  shared_history?: boolean
  text_content?: string | null
  edited_at?: string | null
}
type Direction = 'ascending' | 'descending'

function compare(a: Row, b: Row): number {
  if (a.created_at !== b.created_at) {
    const delta = Date.parse(a.created_at) - Date.parse(b.created_at)
    if (delta) return delta
    // Date.parse truncates fractional seconds after three digits. The server
    // retains up to nine digits, including when ordering pagination cursors.
    const fraction = (s: string) => (s.match(/\.(\d+)/)?.[1] ?? '').padEnd(9, '0')
    const x = fraction(a.created_at), y = fraction(b.created_at)
    if (x !== y) return x < y ? -1 : 1
  }
  return a.id === b.id ? 0 : a.id < b.id ? -1 : 1
}
const newestFirst = (a: Row, b: Row) => compare(b, a)

export function orderTimeline<T extends Row>(rows: T[], direction: Direction = 'ascending'): T[] {
  const cmp = direction === 'ascending' ? compare : newestFirst
  for (let i = 1; i < rows.length; i++) {
    if (cmp(rows[i - 1], rows[i]) > 0) return rows.slice().sort(cmp)
  }
  return rows
}

function unchanged<T extends Row>(old: T, item: T) {
  if (old === item || (old.revision ?? 0) > (item.revision ?? 0)) return true
  const keys = Object.keys(item) as (keyof T)[]
  return keys.length === Object.keys(old).length && keys.every(key => old[key] === item[key])
}

// An update is not a grant. It can only replace content already visible here.
export function replaceRevision<T extends Row>(current: T[], update: T): T[] {
  const index = current.findIndex(item => item.id === update.id)
  if (index < 0 || unchanged(current[index], update)) return current
  const next = current.slice()
  next[index] = { ...update, shared_history: current[index].shared_history }
  return next
}

// REST owns membership, authorization and attachment availability. Retain
// only a newer text edit if an earlier request finishes after a live event.
export function reconcilePage<T extends Row>(current: T[], page: T[], direction: Direction = 'ascending'): T[] {
  const ordered = orderTimeline(page, direction)
  if (!current.length || !ordered.length) return ordered
  let previous: Map<string, T> | undefined
  let same = current.length === ordered.length
  const result = ordered.map((item, index) => {
    let old = current[index]
    if (old?.id !== item.id) {
      same = false
      previous ??= new Map(current.map(row => [row.id, row]))
      const match = previous.get(item.id)
      if (!match) return item
      old = match
    }
    if ((old.revision ?? 0) > (item.revision ?? 0)) {
      item = { ...item, revision: old.revision, text_content: old.text_content, edited_at: old.edited_at }
    }
    if (unchanged(old, item)) return old
    same = false
    return item
  })
  return same ? current : result
}

export function mergeTimeline<T extends Row>(current: T[], incoming: T[], direction: Direction = 'ascending'): T[] {
  if (!incoming.length) return current
  const cmp = direction === 'ascending' ? compare : newestFirst
  if (incoming.length === 1) {
    const item = incoming[0]
    const existing = current.findIndex(row => row.id === item.id)
    if (existing !== -1) {
      if (unchanged(current[existing], item)) return current
      const copy = current.slice()
      copy[existing] = item
      return copy
    }
    // Common case: a single new message at one end. Never sort the history.
    if (!current.length || cmp(current[current.length - 1], item) < 0) return current.concat(item)
    if (cmp(item, current[0]) < 0) return [item].concat(current)
    let lo = 0, hi = current.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (cmp(current[mid], item) < 0) lo = mid + 1
      else hi = mid
    }
    const copy = current.slice()
    copy.splice(lo, 0, item)
    return copy
  }

  const pending = new Map<string, T>()
  for (const item of incoming) {
    const old = pending.get(item.id)
    if (!old || !unchanged(old, item)) pending.set(item.id, item)
  }
  let kept = current
  for (let i = 0; i < current.length && pending.size; i++) {
    const item = pending.get(current[i].id)
    if (!item) continue
    pending.delete(item.id)
    if (unchanged(current[i], item)) continue
    if (kept === current) kept = current.slice()
    kept[i] = item
  }
  if (!pending.size) return kept
  const fresh = orderTimeline(Array.from(pending.values()), direction)
  if (!kept.length) return fresh
  if (cmp(fresh[fresh.length - 1], kept[0]) < 0) return fresh.concat(kept)
  if (cmp(kept[kept.length - 1], fresh[0]) < 0) return kept.concat(fresh)
  const result: T[] = []
  let i = 0, j = 0
  while (i < kept.length && j < fresh.length) {
    result.push(cmp(kept[i], fresh[j]) < 0 ? kept[i++] : fresh[j++])
  }
  return result.concat(kept.slice(i), fresh.slice(j))
}
