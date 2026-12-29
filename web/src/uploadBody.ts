// A form explicitly identifies a named file. Let the browser set the boundary.
export function prepareUpload(
  blob: Blob, mime: string, format: 'multipart' | undefined,
  setHeader: (header: string, value: string) => void,
): Blob | FormData {
  // The Go parser allows 16 KiB of framing. Stay below the proxy's 300 MiB body limit.
  if (format === 'multipart' && blob instanceof File && blob.size <= 300 * 1024 * 1024 - 16 * 1024) {
    const data = new FormData()
    data.append('file', blob, blob.name)
    setHeader('X-File-Size', String(blob.size))
    return data
  }
  setHeader('Content-Type', mime || 'application/octet-stream')
  return blob
}
