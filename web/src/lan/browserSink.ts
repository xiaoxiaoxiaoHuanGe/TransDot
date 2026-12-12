import type { ReceiveSink, WritableLike } from './peer'

const MEMORY_LIMIT = 32 * 1024 * 1024
const RETAIN_MS = 30 * 60 * 1000

async function privateFolder() {
  const root = await navigator.storage.getDirectory()
  return root.getDirectoryHandle('transdot-lan-v1', { create: true })
}

async function cleanAbandoned(folder: FileSystemDirectoryHandle) {
  for await (const key of folder.keys()) {
    const match = /^part-(\d+)-[a-f0-9-]+$/.exec(key)
    if (match && Number(match[1]) < Date.now() - 86400_000) await folder.removeEntry(key).catch(() => {})
  }
}

function download(url: string, name: string) {
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
}

// Browser downloads have no completion callback. Keep the verified content
// available for an explicit user click if the browser blocks the first attempt.
export class BrowserDownloadSink implements ReceiveSink {
  private readonly retained = new Map<string, () => void>()
  private disposed = false
  private reserved = 0
  private swept = false

  constructor(
    private readonly getFolder = privateFolder,
    private readonly startDownload = download,
    private readonly onRelease?: (url: string) => void,
  ) {}

  async open({ name, size }: Parameters<ReceiveSink['open']>[0]): Promise<WritableLike> {
    if (this.disposed) throw new Error('DESTINATION_UNAVAILABLE')
    const key = `part-${Date.now()}-${crypto.randomUUID()}`
    let folder: FileSystemDirectoryHandle | undefined
    let file: FileSystemFileHandle | undefined
    let stream: FileSystemWritableFileStream | undefined
    let chunks: BlobPart[] = []
    let sizeWritten = 0
    let aborted = false
    const cleanup = async () => {
      if (aborted) return
      aborted = true
      if (stream) await stream.abort().catch(() => {})
      if (folder) await folder.removeEntry(key)
      else this.reserved -= size
      chunks = []
    }
    try {
      folder = await this.getFolder()
      if (!this.swept) {
        this.swept = true
        void cleanAbandoned(folder).catch(() => {})
      }
      file = await folder.getFileHandle(key, { create: true })
      stream = await file.createWritable()
    } catch {
      if (folder && file) await folder.removeEntry(key).catch(() => {})
      folder = undefined
      file = undefined
      if (this.reserved + size > MEMORY_LIMIT) throw new Error('DESTINATION_SPACE_LOW')
      this.reserved += size
    }
    const output: WritableLike = {
      write: async data => {
        if (aborted || this.disposed || sizeWritten + data.length > size) throw new Error('DESTINATION_WRITE_FAILED')
        if (stream) await stream.write(data as Uint8Array<ArrayBuffer>)
        else chunks.push(data as Uint8Array<ArrayBuffer>)
        sizeWritten += data.length
      },
      close: async () => {
        if (sizeWritten !== size) throw new Error('SIZE_MISMATCH')
        if (stream) { await stream.close(); stream = undefined }
        const blob = file ? await file.getFile() : new Blob(chunks)
        chunks = []
        if (aborted || this.disposed || blob.size !== size) throw new Error('DESTINATION_WRITE_FAILED')
        const url = URL.createObjectURL(blob.slice(0, size, 'application/octet-stream'))
        output.downloadUrl = url
        const release = () => {
          clearTimeout(timer)
          this.retained.delete(url)
          URL.revokeObjectURL(url)
          void cleanup().catch(() => {})
          if (!this.disposed) this.onRelease?.(url)
        }
        const timer = setTimeout(release, RETAIN_MS)
        this.retained.set(url, release)
        if (this.retained.size > 20) this.retained.values().next().value?.()
        try { this.startDownload(url, name) } catch { /* A manual link is always shown. */ }
      },
      abort: cleanup,
    }
    return output
  }

  dispose() {
    this.disposed = true
    for (const release of this.retained.values()) release()
  }
}
