import { useCallback, useEffect, useRef, useState, type ChangeEvent, type ClipboardEvent } from 'react'
import { fileFingerprint, partitionRepeatedFiles } from './transferTools'
import { ApiError, request, type ErrorEnvelope } from './api'
import { prepareUpload } from './uploadBody'
import { createThumbnail } from './thumbnail'
import type { TimelineMessage } from './messages'

type UploadTicket = {
  file_id: string
  upload_id: string
  filename: string
  mime_type: string
  size_bytes: number
  kind: 'image' | 'file'
  upload_url: string
  upload_format?: 'multipart'
  thumbnail_upload_url?: string
}

type UploadBatch = {
  id: string
  status: string
  total_bytes: number
  reserved_bytes: number
  expires_at: string
  uploads: UploadTicket[]
}

export type PendingUpload = {
  id: string
  file: File
  ticket: UploadTicket
  progress: number
  status: 'preparing' | 'uploading' | 'failed' | 'complete'
  error?: string
}

function uploadBinary<T>(path: string, body: Blob, contentType: string, signal: AbortSignal, onProgress?: (progress: number) => void, format?: UploadTicket['upload_format']): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', path)
    xhr.responseType = 'json'
    xhr.withCredentials = true
    xhr.setRequestHeader('Accept', 'application/json')
    const payload = prepareUpload(body, contentType, format, (key, value) => xhr.setRequestHeader(key, value))
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(Math.round((event.loaded / event.total) * 100))
    }
    xhr.onerror = () => reject(new ApiError('网络连接中断。', 0, 'NETWORK_ERROR'))
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(xhr.response as T)
        return
      }
      const envelope = (xhr.response || {}) as ErrorEnvelope
      const fallback = xhr.status === 403 ? '上传被拒绝（403），请检查服务器的文件上传策略。' : `上传失败（HTTP ${xhr.status}）`
      reject(new ApiError(envelope.error?.message || fallback, xhr.status, envelope.error?.code))
    }
    const cancel = () => xhr.abort()
    xhr.onabort = () => reject(new DOMException('上传已取消', 'AbortError'))
    xhr.onloadend = () => signal.removeEventListener('abort', cancel)
    signal.addEventListener('abort', cancel, { once: true })
    try { xhr.send(payload) } catch (error) {
      signal.removeEventListener('abort', cancel)
      reject(error)
    }
  })
}

function uploadErrorMessage(error: unknown) {
  if (!(error instanceof ApiError)) return error instanceof Error ? error.message : '上传失败。'
  const localized: Record<string, string> = {
    FILE_TOO_LARGE: '单个文件不能超过 300 MB。',
    BATCH_TOO_LARGE: '单批文件不能超过 500 MB。',
    TOO_MANY_FILES: '一次最多选择 20 个文件。',
    INSUFFICIENT_STORAGE: '服务器文件池已满。已有文件会保留到期，请删除不需要的内容或联系管理员扩容。',
    UPLOAD_EXPIRED: '上传会话已过期，请重新选择文件。',
    UPLOAD_INCOMPLETE: '文件上传不完整，请重试。',
  }
  return error.code && localized[error.code] ? localized[error.code] : error.message
}

function isPreviewableImage(file: File) {
  return ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/bmp'].includes(file.type.toLowerCase())
}

export function useUploads(
  acceptCreatedMessage: (message: TimelineMessage) => void,
  handleAuthError: (error: unknown) => boolean,
  setErrorMessage: (message: string) => void,
) {
  const [pendingUploads, setPendingUploads] = useState<PendingUpload[]>([])
  const [pasteDuplicates, setPasteDuplicates] = useState<{ fresh: File[], repeated: File[] } | null>(null)
  const uploadedFileFingerprintCountsRef = useRef<Map<string, number>>(new Map())
  const lifetime = useRef<{
    controller: AbortController, running: Set<string>, timers: Set<number>,
  } | null>(null)
  useEffect(() => {
    const owner = { controller: new AbortController(), running: new Set<string>(), timers: new Set<number>() }
    lifetime.current = owner
    return () => {
      owner.controller.abort()
      owner.timers.forEach(timer => window.clearTimeout(timer))
      lifetime.current = null
    }
  }, [])

  const updatePending = useCallback((id: string, update: Partial<PendingUpload>) => {
    setPendingUploads((current) => current.map((item) => item.id === id ? { ...item, ...update } : item))
  }, [])

  const registerFileFingerprint = useCallback((file: File) => {
    const fingerprint = fileFingerprint(file)
    const counts = uploadedFileFingerprintCountsRef.current
    counts.set(fingerprint, (counts.get(fingerprint) || 0) + 1)
  }, [])

  const unregisterFileFingerprint = useCallback((file: File) => {
    const fingerprint = fileFingerprint(file)
    const counts = uploadedFileFingerprintCountsRef.current
    const nextCount = (counts.get(fingerprint) || 0) - 1
    if (nextCount <= 0) counts.delete(fingerprint)
    else counts.set(fingerprint, nextCount)
  }, [])

  const performUpload = useCallback(async (pending: PendingUpload) => {
    const owner = lifetime.current
    if (!owner || owner.controller.signal.aborted || owner.running.has(pending.id)) return
    const { signal } = owner.controller
    owner.running.add(pending.id)
    if (pending.status === 'failed') registerFileFingerprint(pending.file)
    updatePending(pending.id, { status: 'preparing', progress: 0, error: undefined })
    try {
      if (pending.ticket.kind === 'image' && pending.ticket.thumbnail_upload_url) {
        const thumbnail = await createThumbnail(pending.file)
        await uploadBinary<void>(pending.ticket.thumbnail_upload_url, thumbnail, 'image/jpeg', signal)
      }
      updatePending(pending.id, { status: 'uploading' })
      const created = await uploadBinary<TimelineMessage>(
        pending.ticket.upload_url,
        pending.file,
        pending.file.type || 'application/octet-stream',
        signal,
        (progress) => updatePending(pending.id, { progress }),
        pending.ticket.upload_format,
      )
      if (signal.aborted) return
      if (!created?.id) throw new Error('上传未返回有效的消息。')
      acceptCreatedMessage(created)
      updatePending(pending.id, { status: 'complete', progress: 100 })
      const timer = window.setTimeout(() => {
        owner.timers.delete(timer)
        setPendingUploads(current => current.filter(item => item.id !== pending.id))
      }, 650)
      owner.timers.add(timer)
    } catch (error) {
      if (signal.aborted) return
      unregisterFileFingerprint(pending.file)
      if (handleAuthError(error)) { owner.controller.abort(); return }
      updatePending(pending.id, { status: 'failed', error: uploadErrorMessage(error) })
    } finally {
      owner.running.delete(pending.id)
    }
  }, [acceptCreatedMessage, handleAuthError, registerFileFingerprint, unregisterFileFingerprint, updatePending])

  const uploadSelectedFiles = useCallback(async (selected: File[]) => {
    const signal = lifetime.current?.controller.signal
    if (!signal || signal.aborted) return
    const files = selected.filter((file) => file.size >= 0).slice(0, 21)
    if (files.length === 0) return
    if (files.length > 20) {
      setErrorMessage('一次最多选择 20 个文件。')
      return
    }
    if (files.some((file) => file.size > 300 * 1024 * 1024)) {
      setErrorMessage('单个文件不能超过 300 MB。')
      return
    }
    if (files.reduce((total, file) => total + file.size, 0) > 500 * 1024 * 1024) {
      setErrorMessage('单批文件不能超过 500 MB。')
      return
    }
    setErrorMessage('')
    files.forEach(registerFileFingerprint)
    try {
      const batch = await request<UploadBatch>('/api/v1/upload-batches', {
        method: 'POST', signal,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          items: files.map((file) => ({
            filename: file.name,
            mime_type: file.type || 'application/octet-stream',
            size_bytes: file.size,
            kind: isPreviewableImage(file) ? 'image' : 'file',
          })),
        }),
      })
      if (signal.aborted) return
      const pending = batch.uploads.map((ticket, index): PendingUpload => ({
        id: ticket.upload_id, file: files[index], ticket, progress: 0, status: 'preparing',
      }))
      setPendingUploads((current) => [...current, ...pending])
      for (const item of pending) {
        if (signal.aborted) break
        await performUpload(item)
      }
    } catch (error) {
      if (signal.aborted) return
      files.forEach(unregisterFileFingerprint)
      if (!handleAuthError(error)) setErrorMessage(uploadErrorMessage(error))
    }
  }, [handleAuthError, performUpload, registerFileFingerprint, unregisterFileFingerprint, setErrorMessage])

  const handleFileInput = (event: ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(event.target.files || [])
    event.target.value = ''
    void uploadSelectedFiles(selected)
  }

  const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    const itemFiles = Array.from(event.clipboardData.items)
      .filter((item) => item.kind === 'file')
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null)
    const candidates = itemFiles.length > 0 ? itemFiles : Array.from(event.clipboardData.files)
    const partition = partitionRepeatedFiles(candidates, new Set(uploadedFileFingerprintCountsRef.current.keys()))
    if (partition.fresh.length === 0 && partition.repeated.length === 0) return
    event.preventDefault()
    if (partition.repeated.length > 0) {
      setPasteDuplicates(partition)
      return
    }
    void uploadSelectedFiles(partition.fresh)
  }

  return { pendingUploads, performUpload, uploadSelectedFiles, handlePaste, handleFileInput, pasteDuplicates, setPasteDuplicates }
}
