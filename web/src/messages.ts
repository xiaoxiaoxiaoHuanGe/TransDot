export type TimelineMessage = {
  shared_history?: boolean
  revision?: number
  edited_at?: string
  id: string
  type: 'text' | 'image' | 'file'
  batch_id: string | null
  source_device_id: string
  source_device_type: 'android_master' | 'windows_browser'
  source_device_name?: string
  text_content: string | null
  created_at: string
  metadata_expires_at: string | null
  file?: FileAttachment
}

export type FileAttachment = {
  id: string
  original_filename: string
  mime_type: string
  size_bytes: number
  status: 'uploading' | 'available' | 'expired' | 'failed' | 'deleted'
  expires_at: string | null
  expired_reason?: 'ttl' | 'capacity'
  download_url: string
  thumbnail_url?: string
}

export function fileExtension(filename: string) {
  const extension = filename.split('.').at(-1)?.toUpperCase() || 'FILE'
  return extension.length <= 5 ? extension : 'FILE'
}

export function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`
}
