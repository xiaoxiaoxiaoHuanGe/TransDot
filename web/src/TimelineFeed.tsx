import { observePreview } from './preview'
import { Fragment, memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ActionMenu, CopyButton, Glyph, TrashIcon } from './TimelineTools'
import { sourceDeviceLabel } from './deviceManagement'
import { fileExtension, formatBytes, type FileAttachment, type TimelineMessage } from './messages'

const timeOfDay = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' })

function dayLabel(date: Date) {
  const today = new Date()
  if (date.toDateString() === today.toDateString()) return '今天'
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1)
  if (date.toDateString() === yesterday.toDateString()) return '昨天'
  return date.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', year: date.getFullYear() === today.getFullYear() ? undefined : 'numeric' })
}

const fullTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' })

type TimelineGroup = { key: string, kind: 'single' | 'images', messages: TimelineMessage[] }

function groupTimelineMessages(messages: TimelineMessage[]): TimelineGroup[] {
  const groups: TimelineGroup[] = []
  for (const message of messages) {
    const previous = groups.at(-1)
    if (message.type === 'image' && message.batch_id && previous?.kind === 'images'
      && previous.messages[0].batch_id === message.batch_id
      && previous.messages[0].source_device_id === message.source_device_id) {
      previous.messages.push(message)
    } else {
      groups.push({
        key: message.id,
        kind: message.type === 'image' ? 'images' : 'single',
        messages: [message],
      })
    }
  }
  return groups
}

function MessageActions({ onCopy, onDelete, onEdit, copyLabel, deleteLabel }: { onCopy: () => Promise<boolean>, onDelete?: () => void, onEdit?: () => void, copyLabel: string, deleteLabel: string }) {
  return (
    <div className="message-actions" aria-label="消息操作">
      <CopyButton onCopy={onCopy} label={copyLabel} />
      <ActionMenu label="更多消息操作">
        {onEdit && <button type="button" onClick={onEdit} aria-label="编辑文本"><Glyph name="edit" />编辑</button>}
        {onDelete && <button className="message-action--delete" type="button" onClick={onDelete} aria-label={deleteLabel}><TrashIcon />删除</button>}
      </ActionMenu>
    </div>
  )
}

function MessageCard({
  message,
  selection,
}: {
  message: TimelineMessage,
  selection?: { selected: boolean, onToggle: () => void },
}) {
  if (message.type === 'text') {
    return <div className="message-bubble"><p>{message.text_content}</p></div>
  }
  const file = message.file
  return (
    <div className={`file-card ${selection?.selected ? 'download-selected' : ''}`}>
      {selection && file?.status === 'available' && (
        <label className="download-check" aria-label={`选择 ${file.original_filename}`}>
          <input type="checkbox" checked={selection.selected} onChange={selection.onToggle} />
          <span aria-hidden="true">✓</span>
        </label>
      )}
      <span className="file-icon" data-ext={fileExtension(file?.original_filename || '')}>{fileExtension(file?.original_filename || '')}</span>
      <div className="file-copy"><strong title={file?.original_filename}>{file?.original_filename || '文件'}</strong><span>{formatBytes(file?.size_bytes || 0)} · {fileStatusLabel(file)}</span></div>
      {!selection && file?.status === 'available' && <a className="file-action" href={file.download_url} aria-label={`下载 ${file.original_filename}`} title="下载" download><Glyph name="download" /></a>}
    </div>
  )
}

function ImageGrid({
  messages,
  onOpen,
  selection,
}: {
  messages: TimelineMessage[],
  onOpen: (index: number) => void,
  selection?: { selectedIDs: ReadonlySet<string>, onToggle: (id: string) => void },
}) {
  const visible = messages.slice(0, 6)
  return (
    <div className={`image-grid image-grid--${Math.min(messages.length, 5)}`}>
      {visible.map((message, index) => {
        const file = message.file
        const expired = file?.status !== 'available'
        return (
          <div className={`image-tile ${selection?.selectedIDs.has(message.id) ? 'download-selected' : ''}`} key={message.id}>
            <button type="button" onClick={() => onOpen(index)} disabled={!file?.thumbnail_url && expired}>
              {file?.thumbnail_url ? <img
                ref={observePreview}
                key={file.thumbnail_url}
                src={file.thumbnail_url}
                alt={file.original_filename}
                loading="lazy"
                onError={event => { event.currentTarget.alt = '暂无预览 · ' + file.original_filename }}
              /> : <span className="image-placeholder">IMG</span>}
              {expired && <span className="image-expired">原图已过期</span>}
              {index === 5 && messages.length > 6 && <span className="image-more">+{messages.length - 5}</span>}
            </button>
            {selection && !expired && (
              <label className="download-check" aria-label={`选择 ${file?.original_filename || '图片'}`}>
                <input type="checkbox" checked={selection.selectedIDs.has(message.id)} onChange={() => selection.onToggle(message.id)} />
                <span aria-hidden="true">✓</span>
              </label>
            )}
          </div>
        )
      })}
    </div>
  )
}

function fileStatusLabel(file?: FileAttachment) {
  if (!file || file.status !== 'available') return '已过期'
  if (!file.expires_at) return '可下载'
  const hours = Math.max(0, Math.ceil((new Date(file.expires_at).getTime() - Date.now()) / 3_600_000))
  return hours >= 24 ? `${Math.ceil(hours / 24)} 天后过期` : `${hours} 小时后过期`
}

type FeedProps = {
  messages: TimelineMessage[]
  deviceID: string
  highlightedID: string
  selecting: boolean
  selectedIDs: ReadonlySet<string>
  selectedDownloadIDs: ReadonlySet<string>
  downloadSelectionOpen: boolean
  editSupported: boolean
  sending: boolean
  toggleSelection: (id: string) => void
  toggleDownloadSelection: (ids: string[]) => void
  beginEdit: (message: TimelineMessage) => void
  copyMessages: (messages: TimelineMessage[]) => Promise<boolean>
  setDeleteTargets: (messages: TimelineMessage[]) => void
  setViewer: (viewer: { images: TimelineMessage[], index: number }) => void
}

const BLOCK = 16
type BlockProps = { groups: TimelineGroup[], start: number, actions: FeedProps }

// Reserve each block's measured height when it leaves the viewport. Native
// scroll anchoring can then follow variable-height messages and image grids.
function MessageBlock({ groups, start, actions }: BlockProps) {
  const element = useRef<HTMLDivElement>(null)
  const end = Math.min(start + BLOCK, groups.length)
  const force = end > groups.length - BLOCK || (!!actions.highlightedID && groups.slice(start, end)
    .some(group => group.messages.some(message => message.id === actions.highlightedID)))
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined')
  const measured = useRef(0)
  useLayoutEffect(() => {
    const el = element.current
    if (!el || force || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting && el.contains(document.activeElement)) return
      if (!entry.isIntersecting && el.firstElementChild) measured.current = el.getBoundingClientRect().height
      setVisible(entry.isIntersecting)
    }, { root: el.closest('.timeline-list'), rootMargin: '900px 0px' })
    observer.observe(el)
    return () => observer.disconnect()
  }, [force])
  const expanded = force || visible
  return <div className="message-block" ref={element}
    style={expanded ? undefined : { height: measured.current || (end-start) * 88 }}>
    {expanded && <MessageRange groups={groups} start={start} end={end} actions={actions} />}
  </div>
}

function MessageRange({ groups, start, end, actions }: BlockProps & { end: number }) {
  const { deviceID, highlightedID, selecting, selectedIDs, toggleSelection,
    downloadSelectionOpen, selectedDownloadIDs, toggleDownloadSelection,
    sending, editSupported, beginEdit, copyMessages, setDeleteTargets, setViewer } = actions
  return groups.slice(start, end).map((group, offset) => {
    const index = start + offset
    const message = group.messages[0]
    const own = message.source_device_id === deviceID
    const date = new Date(message.created_at)
    const startsDay = !index || date.toDateString() !== new Date(groups[index - 1].messages[0].created_at).toDateString()
    return (
      <Fragment key={group.key}>
      {startsDay && <div className="day-divider"><time dateTime={message.created_at}>{dayLabel(date)}</time></div>}
      <article
        id={`message-${group.messages.find(item => highlightedID === item.id)?.id ?? message.id}`}
        className={`message-row ${message.type === 'text' ? 'message-row--text' : ''} ${group.kind === 'images' ? 'message-row--images' : ''} ${own ? 'message-row--own' : ''} ${group.messages.some((item) => highlightedID === item.id) ? 'message-row--highlighted' : ''}`}
      >
        <div className="message-meta">
          <Glyph name={message.source_device_type === 'android_master' ? 'phone' : 'device'} />
          <span>{sourceDeviceLabel(message, deviceID)}</span>
          <time dateTime={message.created_at} title={fullTime.format(date)}>{timeOfDay.format(date)}{message.edited_at ? " · 已编辑" : ""}</time>
        </div>
        <div className="message-body-line">
          {selecting && <div className="message-selection" role="group" aria-label="选择消息">{group.messages.map((item) => <label key={item.id}><input type="checkbox" checked={selectedIDs.has(item.id)} onChange={() => toggleSelection(item.id)} /><span className="visually-hidden">{item.file?.original_filename || item.text_content?.slice(0, 30) || "选择这条消息"}</span></label>)}</div>}
          {!downloadSelectionOpen && !selecting && (
            <MessageActions
              onCopy={() => copyMessages(group.messages)}
              onDelete={group.messages.some(m => m.shared_history) ? undefined : () => setDeleteTargets(group.messages)}
              onEdit={!message.shared_history && message.type === 'text' && editSupported && !sending ? () => beginEdit(message) : undefined}
              copyLabel={group.messages.length > 1 ? '复制这组文件名' : message.type === 'text' ? '复制消息' : '复制文件名'}
              deleteLabel={group.messages.length > 1 ? '删除这组消息' : '删除消息'}
            />
          )}
          {group.kind === 'images' ? (
            <ImageGrid
              messages={group.messages}
              onOpen={(index) => setViewer({ images: group.messages, index })}
              selection={downloadSelectionOpen ? { selectedIDs: selectedDownloadIDs, onToggle: (id) => toggleDownloadSelection([id]) } : undefined}
            />
          ) : (
            <MessageCard
              message={message}
              selection={downloadSelectionOpen ? { selected: selectedDownloadIDs.has(message.id), onToggle: () => toggleDownloadSelection([message.id]) } : undefined}
            />
          )}
        </div>
      </article>
      </Fragment>
    )
  })
}

export const TimelineFeed = memo(function TimelineFeed(props: FeedProps) {
  const groups = useMemo(() => groupTimelineMessages(props.messages), [props.messages])
  if (groups.length <= 2 * BLOCK) {
    return <MessageRange groups={groups} start={0} end={groups.length} actions={props} />
  }
  const blocks = []
  for (let i = 0; i < groups.length; i += BLOCK) {
    blocks.push(<MessageBlock key={groups[i].key} groups={groups} start={i} actions={props} />)
  }
  return blocks
})
