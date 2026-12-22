import { useRef, useState } from 'react'
import { fileFingerprint, partitionRepeatedFiles } from '../../web/src/transferTools'
import { api, ApiError, errorText, type Message } from './api'
import type { Inbox, Alert } from './useInbox'

type Ticket = { upload_id: string; upload_url: string; thumbnail_upload_url?: string; kind: 'image' | 'file' }
type Task = { file: File; ticket: Ticket; progress: number; error?: string }
const maxBatch = 500 * 1024 * 1024
const maxFile = 300 * 1024 * 1024

function put<T>(url: string, data: Blob, signal: AbortSignal, progress?: (value: number) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    if (!/^\/api\/v1\/uploads\/[\w-]+(\/thumbnail)?$/.test(url)) throw new Error('上传地址无效。')
    signal.throwIfAborted()
    const request = new XMLHttpRequest()
    request.open('PUT', url)
    request.responseType = 'json'
    request.setRequestHeader('Content-Type', data.type || 'application/octet-stream')
    request.setRequestHeader('Accept', 'application/json')
    request.upload.onprogress = (e) => {
      if (e.lengthComputable) progress?.(Math.round((100 * e.loaded) / e.total))
    }
    request.onload = () => {
      if (request.status >= 200 && request.status < 300) resolve(request.response)
      else reject(new ApiError(request.status, request.response?.error?.code || '', '上传失败，请重试。'))
    }
    request.onerror = () => reject(new Error('网络中断，上传失败。'))
    request.onabort = () => reject(new Error('上传已取消。'))
    const cancel = () => request.abort()
    signal.addEventListener('abort', cancel, { once: true })
    request.onloadend = () => signal.removeEventListener('abort', cancel)
    request.send(data)
  })
}

async function thumbnailBlob(blob: Blob) {
  const image = await createImageBitmap(blob)
  try {
    const scale = Math.min(1, 720 / Math.max(image.width, image.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(image.width * scale))
    canvas.height = Math.max(1, Math.round(image.height * scale))
    const context = canvas.getContext('2d')
    if (!context) throw new Error('无法处理这张图片。')
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    return new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (result) => (result ? resolve(result) : reject(new Error('无法转换图片。'))),
        'image/jpeg',
        0.84
      )
    )
  } finally {
    image.close()
  }
}

export function useUploads(inbox: Inbox, alert: Alert, onSent: () => void) {
  const [tasks, setTasks] = useState<Task[]>([])
  const [duplicates, setDuplicates] = useState<{ fresh: File[]; repeated: File[] } | null>(null)
  const fingerprints = useRef(new Set<string>())
  const [preparing, setPreparing] = useState(0)
  const active = useRef(new Set<string>())
  const upload = async (task: Task) => {
    const { file, ticket } = task
    if (active.current.has(ticket.upload_id)) return
    active.current.add(ticket.upload_id)
    fingerprints.current.add(fileFingerprint(file))
    const update = (props: Partial<Task>) =>
      setTasks((prev) => prev.map((t) => (t.ticket.upload_id === ticket.upload_id ? { ...t, ...props } : t)))
    update({ progress: 0, error: undefined })
    try {
      if (ticket.kind === 'image' && ticket.thumbnail_upload_url) {
        await put(ticket.thumbnail_upload_url, await thumbnailBlob(file), inbox.signal)
      }
      const result = await put<Message>(ticket.upload_url, file, inbox.signal, (progress) =>
        update({ progress })
      )
      if (!result?.id) throw new Error("未收到上传回执。")
      inbox.upsert(result)
      setTasks((prev) => prev.filter((t) => t.ticket.upload_id !== ticket.upload_id))
      return true
    } catch (e) {
      fingerprints.current.delete(fileFingerprint(file))
      if (e instanceof ApiError && e.status === 401) inbox.fail(e)
      else update({ error: errorText(e) })
    } finally {
      active.current.delete(ticket.upload_id)
    }
  }
  const start = async (files: File[], paste = false) => {
    if (!files.length || inbox.signal.aborted) return
    if (files.length > 20) {
      alert('一次最多 20 个文件，请分批发送。', true)
      return
    }
    if (files.some((f) => f.size > maxFile)) {
      alert('单个文件不可超过 300 MB。', true)
      return
    }
    if (files.reduce((n, f) => n + f.size, 0) > maxBatch) {
      alert('单批文件不可超过 500 MB。', true)
      return
    }
    if (paste) {
      const group = partitionRepeatedFiles(files, fingerprints.current)
      if (group.repeated.length) {
        setDuplicates(group)
        return
      }
      files = group.fresh
    }
    files.forEach((f) => fingerprints.current.add(fileFingerprint(f)))
    setPreparing((n) => n + 1)
    let prepared: Task[]
    try {
      const batch = await api<{ uploads: Ticket[] }>('upload-batches', {
        signal: inbox.signal,
        body: {
          items: files.map((f) => ({
            filename: f.name,
            mime_type: f.type || 'application/octet-stream',
            size_bytes: f.size,
            kind: /^image\/(jpeg|png|webp|gif|bmp)$/i.test(f.type) ? 'image' : 'file',
          })),
        },
      })
      if (batch.uploads.length !== files.length) throw new Error('服务器返回的文件数量不匹配。')
      prepared = files.map((file, i) => ({ file, ticket: batch.uploads[i], progress: 0 }))
      setTasks((prev) => [...prev, ...prepared])
    } catch (error) {
      files.forEach((f) => fingerprints.current.delete(fileFingerprint(f)))
      inbox.fail(error)
      return
    } finally {
      setPreparing((n) => n - 1)
    }
    let complete = true
    for (const task of prepared) {
      if (inbox.signal.aborted) return
      if (!await upload(task)) complete = false
    }
    if (complete && !inbox.signal.aborted) onSent()
  }
  return {
    tasks,
    preparing,
    start,
    retry: async (task: Task) => { if (await upload(task)) onSent() },
    discard: (id: string) => setTasks((prev) => prev.filter((t) => t.ticket.upload_id !== id)),
    duplicates,
    resolveDuplicates: (files: File[]) => {
      setDuplicates(null)
      void start(files)
    },
  }
}
