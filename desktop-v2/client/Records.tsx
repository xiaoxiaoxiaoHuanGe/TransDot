import { observePreview } from '../../web/src/preview'
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import {
  Check,
  LoaderCircle,
  Copy,
  Download,
  File,
  FileArchive,
  FileSpreadsheet,
  FileText,
  Image,
  Link2,
  Pencil,
  Text,
  Trash2,
} from 'lucide-react'
import { filePath, formatSize, messageText, type Message } from './api'
import { Flyout, Tool } from './controls'

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const shortDate = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' })
function stamp(time: string) {
  const date = new Date(time)
  const now = new Date()
  if (!Number.isFinite(date.getTime())) return ''
  if (date.toDateString() === now.toDateString()) return clock.format(date)
  if (date.toDateString() === new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).toDateString())
    return '昨天 ' + clock.format(date)
  return date.getFullYear() === now.getFullYear()
    ? shortDate.format(date) + ' ' + clock.format(date)
    : date.toLocaleDateString('zh-CN')
}

function Thumbnail({ src }: { src: string }) {
  const [attempt, retry] = useState(0)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!failed) return
    const reload = () => { setFailed(false); retry(n => n + 1) }
    const timer = attempt < 2 ? setTimeout(reload, attempt ? 2500 : 600) : undefined
    window.addEventListener('online', reload)
    return () => { clearTimeout(timer); window.removeEventListener('online', reload) }
  }, [attempt, failed])
  return failed ? null : <img key={attempt} ref={observePreview} src={src} alt="" loading="lazy" onError={() => setFailed(true)} />
}

function TypeMark({ item }: { item: Message }) {
  if (item.type === 'image') {
    const thumb = filePath(item.file?.thumbnail_url)
    return (
      <span className="kind image">
        {thumb && <Thumbnail key={thumb} src={thumb} />}
        <Image />
      </span>
    )
  }
  if (item.type === 'text')
    return /^https?:\/\/\S+$/i.test((item.text_content || '').trim()) ? (
      <span className="kind link-type">
        <Link2 />
      </span>
    ) : (
      <span className="kind text">
        <Text />
      </span>
    )
  const ext = (item.file?.original_filename || '').split('.').pop()?.toLowerCase()
  if (ext === 'pdf')
    return (
      <span className="kind pdf">
        <FileText />
      </span>
    )
  if (ext && ['csv', 'xls', 'xlsx'].includes(ext))
    return (
      <span className="kind table">
        <FileSpreadsheet />
      </span>
    )
  if (ext && ['zip', '7z', 'rar', 'gz'].includes(ext))
    return (
      <span className="kind archive">
        <FileArchive />
      </span>
    )
  return (
    <span className="kind file">
      <File />
    </span>
  )
}

function Summary({ text, query }: { text: string; query: string }) {
  const word = query.trim().split(/\s+/)[0]
  const at = word ? text.toLowerCase().indexOf(word.toLowerCase()) : -1
  if (at < 0) return <>{text.slice(0, 260)}</>
  const from = Math.max(0, at - 12)
  return (
    <>
      {from > 0 && '…'}
      {text.slice(from, at)}
      <mark>{text.slice(at, at + word.length)}</mark>
      {text.slice(at + word.length, at + word.length + 100)}
    </>
  )
}

export function RecordRow({
  item,
  own,
  compact,
  editable,
  selected,
  selecting,
  onSelect,
  query,
  copying,
  onCopy,
  onOpen,
  onEdit,
  onDelete,
  onKey,
}: {
  item: Message
  own: boolean
  compact: boolean
  editable: boolean
  selected: boolean
  selecting: boolean
  onSelect: () => void
  query: string
  copying: boolean
  onCopy: () => Promise<boolean>
  onOpen: () => void
  onEdit: () => void
  onDelete: () => void
  onKey: (e: KeyboardEvent<HTMLButtonElement>) => void
}) {
  const [popup, setPopup] = useState<{ x: number; y: number }>()
  const [copied, setCopied] = useState(false)
  const summaryID = useId()
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  useEffect(() => {
    if (!copied) return
    const id = window.setTimeout(() => setCopied(false), 1500)
    return () => window.clearTimeout(id)
  }, [copied])
  const copy = async () => {
    if (copying) return
    setCopied(false)
    const success = await onCopy()
    if (alive.current) setCopied(success)
  }
  const who = own
    ? '本机'
    : item.source_device_name || (item.source_device_type === 'android_master' ? '手机' : '其他设备')
  const file = item.file
  const download = file?.status === 'available' ? filePath(file.download_url) : undefined
  const label = item.type === 'text' ? '复制文字' : item.type === 'image' ? '复制图片' : '复制文件名'
  const detail = item.type === 'text' ? '查看全文' : item.type === 'image' ? '预览图片' : '文件详情'
  return (
    <article
      className={'record' + (selected ? ' selected' : '')}
      onContextMenu={(e) => {
        if (!selecting) {
          e.preventDefault()
          setPopup({ x: e.clientX, y: e.clientY })
        }
      }}
    >
      <button
        className="record-content"
        type="button"
        data-record={item.id}
        aria-describedby={summaryID}
        aria-label={selecting ? '选择 ' + messageText(item).slice(0, 36) : detail}
        title={selecting ? '选择消息' : compact ? label : detail}
        aria-pressed={selecting ? selected : undefined}
        onKeyDown={onKey}
        onClick={selecting ? onSelect : compact ? () => void copy() : onOpen}
      >
        {selecting ? <span className="box">{selected && <Check />}</span> : <TypeMark item={item} />}
        <span className="record-info" id={summaryID}>
          <span className="summary" dir="auto">
            <Summary text={messageText(item)} query={query} />
          </span>
          {!compact && (
            <span className="byline">
              <span className="author">{who}</span>
              {!own && item.source_authorization_mode === 'temporary' && <span>临时</span>}
              {file && <span>{formatSize(file.size_bytes)}</span>}
              {file && !download && <span>已过期</span>}
              {item.edited_at && <span>已编辑</span>}
              <time dateTime={item.created_at} title={new Date(item.created_at).toLocaleString('zh-CN')}>
                {stamp(item.created_at)}
              </time>
            </span>
          )}
        </span>
      </button>
      {!selecting && (
        <div className="row-tools">
          {file && download && !compact && (
            <a
              className="tool"
              title="下载"
              aria-label={'下载 ' + file.original_filename}
              href={download}
              download={file.original_filename}
            >
              <Download />
            </a>
          )}
          <Tool
            label={copying ? '正在复制' : label}
            className={copying ? 'copying' : copied ? 'copied' : 'copy'}
            disabled={copying || (item.type === 'image' && !download)}
            icon={copying ? LoaderCircle : copied ? Check : Copy}
            onClick={() => void copy()}
          />
          {(!compact || popup) && (
            <Flyout label="更多记录操作" openAt={popup} close={() => setPopup(undefined)}>
              <button disabled={copying || (item.type === 'image' && !download)} onClick={() => void copy()}>
                <Copy />
                {label}
              </button>
              {!compact && !item.shared_history && editable && item.type === 'text' && (
                <button onClick={onEdit}>
                  <Pencil />
                  编辑文字
                </button>
              )}
              <button onClick={onOpen}>
                <FileText />
                {detail}
              </button>
              {!compact && !item.shared_history && <button className="danger" onClick={onDelete}>
                <Trash2 />
                删除
              </button>}
            </Flyout>
          )}
        </div>
      )}
    </article>
  )
}
