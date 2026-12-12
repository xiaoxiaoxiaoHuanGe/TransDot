import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import {
  HIGH_WATER_BYTES,
  LAN_CHUNK_BYTES,
  LOW_WATER_BYTES,
  MAX_LAN_FILES,
  encodeControl,
  parseControl,
  sanitizeFilename,
  uniqueFilename,
  validateQueue,
} from './protocol'
import { isHostCandidate, type LanIceCandidate, type LanSignalEvent } from './signaling'
import type { DirectoryHandle, FileOffer, LanControlFrame } from './types'

export const BUFFERED_AMOUNT_HIGH = HIGH_WATER_BYTES
export const BUFFERED_AMOUNT_LOW = LOW_WATER_BYTES
const IO_BATCH_BYTES = 1024 * 1024
const MAX_RECEIVE_BACKLOG = 32 * IO_BATCH_BYTES

export interface SignalTransport {
  subscribe(listener: (event: LanSignalEvent) => void): () => void
  sendOffer(sdp: string): boolean
  sendICE(candidate: LanIceCandidate): boolean
  markConnected(): boolean
  cancel(): boolean
  reconnect?(): boolean
  setStandby?(standby: boolean): void
  close?(): void
}

export interface DataChannelLike {
  readyState: string
  bufferedAmount: number
  bufferedAmountLowThreshold: number
  binaryType: string
  onopen: (() => void) | null
  onclose: (() => void) | null
  onerror: (() => void) | null
  onmessage: ((event: { data: string | ArrayBuffer }) => void) | null
  onbufferedamountlow: (() => void) | null
  send(data: string | ArrayBuffer | Uint8Array): void
  close(): void
}

export interface PeerConnectionLike {
  connectionState: string
  onicecandidate: ((event: { candidate: LanIceCandidate | null }) => void) | null
  onconnectionstatechange: (() => void) | null
  createDataChannel(label: string, options: RTCDataChannelInit): DataChannelLike
  createOffer(): Promise<RTCSessionDescriptionInit>
  setLocalDescription(description: RTCSessionDescriptionInit): Promise<void>
  setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void>
  addIceCandidate(candidate: RTCIceCandidateInit): Promise<void>
  close(): void
}

export type LanTransferItem = {
  id: string
  name: string
  size: number
  direction: 'sending' | 'receiving'
  status: 'queued' | 'transferring' | 'completed' | 'failed' | 'cancelled'
  transferredBytes: number
  progress: number
  speedBytesPerSecond: number
  downloadUrl?: string
  error?: string
}

export type LanPeerState = {
  peer?: { id: string, name: string, kind: string, temporary: boolean }
  status: 'waiting' | 'connecting' | 'connected' | 'transferring' | 'failed' | 'closed'
  items: readonly LanTransferItem[]
  currentFileId?: string
  error?: string
}

export type LanPeerDependencies = {
  setTimeout(callback: () => void, delay: number): unknown
  clearTimeout(handle: unknown): void
  now(): number
  id(): string
}

type StateListener = (state: LanPeerState) => void
export type ReceiveSink = {
  open(offer: Pick<FileOffer, 'name' | 'mime' | 'size'>): Promise<WritableLike>
}
export type WritableLike = {
  name?: string
  downloadUrl?: string
  write(data: Uint8Array): Promise<void>
  close(): Promise<void>
  abort?(): Promise<void>
}
type FileHandleLike = { createWritable(): Promise<WritableLike>, getFile?(): Promise<File> }
type SendRecord = LanTransferItem & { file?: File, startedAt: number }
type ReceiveRecord = {
  offer: FileOffer
  name: string
  directory?: DirectoryHandle
  batch?: Uint8Array
  pendingWrite?: Promise<void>
  offset: number
  writable: WritableLike
  hash: ReturnType<typeof sha256.create>
  receivedBytes: number
  startedAt: number
  lastActivity: number
  idleTimer?: unknown
  active: boolean
  cleanup?: Promise<void>
}

const defaultDependencies: LanPeerDependencies = {
  setTimeout: (callback, delay) => globalThis.setTimeout(callback, delay),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
  id: () => crypto.randomUUID(),
}

export class LanPeer {
  state: LanPeerState = { status: 'waiting', items: [] }
  private readonly listeners = new Set<StateListener>()
  private readonly unsubscribe: () => void
  private readonly dependencies: LanPeerDependencies
  private connection?: PeerConnectionLike
  private channel?: DataChannelLike
  private timeout?: unknown
  private queue: SendRecord[] = []
  private current?: SendRecord
  private receiveDirectory?: DirectoryHandle
  private receiveSink?: ReceiveSink
  private releasePressure?: () => void
  private sending = false
  private offerTimer?: unknown
  private discardIncoming = false
  private incoming?: ReceiveRecord
  private preparing?: DataChannelLike
  private receivedNames = new Set<string>()
  private receiveChain = Promise.resolve()
  private transferGeneration = 0
  private incomingOfferCount = 0
  private remoteDescriptionSet = false
  private pendingRemoteIce: LanIceCandidate[] = []
  private activeSessionId = ''
  private lastProgressAt = -Infinity

  constructor(
    private readonly signaling: SignalTransport,
    private readonly peerFactory: (configuration: RTCConfiguration) => PeerConnectionLike =
      (configuration) => new RTCPeerConnection(configuration) as unknown as PeerConnectionLike,
    dependencies: Partial<LanPeerDependencies> = {},
  ) {
    this.dependencies = { ...defaultDependencies, ...dependencies }
    this.unsubscribe = signaling.subscribe((event) => { void this.handleSignal(event) })
  }

  subscribe(listener: StateListener) {
    this.listeners.add(listener)
    listener(this.state)
    return () => this.listeners.delete(listener)
  }

  setReceiveDirectory(directory?: DirectoryHandle) {
    this.receiveDirectory = directory
    if (directory) this.receiveSink = undefined
  }

  setReceiveSink(sink?: ReceiveSink) {
    this.receiveSink = sink
    if (sink) this.receiveDirectory = undefined
  }

  setStandby(standby: boolean) {
    this.signaling.setStandby?.(standby)
  }

  forgetDownload(url: string) {
    this.setState({ ...this.state, items: this.state.items.filter(item => item.downloadUrl !== url) })
  }

  reconnect() {
    if (this.state.status !== 'failed' && this.state.status !== 'waiting') return false
    if (!this.signaling.reconnect?.()) return false
    this.activeSessionId = ''
    this.setState({ status: 'waiting', items: this.state.items })
    return true
  }

  sendFiles(files: readonly File[]) {
    const pendingFiles = this.queue.filter((item) => item.status !== 'completed' && item.status !== 'cancelled')
    validateQueue([...pendingFiles, ...files])
    const records = files.map((file): SendRecord => ({
      id: this.dependencies.id(), file, name: sanitizeFilename(file.name), size: file.size,
      direction: 'sending', status: 'queued', transferredBytes: 0, progress: 0,
      speedBytesPerSecond: 0, startedAt: 0,
    }))
    this.queue.push(...records)
    this.publishItems()
    this.startNext()
    return records.map((record) => record.id)
  }

  retry(fileId: string) {
    const item = this.queue.find((candidate) => candidate.id === fileId)
    if (!item || (item.status !== 'failed' && item.status !== 'cancelled')) return false
    item.status = 'queued'
    item.error = undefined
    item.transferredBytes = 0
    item.progress = 0
    item.speedBytesPerSecond = 0
    if (this.state.status === 'failed') this.reconnect()
    this.publishItems()
    this.startNext()
    return true
  }

  cancelTransfer() {
    if (!this.channel || this.channel.readyState !== 'open') return false
    if (this.incoming) {
      void this.cancelIncomingByUser()
      return true
    }
    if (!this.current) return false
    const cancelled = this.current
    this.stopSend()
    this.sendControl({ type: 'transfer_cancel', file_id: cancelled.id })
    cancelled.status = 'cancelled'
    cancelled.error = 'TRANSFER_CANCELLED'
    this.current = undefined
    this.publishItems()
    this.startNext()
    return true
  }

  close() {
    if (this.state.status === 'closed') return
    this.stopSend()
    const incoming = this.incoming
    this.incoming = undefined
    this.clearConnection()
    this.unsubscribe()
    this.signaling.close?.()
    this.setState({ ...this.state, status: 'closed', currentFileId: undefined, error: undefined })
    if (incoming) void this.cleanupIncomingRecord(incoming)
  }

  private async handleSignal(event: LanSignalEvent) {
    if (event.type === 'lan.peer_online') {
      if (!event.sessionId || event.sessionId === this.activeSessionId) return
      if (this.activeSessionId) await this.terminateActiveTransfers('LAN_PEER_OFFLINE', 'waiting')
      this.activeSessionId = event.sessionId
      const info = event.data as Partial<NonNullable<LanPeerState['peer']>> | undefined
      this.state = { ...this.state, peer: info && typeof info.id === 'string' ? {
        id: info.id, name: dataString(info, 'name'), kind: dataString(info, 'kind'), temporary: Boolean(info.temporary),
      } : undefined }
      this.incomingOfferCount = 0
      await this.connect()
      return
    }
    if (event.type !== 'lan.waiting' && event.sessionId !== this.activeSessionId) return
    if (event.type === 'lan.answer') {
      const sdp = dataString(event.data, 'sdp')
      const connection = this.connection
      if (sdp && connection) {
        try {
          await connection.setRemoteDescription({ type: 'answer', sdp })
          if (connection !== this.connection) return
          this.remoteDescriptionSet = true
          const pending = this.pendingRemoteIce.splice(0)
          for (const candidate of pending) {
            await connection.addIceCandidate(candidate)
            if (connection !== this.connection) return
          }
        } catch {
          if (connection === this.connection) await this.fail('LAN_NEGOTIATION_FAILED')
        }
      }
      return
    }
    if (event.type === 'lan.ice') {
      const candidate = signalIceCandidate(event.data)
      const connection = this.connection
      if (candidate && isHostCandidate(candidate.candidate) && connection) {
        if (!this.remoteDescriptionSet) this.pendingRemoteIce.push(candidate)
        else {
          try { await connection.addIceCandidate(candidate) } catch {
            if (connection === this.connection) await this.fail('LAN_NEGOTIATION_FAILED')
          }
        }
      }
      return
    }
    if (event.type === 'lan.waiting' || event.type === 'lan.peer_offline' || event.type === 'lan.cancelled') {
      this.activeSessionId = ''
      this.incomingOfferCount = 0
      await this.terminateActiveTransfers('LAN_PEER_OFFLINE', 'waiting')
      return
    }
    if (event.type === 'lan.error') await this.fail(dataString(event.data, 'code') || 'LAN_SIGNAL_ERROR')
  }

  private async connect() {
    if (this.state.status === 'connecting' || this.state.status === 'connected' || this.state.status === 'transferring') return
    this.clearConnection()
    this.setState({ ...this.state, status: 'connecting', error: undefined })
    const connection = this.peerFactory({ iceServers: [] })
    const channel = connection.createDataChannel('transdot-lan', { ordered: true })
    channel.binaryType = 'arraybuffer'
    channel.bufferedAmountLowThreshold = BUFFERED_AMOUNT_LOW
    this.connection = connection
    this.channel = channel
    channel.onopen = () => {
      this.clearConnectTimeout()
      this.signaling.markConnected()
      this.setState({ ...this.state, status: 'connected', error: undefined })
      this.startNext()
    }
    channel.onclose = () => { if (this.state.status !== 'closed' && this.state.status !== 'failed' && this.connection) void this.fail('LAN_PEER_OFFLINE') }
    channel.onerror = () => { void this.fail('LAN_DATA_CHANNEL_ERROR') }
    this.receiveChain = Promise.resolve()
    this.discardIncoming = false
    let backlog = 0
    channel.onmessage = ({ data }) => {
      const bytes = typeof data === 'string' ? data.length * 2 : data.byteLength
      backlog += bytes
      if (bytes > LAN_CHUNK_BYTES || backlog > MAX_RECEIVE_BACKLOG) {
        void this.fail(backlog > MAX_RECEIVE_BACKLOG ? 'DESTINATION_TOO_SLOW' : 'LAN_PROTOCOL_ERROR')
        return
      }
      this.receiveChain = this.receiveChain.then(async () => {
        backlog -= bytes
        if (channel === this.channel) await this.receiveData(data)
      }).catch(() => { if (channel === this.channel) return this.fail('LAN_PROTOCOL_ERROR') })
    }
    connection.onconnectionstatechange = () => {
      if (connection === this.connection && (connection.connectionState === 'failed' || connection.connectionState === 'disconnected')) {
        void this.fail('LAN_PEER_OFFLINE')
      }
    }
    connection.onicecandidate = (event) => {
      if (connection === this.connection && event.candidate && isHostCandidate(event.candidate.candidate)) {
        this.signaling.sendICE(event.candidate)
      }
    }
    this.timeout = this.dependencies.setTimeout(() => {
      if (this.state.status === 'connecting') {
        this.signaling.cancel()
        void this.fail('LAN_CONNECT_TIMEOUT')
      }
    }, 8_000)
    try {
      const offer = await connection.createOffer()
      if (connection !== this.connection) return
      await connection.setLocalDescription(offer)
      if (connection !== this.connection) return
      if (!offer.sdp || !this.signaling.sendOffer(offer.sdp)) void this.fail('LAN_SIGNAL_DISCONNECTED')
    } catch {
      if (connection === this.connection) void this.fail('LAN_NEGOTIATION_FAILED')
    }
  }

  private startNext() {
    if (this.current || this.incoming || this.preparing || this.channel?.readyState !== 'open') return
    const next = this.queue.find((item) => item.status === 'queued')
    if (!next) {
      if (this.state.status === 'transferring') {
        this.sendControl({ type: 'queue_complete' })
        this.setState({ ...this.state, status: 'connected', currentFileId: undefined })
      }
      return
    }
    next.status = 'transferring'
    next.startedAt = this.dependencies.now()
    this.current = next
    this.watchResponse(next)
    this.publishItems()
    this.sendControl({
      type: 'file_offer', file_id: next.id, name: next.name,
      mime: next.file?.type || 'application/octet-stream', size: next.size,
    })
  }

  private async sendCurrent(record: SendRecord) {
    const generation = this.transferGeneration
    const channel = this.channel
    const file = record.file
    if (!channel || channel.readyState !== 'open' || !file) return
    this.lastProgressAt = -Infinity
    const hash = sha256.create()
    // A cancelled send may never await the prefetched read. Observe failures
    // immediately and surface them only if this generation is still active.
    const read = async (offset: number) => {
      try {
        return new Uint8Array(await file.slice(offset, offset + IO_BATCH_BYTES).arrayBuffer())
      } catch {
        return null
      }
    }
    let next = record.size ? read(0) : undefined
    for (let offset = 0; offset < record.size; offset += IO_BATCH_BYTES) {
      if (!this.isActiveSend(record, generation, channel)) return
      const block = await next
      if (!this.isActiveSend(record, generation, channel)) return
      if (!block || block.length !== Math.min(IO_BATCH_BYTES, record.size - offset)) throw new Error('LAN_SEND_FAILED')
      const following = offset + IO_BATCH_BYTES
      next = following < record.size ? read(following) : undefined
      hash.update(block)
      for (let i = 0; i < block.length; i += LAN_CHUNK_BYTES) {
        if (channel.bufferedAmount >= BUFFERED_AMOUNT_HIGH) await this.waitForWritableChannel(channel)
        if (!this.isActiveSend(record, generation, channel)) return
        const chunk = block.subarray(i, i + LAN_CHUNK_BYTES)
        channel.send(chunk)
        record.transferredBytes += chunk.byteLength
        record.progress = record.transferredBytes / record.size
        if (this.progressDue()) {
          record.speedBytesPerSecond = transferSpeed(record.transferredBytes, record.startedAt, this.dependencies.now())
          this.publishItems()
        }
      }
    }
    if (!this.isActiveSend(record, generation, channel)) return
    record.progress = record.size === 0 ? 1 : record.progress
    channel.send(encodeControl({ type: 'file_complete', file_id: record.id, sha256: bytesToHex(hash.digest()) }))
    this.watchResponse(record)
    this.publishItems()
  }

  private isActiveSend(record: SendRecord, generation: number, channel: DataChannelLike) {
    return generation === this.transferGeneration && this.current === record
      && this.channel === channel && channel.readyState === 'open'
  }

  private watchResponse(record: SendRecord) {
    this.clearResponseTimeout()
    this.offerTimer = this.dependencies.setTimeout(() => {
      if (this.current === record) void this.fail('LAN_TRANSFER_TIMEOUT')
    }, 60_000)
  }

  private clearResponseTimeout() {
    if (this.offerTimer !== undefined) this.dependencies.clearTimeout(this.offerTimer)
    this.offerTimer = undefined
  }

  private stopSend() {
    this.transferGeneration++
    this.sending = false
    this.clearResponseTimeout()
    this.releasePressure?.()
  }

  private waitForWritableChannel(channel: DataChannelLike) {
    return new Promise<void>((resolve) => {
      const timer = this.dependencies.setTimeout(() => { void this.fail('LAN_TRANSFER_TIMEOUT') }, 60_000)
      this.releasePressure = channel.onbufferedamountlow = () => {
        this.dependencies.clearTimeout(timer)
        channel.onbufferedamountlow = null
        this.releasePressure = undefined
        resolve()
      }
      if (channel.bufferedAmount <= BUFFERED_AMOUNT_LOW) this.releasePressure()
    })
  }

  private async receiveData(data: string | ArrayBuffer) {
    if (typeof data !== 'string') {
      if (this.discardIncoming) return
      await this.receiveChunk(new Uint8Array(data))
      return
    }
    const frame = parseControl(data)
    const current = this.current
    if (frame.type === 'file_accept' && current && current.id === frame.file_id) {
      if (this.sending) return
      this.sending = true
      this.clearResponseTimeout()
      const generation = ++this.transferGeneration
      void this.sendCurrent(current).catch(() => {
        if (this.transferGeneration === generation) void this.fail('LAN_SEND_FAILED')
      })
      return
    }
    if (frame.type === 'transfer_cancel' && current && current.id === frame.file_id) {
      this.failCurrent('TRANSFER_CANCELLED')
      return
    }
    if (frame.type === 'file_verified' && current && current.id === frame.file_id) {
      if (current.transferredBytes !== current.size || !this.sending) throw new Error('LAN_PROTOCOL_ERROR')
      this.stopSend()
      current.speedBytesPerSecond = transferSpeed(current.size, current.startedAt, this.dependencies.now())
      current.status = 'completed'
      delete current.file
      current.progress = 1
      current.transferredBytes = current.size
      this.current = undefined
      this.publishItems()
      this.startNext()
      return
    }
    if ((frame.type === 'file_reject' || frame.type === 'file_failed') && this.current?.id === frame.file_id) {
      this.failCurrent(frame.code)
      return
    }
    if (frame.type === 'file_offer') {
      this.discardIncoming = false
      if (this.incomingOfferCount >= MAX_LAN_FILES) {
        this.sendControl({ type: 'file_reject', file_id: frame.file_id, code: 'TOO_MANY_FILES' })
        return
      }
      this.incomingOfferCount += 1
      await this.acceptIncoming(frame)
      return
    }
    if (frame.type === 'queue_complete') {
      this.incomingOfferCount = 0
      return
    }
    if (frame.type === 'file_complete') {
      if (this.discardIncoming) return
      await this.completeIncoming(frame.file_id, frame.sha256)
      return
    }
    if (frame.type === 'transfer_cancel' && this.incoming?.offer.file_id === frame.file_id) {
      await this.cancelIncoming('TRANSFER_CANCELLED', false)
    }
  }

  private async acceptIncoming(offer: FileOffer) {
    const directory = this.receiveDirectory
    const sink = this.receiveSink
    const channel = this.channel
    if ((!directory?.getFileHandle && !sink) || !channel || channel.readyState !== 'open' || this.current || this.incoming) {
      this.sendControl({ type: 'file_reject', file_id: offer.file_id, code: this.current || this.incoming ? 'LAN_TRANSFER_BUSY' : 'DESTINATION_UNAVAILABLE' })
      return
    }
    this.preparing = channel
    let name = sanitizeFilename(offer.name)
    let created = false
    try {
      let writable: WritableLike
      if (sink) {
        writable = await sink.open({ name, size: offer.size, mime: offer.mime })
        name = writable.name || name
      } else if (directory?.getFileHandle) {
        name = await availableName(directory, name, this.receivedNames)
        if (channel !== this.channel) return
        const handle = await directory.getFileHandle(name, { create: true }) as FileHandleLike
        if (handle.getFile && (await handle.getFile()).size !== 0) throw new Error('DESTINATION_UNAVAILABLE')
        created = true
        if (channel !== this.channel) { await directory.removeEntry?.(name); return }
        writable = await handle.createWritable()
      } else {
        throw new Error('DESTINATION_UNAVAILABLE')
      }
      const incoming: ReceiveRecord = {
        offer, name, directory, writable, hash: sha256.create(),
        receivedBytes: 0, offset: 0, startedAt: this.dependencies.now(), lastActivity: this.dependencies.now(), active: true,
      }
      if (channel !== this.channel || channel.readyState !== 'open') {
        await this.cleanupIncomingRecord(incoming)
        return
      }
      if (directory) this.receivedNames.add(name)
      this.incoming = incoming
      this.watchIncoming(incoming)
      this.lastProgressAt = -Infinity
      this.setState({
        ...this.state,
        status: 'transferring',
        currentFileId: offer.file_id,
        items: [...this.state.items.filter(item => item.id !== offer.file_id), transferItem(offer.file_id, name, offer.size, 'receiving')],
      })
      this.sendControl({ type: 'file_accept', file_id: offer.file_id })
    } catch (error) {
      if (created && !this.incoming) await directory?.removeEntry?.(name).catch(() => {})
      if (channel === this.channel && channel.readyState === 'open') {
        if (this.incoming) { await this.fail('LAN_PEER_OFFLINE'); return }
        const code = error instanceof Error && error.message === 'DESTINATION_SPACE_LOW' ? error.message : 'DESTINATION_UNAVAILABLE'
        this.setState({ ...this.state, items: [...this.state.items.filter(item => item.id !== offer.file_id),
          { ...transferItem(offer.file_id, name, offer.size, 'receiving'), status: 'failed', error: code }] })
        channel.send(encodeControl({ type: 'file_reject', file_id: offer.file_id, code }))
      }
    } finally {
      if (this.preparing === channel) {
        this.preparing = undefined
        this.startNext()
      }
    }
  }

  private watchIncoming(incoming: ReceiveRecord) {
    const check = () => {
      if (this.incoming !== incoming) return
      const remaining = 60_000 - (this.dependencies.now() - incoming.lastActivity)
      if (remaining <= 0) void this.cancelIncoming('LAN_TRANSFER_TIMEOUT', true)
      else incoming.idleTimer = this.dependencies.setTimeout(check, remaining)
    }
    incoming.idleTimer = this.dependencies.setTimeout(check, 60_000)
  }

  private async flushBatch(incoming: ReceiveRecord) {
    if (!incoming.batch || !incoming.offset) return
    // At most one write can own a buffer while the next one is being filled.
    // This also serializes native file offsets and the final partial write.
    if (incoming.pendingWrite) await incoming.pendingWrite
    if (!incoming.active || this.incoming !== incoming) return
    const pending = incoming.batch.subarray(0, incoming.offset)
    incoming.batch = undefined
    incoming.offset = 0
    incoming.pendingWrite = incoming.writable.write(pending).catch(async () => {
      if (incoming.active && this.incoming === incoming) await this.cancelIncoming('DESTINATION_WRITE_FAILED', true)
    })
  }

  private async receiveChunk(chunk: Uint8Array) {
    const incoming = this.incoming
    if (!incoming || incoming.receivedBytes + chunk.byteLength > incoming.offer.size) throw new Error('LAN_PROTOCOL_ERROR')
    try {
      if (incoming.offer.size <= LAN_CHUNK_BYTES) {
        await incoming.writable.write(chunk)
      } else {
        let index = 0
        while (index < chunk.length) {
          const batch = incoming.batch ??= new Uint8Array(IO_BATCH_BYTES)
          const count = Math.min(batch.length - incoming.offset, chunk.length - index)
          batch.set(chunk.subarray(index, index + count), incoming.offset)
          incoming.offset += count
          index += count
          if (incoming.offset === batch.length) await this.flushBatch(incoming)
          if (!incoming.active) return
        }
      }
    } catch {
      if (incoming.active) await this.cancelIncoming('DESTINATION_WRITE_FAILED', true)
      return
    }
    if (!incoming.active || this.incoming !== incoming) return
    incoming.hash.update(chunk)
    incoming.receivedBytes += chunk.byteLength
    incoming.lastActivity = this.dependencies.now()
    this.updateIncoming(incoming)
  }

  private async completeIncoming(fileId: string, expectedHash: string) {
    const incoming = this.incoming
    if (!incoming || incoming.offer.file_id !== fileId) throw new Error('LAN_PROTOCOL_ERROR')
    const actualHash = bytesToHex(incoming.hash.digest())
    if (incoming.receivedBytes !== incoming.offer.size || actualHash !== expectedHash) {
      await this.cancelIncoming(actualHash !== expectedHash ? 'HASH_MISMATCH' : 'SIZE_MISMATCH', true)
      return
    }
    try {
      await this.flushBatch(incoming)
      if (incoming.pendingWrite) await incoming.pendingWrite
      if (!incoming.active) return
      await incoming.writable.close()
    } catch {
      if (incoming.active) await this.cancelIncoming('DESTINATION_WRITE_FAILED', true)
      return
    }
    if (!incoming.active || this.incoming !== incoming) return
    this.dependencies.clearTimeout(incoming.idleTimer)
    this.patchItem(fileId, { status: 'completed', progress: 1, name: incoming.writable.name || incoming.name, transferredBytes: incoming.offer.size,
      speedBytesPerSecond: transferSpeed(incoming.offer.size, incoming.startedAt, this.dependencies.now()),
      downloadUrl: incoming.writable.downloadUrl })
    this.incoming = undefined
    this.sendControl({ type: 'file_verified', file_id: fileId })
    this.setState({ ...this.state, status: 'connected', currentFileId: undefined })
    this.startNext()
  }

  private async cancelIncomingByUser() {
    const incoming = this.incoming
    if (!incoming) return
    this.sendControl({ type: 'transfer_cancel', file_id: incoming.offer.file_id })
    await this.cancelIncoming('TRANSFER_CANCELLED', false)
  }

  private async cancelIncoming(code: string, notifyFailure: boolean) {
    const incoming = this.incoming
    if (!incoming) return
    this.incoming = undefined
    this.discardIncoming = true
    this.patchItem(incoming.offer.file_id, { status: code === 'TRANSFER_CANCELLED' ? 'cancelled' : 'failed', error: code })
    if (notifyFailure) {
      try { this.sendControl({ type: 'file_failed', file_id: incoming.offer.file_id, code }) }
      catch { /* The channel can close while the filesystem operation is pending. */ }
    }
    this.setState({ ...this.state, status: 'connected', currentFileId: undefined })
    await this.cleanupIncomingRecord(incoming)
    this.startNext()
  }

  private updateIncoming(incoming: ReceiveRecord) {
    if (!this.progressDue()) return
    const progress = incoming.offer.size === 0 ? 1 : incoming.receivedBytes / incoming.offer.size
    this.patchItem(incoming.offer.file_id, {
      transferredBytes: incoming.receivedBytes,
      progress,
      speedBytesPerSecond: transferSpeed(incoming.receivedBytes, incoming.startedAt, this.dependencies.now()),
    })
  }

  private failCurrent(code: string) {
    if (!this.current) return
    this.stopSend()
    this.current.status = code === 'TRANSFER_CANCELLED' ? 'cancelled' : 'failed'
    this.current.error = code
    this.current = undefined
    this.publishItems()
    this.startNext()
  }

  private sendControl(frame: LanControlFrame) {
    if (!this.channel || this.channel.readyState !== 'open') return false
    this.channel.send(encodeControl(frame))
    return true
  }

  private progressDue() {
    const timestamp = this.dependencies.now()
    if (timestamp - this.lastProgressAt < 200) return false
    this.lastProgressAt = timestamp
    return true
  }

  private publishItems() {
    const transferring = Boolean(this.current || this.incoming)
    this.setState({
      ...this.state,
      status: transferring ? 'transferring' : this.state.status,
      currentFileId: this.current?.id ?? this.incoming?.offer.file_id,
      items: this.queue.map(({ file: _file, startedAt: _startedAt, ...item }) => ({ ...item }))
        .concat(this.state.items.filter((item) => item.direction === 'receiving')),
    })
  }

  private patchItem(fileId: string, update: Partial<LanTransferItem>) {
    this.setState({
      ...this.state,
      items: this.state.items.map((item) => item.id === fileId ? { ...item, ...update } : item),
    })
  }

  private async fail(error: string) {
    if (this.state.status === 'failed' || this.state.status === 'closed') return
    await this.terminateActiveTransfers(error, 'failed')
  }

  private async terminateActiveTransfers(error: string, status: 'waiting' | 'failed') {
    this.stopSend()
    if (this.current) {
      this.current.status = 'failed'
      this.current.error = error
      this.current = undefined
    }
    const incoming = this.incoming
    this.incoming = undefined
    const receivingItems = this.state.items
      .filter((item) => item.direction === 'receiving')
      .map((item) => incoming && item.id === incoming.offer.file_id ? { ...item, status: 'failed' as const, error } : item)
    this.clearConnection()
    this.setState({
      status,
      items: this.queue.map(({ file: _file, startedAt: _startedAt, ...item }) => ({ ...item })).concat(receivingItems),
      currentFileId: undefined,
      ...(status === 'failed' ? { error } : {}),
    })
    if (incoming) await this.cleanupIncomingRecord(incoming)
  }

  private cleanupIncomingRecord(incoming: ReceiveRecord) {
    this.dependencies.clearTimeout(incoming.idleTimer)
    incoming.active = false
    if (!incoming.cleanup) {
      incoming.cleanup = (async () => {
        try { await incoming.writable.abort?.() } catch { /* Best-effort partial cleanup. */ }
        try { await incoming.directory?.removeEntry?.(incoming.name) } catch { /* Best-effort partial cleanup. */ }
      })()
    }
    return incoming.cleanup
  }

  private clearConnectTimeout() {
    if (this.timeout !== undefined) this.dependencies.clearTimeout(this.timeout)
    this.timeout = undefined
  }

  private clearConnection() {
    this.clearConnectTimeout()
    this.receiveChain = Promise.resolve()
    const channel = this.channel
    const connection = this.connection
    this.channel = undefined
    this.preparing = undefined
    this.connection = undefined
    this.remoteDescriptionSet = false
    this.pendingRemoteIce = []
    if (connection) {
      connection.onicecandidate = null
      connection.onconnectionstatechange = null
    }
    if (channel) {
      channel.onopen = null
      channel.onclose = null
      channel.onerror = null
      channel.onmessage = null
      channel.onbufferedamountlow = null
      channel.close()
    }
    connection?.close()
  }

  private setState(state: LanPeerState) {
    this.state = state
    for (const listener of this.listeners) listener(state)
  }
}

function dataString(data: unknown, key: string) {
  if (!data || typeof data !== 'object') return ''
  const value = (data as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : ''
}

function signalIceCandidate(data: unknown): LanIceCandidate | undefined {
  if (!data || typeof data !== 'object') return undefined
  const value = data as Partial<LanIceCandidate>
  if (typeof value.candidate !== 'string') return undefined
  if (value.sdpMid !== null && typeof value.sdpMid !== 'string') return undefined
  if (!Number.isInteger(value.sdpMLineIndex) || value.sdpMLineIndex! < 0) return undefined
  return { candidate: value.candidate, sdpMid: value.sdpMid!, sdpMLineIndex: value.sdpMLineIndex! }
}

function transferSpeed(bytes: number, startedAt: number, now: number) {
  const elapsedMs = Math.max(1, now - startedAt)
  return Math.round(bytes * 1_000 / elapsedMs)
}

function transferItem(id: string, name: string, size: number, direction: LanTransferItem['direction']): LanTransferItem {
  return { id, name, size, direction, status: 'transferring', transferredBytes: 0, progress: 0, speedBytesPerSecond: 0 }
}

async function availableName(directory: DirectoryHandle, requested: string, reserved: ReadonlySet<string>) {
  const existing = new Set(reserved)
  if (directory.getFileHandle) {
    let candidate = uniqueFilename(requested, existing)
    for (;;) {
      try {
        await directory.getFileHandle(candidate)
        existing.add(candidate)
        candidate = uniqueFilename(requested, existing)
      } catch (error) {
        if (error instanceof DOMException && error.name === 'NotFoundError') return candidate
        if (error instanceof DOMException && error.name === 'TypeMismatchError') {
          existing.add(candidate)
          candidate = uniqueFilename(requested, existing)
        } else throw error
      }
    }
  }
  return uniqueFilename(requested, existing)
}
