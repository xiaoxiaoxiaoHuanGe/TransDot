// A form explicitly identifies a named file. Let the browser set the boundary.
export function prepareUpload(
  blob: Blob, mime: string, format: 'multipart' | undefined,
  setHeader: (header: string, value: string) => void,
): Blob | FormData {
  if (format === 'multipart' && blob instanceof File) {
    const data = new FormData()
    data.append('file', blob, blob.name)
    setHeader('X-File-Size', String(blob.size))
    return data
  }
  setHeader('Content-Type', mime || 'application/octet-stream')
  return blob
}
