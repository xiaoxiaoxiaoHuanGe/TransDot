import { describe, expect, it } from 'vitest'
import { mergeTimeline, orderTimeline, reconcilePage, replaceRevision } from './timeline'

const row = (id: string, time = '00.1', revision = 1) => ({
  id, created_at: '2026-01-01T00:00:' + time + 'Z', revision, text_content: id,
})
describe('timeline ordering', () => {
  it('uses membership and read-only status from the page while retaining only newer text', () => {
    const x = { ...row('x','00',4), text_content:'four', shared_history:false }
    const initial = [x, row('y','01')]
    const page = [{ ...row('x','00',2), shared_history:true }]
    const next = reconcilePage(initial, page)
    expect(next).toHaveLength(1)
    expect(next[0]).toMatchObject({ revision:4, text_content:'four', shared_history:true })
    expect(reconcilePage(initial, initial.slice())).toBe(initial)
    expect(reconcilePage(initial, [])).toEqual([])
  })
  it('agrees with the server cursor within a millisecond and at the exact second', () => {
    const a = row('z', '00'), b = row('y', '00.000000001'), c = row('a', '00.000000002')
    const d = row('b', '00.000000002')
    expect(orderTimeline([d, c, b, a])).toEqual([a,b,c,d])
    expect(orderTimeline([d,c,a,b], 'descending')).toEqual([d,c,b,a])
  })

  it.each(['ascending', 'descending'] as const)('merges page overlaps, edits and delayed creations %s', direction => {
    const a = row('a', '01'), b = row('b', '02', 2), c = row('c', '03'), d = row('d', '04')
    const current = orderTimeline([a,c], direction)
    const combined = mergeTimeline(current, [d,b,row('b','02',1),a], direction)
    expect(combined).toEqual(orderTimeline([a,b,c,d], direction))
    expect(mergeTimeline(current,[b],direction)).toEqual(orderTimeline([a,b,c],direction))
    expect(mergeTimeline(combined,[row('b','02')],direction)).toBe(combined)
    expect(mergeTimeline(combined,[],direction)).toBe(combined)
    expect(mergeTimeline(combined,[{...b}],direction)).toBe(combined)
    expect(mergeTimeline(combined,[row('b','02',3)],direction).find(m => m.id==='b')?.revision).toBe(3)
  })

  it('leaves sources unchanged, respects the current share scope and never inserts absent edits', () => {
    const a = {...row('a','00',2), shared_history:true}
    const list = [a]
    expect(replaceRevision(list,row('x'))).toBe(list)
    expect(replaceRevision(list,row('a','00',1))).toBe(list)
    expect(replaceRevision(list,row('a','00',3))[0]).toMatchObject({shared_history:true, revision:3})
    expect(a.revision).toBe(2)
  })

  it('handles bursts without duplicating ids or retaining stale edits', () => {
    let values: ReturnType<typeof row>[] = []
    for (let page=0;page<100;page++) {
      const update=Array.from({length:100},(_,i)=>row(String(100*page+i).padStart(5,'0')))
      values=mergeTimeline(values,update)
      values=mergeTimeline(values,update)
    }
    expect(values).toHaveLength(10000)
    expect(values[0].id).toBe('00000')
    expect(values.at(-1)?.id).toBe('09999')
  })
})
