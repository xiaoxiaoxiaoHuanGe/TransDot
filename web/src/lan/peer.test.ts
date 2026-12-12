import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LAN_CHUNK_BYTES } from './protocol'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import {
  BUFFERED_AMOUNT_HIGH,
  BUFFERED_AMOUNT_LOW,
  LanPeer,
  type DataChannelLike,
  type PeerConnectionLike,
  type SignalTransport,
} from './peer'
import type { LanIceCandidate, LanSignalEvent } from './signaling'
import type { DirectoryHandle } from './types'

class FakeSignals implements SignalTransport {
  listener?: (event: LanSignalEvent) => void
  offers: string[] = []
  candidates: LanIceCandidate[] = []
  connected = 0
  subscribe(listener: (event: LanSignalEvent) => void) { this.listener = listener; return () => { this.listener = undefined } }
  sendOffer(sdp: string) { this.offers.push(sdp); return true }
  sendICE(candidate: LanIceCandidate) { this.candidates.push(candidate); return true }
  markConnected() { this.connected++; return true }
  cancel() { return true }
}

class FakeChannel implements DataChannelLike {
  readyState = 'connecting'
  bufferedAmount = 0
  bufferedAmountLowThreshold = 0
  binaryType = 'blob'
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  onmessage: ((event: { data: string | ArrayBuffer }) => void) | null = null
  onbufferedamountlow: (() => void) | null = null
  sent: (string | ArrayBuffer)[] = []
  onSend?: (data: string | ArrayBuffer) => void
  send(data: string | ArrayBuffer | Uint8Array) {
    const frame = data instanceof Uint8Array ? data.slice().buffer : data
    this.sent.push(frame)
    this.onSend?.(frame)
  }
  close() { this.readyState = 'closed'; this.onclose?.() }
  open() { this.readyState = 'open'; this.onopen?.() }
  receive(data: string | ArrayBuffer) { this.onmessage?.({ data }) }
}

class FakeConnection implements PeerConnectionLike {
  onicecandidate: ((event: { candidate: LanIceCandidate | null }) => void) | null = null
  onconnectionstatechange: (() => void) | null = null
  connectionState = 'new'
  channel = new FakeChannel()
  remote: unknown
  channelOptions?: RTCDataChannelInit
  offerGate?: Promise<void>
  createDataChannel(_label: string, options: RTCDataChannelInit) { this.channelOptions = options; return this.channel }
  async createOffer() { await this.offerGate; return { type: 'offer' as RTCSdpType, sdp: 'web-offer' } }
  async setLocalDescription() {}
  addedCandidates: RTCIceCandidateInit[] = []
  prematureCandidates: RTCIceCandidateInit[] = []
  remoteDescriptionReady = false
  async setRemoteDescription(description: RTCSessionDescriptionInit) {
    this.remote = description
    this.remoteDescriptionReady = true
  }
  async addIceCandidate(candidate: RTCIceCandidateInit) {
    if (this.remoteDescriptionReady) this.addedCandidates.push(candidate)
    else this.prematureCandidates.push(candidate)
  }
  close() { this.connectionState = 'closed' }
}

class FakeWritable {
  write = vi.fn(async (_data: Uint8Array) => {})
  close = vi.fn(async () => {})
  abort = vi.fn(async () => {})
}

class FakeDirectory implements DirectoryHandle {
  kind = 'directory' as const
  name = 'Downloads'
  writable = new FakeWritable()
  removeEntry = vi.fn(async (_name: string) => {})
  queryPermission = vi.fn(async () => 'granted' as const)
  requestPermission = vi.fn(async () => 'granted' as const)
  getFileHandle = vi.fn(async (_name: string, options?: { create?: boolean }) => {
    if (!options?.create) throw new DOMException('Not found', 'NotFoundError')
    return { createWritable: async () => this.writable }
  })
}

describe('LanPeer', () => {
  let originalFetch: typeof globalThis.fetch
  let cloudFetch: ReturnType<typeof vi.fn>

  beforeEach(() => {
    originalFetch = globalThis.fetch
    cloudFetch = vi.fn()
    globalThis.fetch = cloudFetch as unknown as typeof globalThis.fetch
  })

  afterEach(() => {
    expect(cloudFetch).not.toHaveBeenCalled()
    globalThis.fetch = originalFetch
    vi.useRealTimers()
  })

  it('prefetches just the next block while sending and consumes a cancelled read failure', async () => {
    const signals = new FakeSignals()
    const connection = new FakeConnection()
    const peer = new LanPeer(signals, () => connection, { id: () => 'out' })
    signals.listener?.({ type: 'lan.peer_online', sessionId: 's1' })
    await vi.waitFor(() => expect(signals.offers).toHaveLength(1))
    connection.channel.open()
    const file = new File([new Uint8Array(4 * 1024 * 1024)], 'large.bin')
    let rejectRead!: (error: Error) => void
    const next = new Promise<ArrayBuffer>((_, reject) => { rejectRead = reject })
    const original = file.slice.bind(file)
    const slice = vi.spyOn(file, 'slice').mockImplementation((start, end) =>
      start === 1024 * 1024 ? Object.assign(new Blob(), { arrayBuffer: () => next }) : original(start, end))
    peer.sendFiles([file])
    connection.channel.bufferedAmount = BUFFERED_AMOUNT_HIGH
    connection.channel.receive('{"type":"file_accept","file_id":"out"}')
    await vi.waitFor(() => expect(connection.channel.onbufferedamountlow).toBeTypeOf('function'))
    expect(slice).toHaveBeenCalledTimes(2)
    peer.cancelTransfer()
    rejectRead(new Error('file removed'))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(peer.state.items[0].status).toBe('cancelled')
    expect(controlFrames(connection.channel).some(f => f.type === 'file_complete')).toBe(false)
    peer.close()
  })

  it.each(['finish', 'failed', 'cancelled'])('overlaps only one ordered write and one accumulating batch: %s', async outcome => {
    const signals = new FakeSignals()
    const connection = new FakeConnection()
    let now = 0
    const peer = new LanPeer(signals, () => connection, { now: () => now += 250 })
    const writer = new FakeWritable()
    let finish!: () => void
    let fail!: () => void
    writer.write.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
      finish = resolve
      fail = () => reject(new Error('disk full'))
    }))
    peer.setReceiveSink({ open: async () => writer })
    signals.listener?.({ type: 'lan.peer_online', sessionId: 's1' })
    await vi.waitFor(() => expect(signals.offers).toHaveLength(1))
    connection.channel.open()
    const batch = 1024 * 1024
    const bytes = new Uint8Array(2 * batch)
    bytes.fill(1, batch)
    connection.channel.receive(JSON.stringify({ type: 'file_offer', file_id: 'x', name: 'x', mime: '', size: bytes.length }))
    for (let n = 0; n < bytes.length; n += LAN_CHUNK_BYTES) connection.channel.receive(bytes.slice(n, n + LAN_CHUNK_BYTES).buffer)
    connection.channel.receive(JSON.stringify({ type: 'file_complete', file_id: 'x', sha256: bytesToHex(sha256(bytes)) }))
    await vi.waitFor(() => expect(peer.state.items[0]?.transferredBytes).toBeGreaterThan(batch))
    expect(writer.write).toHaveBeenCalledOnce()
    expect(writer.close).not.toHaveBeenCalled()
    if (outcome === 'finish') {
      finish()
      await vi.waitFor(() => expect(writer.close).toHaveBeenCalledOnce())
      expect(writer.write.mock.calls.map(([chunk]) => chunk[0])).toEqual([0, 1])
      expect(peer.state.items[0].status).toBe('completed')
    } else {
      if (outcome === 'cancelled') peer.cancelTransfer()
      fail()
      await vi.waitFor(() => expect(writer.abort).toHaveBeenCalledOnce())
      expect(writer.write).toHaveBeenCalledOnce()
      expect(writer.close).not.toHaveBeenCalled()
      expect(peer.state.items[0].status).toBe(outcome)
      expect(controlFrames(connection.channel).some(f => f.type === 'file_verified')).toBe(false)
    }
    peer.close()
  })

  it('batches reads and handles remote cancel during backpressure', async () => {
    const signals = new FakeSignals()
    const connection = new FakeConnection()
    const peer = new LanPeer(signals, () => connection, { id: () => 'out' })
    signals.listener?.({ type: 'lan.peer_online', sessionId: 's1', data: { id: 'phone', name: 'Pixel', kind: 'android', temporary: false } })
    await vi.waitFor(() => expect(signals.offers).toHaveLength(1))
    connection.channel.open()
    const file = new File([new Uint8Array(3 * 1024 * 1024)], 'file.bin')
    const slice = vi.spyOn(file, 'slice')
    peer.sendFiles([file])
    connection.channel.onSend = () => {
      if (connection.channel.sent.length === 19) connection.channel.bufferedAmount = BUFFERED_AMOUNT_HIGH
    }
    connection.channel.receive('{"type":"file_accept","file_id":"out"}')
    await vi.waitFor(() => expect(connection.channel.onbufferedamountlow).toBeTypeOf('function'))
    expect(slice.mock.calls.length).toBeLessThanOrEqual(3)
    expect(connection.channel.sent.slice(1).every(d => typeof d !== 'string' && d.byteLength === LAN_CHUNK_BYTES)).toBe(true)
    connection.channel.receive('{"type":"transfer_cancel","file_id":"out"}')
    await vi.waitFor(() => expect(peer.state.items[0].status).toBe('cancelled'))
    expect(peer.state.peer?.name).toBe('Pixel')
    expect(connection.channel.onbufferedamountlow).toBeNull()
    peer.close()
  })

  it('coalesces frames for the sink and commits only after verification', async () => {
    const signals = new FakeSignals()
    const connection = new FakeConnection()
    const peer = new LanPeer(signals, () => connection)
    const writer = Object.assign(new FakeWritable(), { name: 'x' })
    writer.close.mockImplementation(async () => { writer.name = 'x (1)' })
    peer.setReceiveSink({ open: async () => writer })
    signals.listener?.({ type: 'lan.peer_online', sessionId: 's1' })
    await vi.waitFor(() => expect(signals.offers).toHaveLength(1))
    connection.channel.open()
    const bytes = new Uint8Array(1024 * 1024 + 3).fill(42)
    connection.channel.receive(JSON.stringify({ type: 'file_offer', file_id: 'x', name: 'x', mime: '', size: bytes.length }))
    for (let n = 0; n < bytes.length; n += LAN_CHUNK_BYTES) connection.channel.receive(bytes.slice(n, n + LAN_CHUNK_BYTES).buffer)
    await vi.waitFor(() => expect(writer.write).toHaveBeenCalledOnce())
    expect(writer.close).not.toHaveBeenCalled()
    connection.channel.receive(JSON.stringify({ type: 'file_complete', file_id: 'x', sha256: bytesToHex(sha256(bytes)) }))
    await vi.waitFor(() => expect(writer.close).toHaveBeenCalledOnce())
    expect(writer.write.mock.calls.map(([chunk]) => chunk.length)).toEqual([1024 * 1024, 3])
    expect(peer.state.items[0].status).toBe('completed')
    expect(peer.state.items[0].name).toBe('x (1)')
    peer.close()
  })

  it('aborts a corrupt transfer without finalizing or downloading it', async () => {
    const signals = new FakeSignals()
    const connection = new FakeConnection()
    const peer = new LanPeer(signals, () => connection)
    const writer = new FakeWritable()
    peer.setReceiveSink({ open: async () => writer })
    signals.listener?.({ type: 'lan.peer_online', sessionId: 's1' })
    await vi.waitFor(() => expect(signals.offers).toHaveLength(1))
    connection.channel.open()
    connection.channel.receive('{"type":"file_offer","file_id":"x","name":"x","mime":"","size":1}')
    connection.channel.receive(new Uint8Array([1]).buffer)
    connection.channel.receive(JSON.stringify({ type: 'file_complete', file_id: 'x', sha256: '0'.repeat(64) }))
    await vi.waitFor(() => expect(writer.abort).toHaveBeenCalledOnce())
    expect(writer.close).not.toHaveBeenCalled()
    expect(peer.state.items[0]).toMatchObject({ status: 'failed', error: 'HASH_MISMATCH' })
    expect(controlFrames(connection.channel).at(-1)).toMatchObject({ type: 'file_failed' })
    peer.close()
  })

  it('does not overwrite a same-named file or truncate after a permission error', async () => {
    const signals = new FakeSignals()
    const connection = new FakeConnection()
    const peer = new LanPeer(signals, () => connection)
    const directory = new FakeDirectory()
    directory.getFileHandle.mockImplementation(async (name, options) => {
      if (name === 'x.txt') return { createWritable: async () => directory.writable }
      if (name === 'y.txt') throw new DOMException('permission', 'NotAllowedError')
      if (!options?.create) throw new DOMException('absent', 'NotFoundError')
      return { createWritable: async () => directory.writable }
    })
    peer.setReceiveDirectory(directory)
    signals.listener?.({ type: 'lan.peer_online', sessionId: 's1' })
    await vi.waitFor(() => expect(signals.offers).toHaveLength(1))
    connection.channel.open()
    connection.channel.receive('{"type":"file_offer","file_id":"x","name":"x.txt","mime":"","size":1}')
    await vi.waitFor(() => expect(directory.getFileHandle).toHaveBeenCalledWith('x (1).txt', { create: true }))
    expect(directory.getFileHandle).not.toHaveBeenCalledWith('x.txt', { create: true })
    peer.cancelTransfer()
    connection.channel.receive('{"type":"file_offer","file_id":"y","name":"y.txt","mime":"","size":1}')
    await vi.waitFor(() => expect(controlFrames(connection.channel).at(-1)).toMatchObject({ type: 'file_reject', file_id: 'y' }))
    expect(directory.getFileHandle).not.toHaveBeenCalledWith('y.txt', { create: true })
    peer.close()
  })

  it('clears an abandoned incoming file after a minute without data', async () => {
    vi.useFakeTimers()
    const signals = new FakeSignals()
    const connection = new FakeConnection()
    const peer = new LanPeer(signals, () => connection)
    const writer = new FakeWritable()
    peer.setReceiveSink({ open: async () => writer })
    signals.listener?.({ type: 'lan.peer_online', sessionId: 's1' })
    connection.channel.open()
    connection.channel.receive('{"type":"file_offer","file_id":"x","name":"x","mime":"","size":1}')
    await vi.advanceTimersByTimeAsync(60_001)
    expect(writer.abort).toHaveBeenCalledOnce()
    expect(peer.state.items[0]).toMatchObject({ status: 'failed', error: 'LAN_TRANSFER_TIMEOUT' })
    peer.close()
  })

  it('creates an empty-ICE ordered DataChannel and becomes connected', async () => {
    const signals = new FakeSignals()
    const connection = new FakeConnection()
    const factory = vi.fn((configuration: RTCConfiguration) => {
      expect(configuration.iceServers).toEqual([])
      return connection
    })
    const peer = new LanPeer(signals, factory)
    signals.listener?.({ type: 'lan.peer_online', sessionId: 's1' })
    await vi.waitFor(() => expect(signals.offers).toEqual(['web-offer']))
    expect(connection.channelOptions).toEqual({ ordered: true })
    connection.channel.open()
    expect(peer.state.status).toBe('connected')
    expect(signals.connected).toBe(1)
  })

  it('sends only Host candidates and applies the Android answer', async () => {
    const signals = new FakeSignals()
    const connection = new FakeConnection()
    new LanPeer(signals, () => connection)
    signals.listener?.({ type: 'lan.peer_online', sessionId: 's1' })
    await vi.waitFor(() => expect(signals.offers).toHaveLength(1))
    connection.onicecandidate?.({ candidate: {
      candidate: 'candidate:1 1 UDP 1 host.local 5 typ host', sdpMid: '0', sdpMLineIndex: 0,
    } })
    connection.onicecandidate?.({ candidate: {
      candidate: 'candidate:2 1 UDP 1 203.0.113.2 6 typ srflx', sdpMid: '0', sdpMLineIndex: 0,
    } })
    expect(signals.candidates).toHaveLength(1)
    expect(signals.candidates[0]).toEqual({
      candidate: 'candidate:1 1 UDP 1 host.local 5 typ host', sdpMid: '0', sdpMLineIndex: 0,
    })
    signals.listener?.({ type: 'lan.answer', sessionId: 's1', data: { sdp: 'android-answer' } })
    await vi.waitFor(() => expect(connection.remote).toEqual({ type: 'answer', sdp: 'android-answer' }))
  })

  it('queues remote ICE until the Android answer is set', async () => {
    const signals = new FakeSignals()
    const connection = new FakeConnection()
    new LanPeer(signals, () => connection)
    signals.listener?.({ type: 'lan.peer_online', sessionId: 's1' })
    await vi.waitFor(() => expect(signals.offers).toHaveLength(1))
    const candidate = {
      candidate: 'candidate:1 1 UDP 1 192.168.1.20 5000 typ host', sdpMid: '0', sdpMLineIndex: 0,
    }

    signals.listener?.({ type: 'lan.ice', sessionId: 's1', data: candidate })
    await Promise.resolve()
    expect(connection.prematureCandidates).toEqual([])

    signals.listener?.({ type: 'lan.answer', sessionId: 's1', data: { sdp: 'android-answer' } })
    await vi.waitFor(() => expect(connection.addedCandidates).toEqual([candidate]))
  })

  it('ignores ICE from an old signaling session', async () => {
    const signals = new FakeSignals()
    const connection = new FakeConnection()
    new LanPeer(signals, () => connection)
    signals.listener?.({ type: 'lan.peer_online', sessionId: 'current' })
    await vi.waitFor(() => expect(signals.offers).toHaveLength(1))

    signals.listener?.({ type: 'lan.ice', sessionId: 'old', data: {
      candidate: 'candidate:1 1 UDP 1 192.168.1.20 5000 typ host', sdpMid: '0', sdpMLineIndex: 0,
    } })

    expect(connection.prematureCandidates).toEqual([])
  })

  it('does not publish an old offer after a replacement session starts', async () => {
    const signals = new FakeSignals()
    const connections = [new FakeConnection(), new FakeConnection()]
    let releaseOldOffer: (() => void) | undefined
    connections[0].offerGate = new Promise<void>((resolve) => { releaseOldOffer = resolve })
    let index = 0
    new LanPeer(signals, () => connections[index++])
    signals.listener?.({ type: 'lan.peer_online', sessionId: 'old' })
    await vi.waitFor(() => expect(index).toBe(1))
    signals.listener?.({ type: 'lan.peer_online', sessionId: 'new' })
    await vi.waitFor(() => expect(signals.offers).toHaveLength(1))

    releaseOldOffer?.()
    await new Promise((resolve) => setTimeout(resolve, 10))
    connections[0].onicecandidate?.({ candidate: {
      candidate: 'candidate:1 1 UDP 1 192.168.1.20 5000 typ host', sdpMid: '0', sdpMLineIndex: 0,
    } })

    expect(signals.offers).toEqual(['web-offer'])
    expect(signals.candidates).toEqual([])
  })

  it('fails after eight seconds without silently falling back', async () => {
    const signals = new FakeSignals()
    let timeout: (() => void) | undefined
    const clearTimeout = vi.fn()
    const peer = new LanPeer(signals, () => new FakeConnection(), {
      setTimeout: (callback, delay) => {
        expect(delay).toBe(8_000)
        timeout = callback
        return 1
      },
      clearTimeout,
      now: () => 0,
      id: () => 'file-id',
    })
    signals.listener?.({ type: 'lan.peer_online', sessionId: 's1' })
    await vi.waitFor(() => expect(timeout).toBeTypeOf('function'))
    timeout?.()
    expect(peer.state).toMatchObject({ status: 'failed', error: 'LAN_CONNECT_TIMEOUT' })
    expect(clearTimeout).toHaveBeenCalled()
  })

  it('throttles sending progress while still publishing completion immediately', async () => {
    const signals = new FakeSignals()
    const connection = new FakeConnection()
    const peer = new LanPeer(signals, () => connection, {
      setTimeout, clearTimeout, now: () => 1000, id: () => 'file-1',
    })
    signals.listener?.({ type: 'lan.peer_online', sessionId: 's1' })
    await vi.waitFor(() => expect(signals.offers).toHaveLength(1))
    connection.channel.open()
    peer.sendFiles([new File([new Uint8Array(LAN_CHUNK_BYTES * 10)], 'large.bin')])
    const updates = vi.fn()
    peer.subscribe(updates)
    updates.mockClear()
    connection.channel.receive(JSON.stringify({ type: 'file_accept', file_id: 'file-1' }))
    await vi.waitFor(() => expect(controlFrames(connection.channel).some(frame => frame.type === 'file_complete')).toBe(true))
    expect(updates.mock.calls.length).toBeLessThanOrEqual(2)
    connection.channel.receive(JSON.stringify({ type: 'file_verified', file_id: 'file-1' }))
    await vi.waitFor(() => expect(peer.state.items[0].status).toBe('completed'))
    expect(peer.state.items[0].transferredBytes).toBe(LAN_CHUNK_BYTES * 10)
  })

  it('pauses at 4 MiB and resumes at the 1 MiB low-water mark', async () => {
    const signals = new FakeSignals()
    const connection = new FakeConnection()
    const peer = new LanPeer(signals, () => connection, {
      setTimeout, clearTimeout, now: () => 1_000, id: () => 'file-1',
    })
    signals.listener?.({ type: 'lan.peer_online', sessionId: 's1' })
    await vi.waitFor(() => expect(signals.offers).toHaveLength(1))
    connection.channel.open()
    let binaryCount = 0
    connection.channel.onSend = (data) => {
      if (data instanceof ArrayBuffer && ++binaryCount === 1) connection.channel.bufferedAmount = BUFFERED_AMOUNT_HIGH
    }
    peer.sendFiles([new File([new Uint8Array(LAN_CHUNK_BYTES + 1)], 'large.bin')])
    connection.channel.receive(JSON.stringify({ type: 'file_accept', file_id: 'file-1' }))
    await vi.waitFor(() => expect(binaryCount).toBe(1))
    expect(connection.channel.bufferedAmountLowThreshold).toBe(BUFFERED_AMOUNT_LOW)
    await Promise.resolve()
    expect(binaryCount).toBe(1)
    connection.channel.bufferedAmount = BUFFERED_AMOUNT_LOW
    connection.channel.onbufferedamountlow?.()
    await vi.waitFor(() => expect(binaryCount).toBe(2))
  })

  it('does not send a cancelled chunk after the next file offer', async () => {
    const signals = new FakeSignals()
    const connection = new FakeConnection()
    const ids = ['file-1', 'file-2']
    const peer = new LanPeer(signals, () => connection, {
      setTimeout, clearTimeout, now: () => 1_000, id: () => ids.shift()!,
    })
    signals.listener?.({ type: 'lan.peer_online', sessionId: 's1' })
    await vi.waitFor(() => expect(signals.offers).toHaveLength(1))
    connection.channel.open()
    connection.channel.bufferedAmount = BUFFERED_AMOUNT_HIGH
    peer.sendFiles([new File(['first'], 'one.txt'), new File(['second'], 'two.txt')])
    connection.channel.receive(JSON.stringify({ type: 'file_accept', file_id: 'file-1' }))
    await vi.waitFor(() => expect(connection.channel.onbufferedamountlow).toBeTypeOf('function'))

    expect(peer.cancelTransfer()).toBe(true)
    expect(controlFrames(connection.channel).filter((frame) => frame.type === 'file_offer')).toHaveLength(2)
    connection.channel.bufferedAmount = BUFFERED_AMOUNT_LOW
    connection.channel.onbufferedamountlow?.()
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(connection.channel.sent.filter((frame) => frame instanceof ArrayBuffer)).toHaveLength(0)
    expect(peer.state).toMatchObject({ status: 'transferring', currentFileId: 'file-2' })
  })

  it('waits for hash verification before advancing a one-file-at-a-time queue', async () => {
    const signals = new FakeSignals()
    const connection = new FakeConnection()
    const ids = ['file-1', 'file-2']
    let now = 1_000
    const peer = new LanPeer(signals, () => connection, {
      setTimeout, clearTimeout, now: () => now, id: () => ids.shift()!,
    })
    signals.listener?.({ type: 'lan.peer_online', sessionId: 's1' })
    await vi.waitFor(() => expect(signals.offers).toHaveLength(1))
    connection.channel.open()
    peer.sendFiles([new File(['abc'], 'one.txt'), new File(['def'], 'two.txt')])
    expect(controlFrames(connection.channel)).toEqual([
      expect.objectContaining({ type: 'file_offer', file_id: 'file-1', name: 'one.txt' }),
    ])
    now = 2_000
    connection.channel.receive(JSON.stringify({ type: 'file_accept', file_id: 'file-1' }))
    await vi.waitFor(() => expect(controlFrames(connection.channel).some((frame) => frame.type === 'file_complete')).toBe(true))
    expect(controlFrames(connection.channel)).toContainEqual({
      type: 'file_complete', file_id: 'file-1',
      sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    })
    expect(controlFrames(connection.channel).filter((frame) => frame.type === 'file_offer')).toHaveLength(1)
    connection.channel.receive(JSON.stringify({ type: 'file_verified', file_id: 'file-1' }))
    await vi.waitFor(() => expect(controlFrames(connection.channel).filter((frame) => frame.type === 'file_offer')).toHaveLength(2))
    expect(peer.state.items[0]).toMatchObject({ status: 'completed', progress: 1 })
    expect(peer.state).toMatchObject({ status: 'transferring', currentFileId: 'file-2' })
  })

  it('keeps failures local, supports retry and cancel, and never calls a cloud API', async () => {
    const originalFetch = globalThis.fetch
    const fetchSpy = vi.fn()
    globalThis.fetch = fetchSpy
    try {
      const signals = new FakeSignals()
      const connection = new FakeConnection()
      const peer = new LanPeer(signals, () => connection, {
        setTimeout, clearTimeout, now: () => 1_000, id: () => 'file-1',
      })
      signals.listener?.({ type: 'lan.peer_online', sessionId: 's1' })
      await vi.waitFor(() => expect(signals.offers).toHaveLength(1))
      connection.channel.open()
      peer.sendFiles([new File(['abc'], 'one.txt')])
      connection.channel.receive(JSON.stringify({ type: 'file_reject', file_id: 'file-1', code: 'DESTINATION_UNAVAILABLE' }))
      await vi.waitFor(() => expect(peer.state.items[0]).toMatchObject({ status: 'failed', error: 'DESTINATION_UNAVAILABLE' }))
      peer.retry('file-1')
      expect(peer.state.items[0].status).toBe('transferring')
      peer.cancelTransfer()
      expect(peer.state.items[0].status).toBe('cancelled')
      expect(controlFrames(connection.channel)).toContainEqual({ type: 'transfer_cancel', file_id: 'file-1' })
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('caps the accumulated queue at twenty files', () => {
    const signals = new FakeSignals()
    let index = 0
    const peer = new LanPeer(signals, () => new FakeConnection(), {
      setTimeout, clearTimeout, now: () => 0, id: () => `file-${++index}`,
    })
    peer.sendFiles(Array.from({ length: 20 }, (_, fileIndex) => new File(['x'], `${fileIndex}.txt`)))
    expect(() => peer.sendFiles([new File(['x'], 'overflow.txt')])).toThrowError('TOO_MANY_FILES')
  })

  it('makes an outgoing transfer retryable after peer-offline and reconnect', async () => {
    const signals = new FakeSignals()
    const connections = [new FakeConnection(), new FakeConnection()]
    let connectionIndex = 0
    const peer = new LanPeer(signals, () => connections[connectionIndex++], {
      setTimeout, clearTimeout, now: () => 0, id: () => 'file-1',
    })
    signals.listener?.({ type: 'lan.peer_online', sessionId: 's1' })
    await vi.waitFor(() => expect(signals.offers).toHaveLength(1))
    connections[0].channel.open()
    peer.sendFiles([new File(['abc'], 'one.txt')])

    signals.listener?.({ type: 'lan.peer_offline', sessionId: 's1' })
    expect(peer.state.items[0]).toMatchObject({ status: 'failed', error: 'LAN_PEER_OFFLINE' })
    expect(peer.retry('file-1')).toBe(true)
    expect(peer.state.items[0].status).toBe('queued')

    signals.listener?.({ type: 'lan.peer_online', sessionId: 's2' })
    await vi.waitFor(() => expect(signals.offers).toHaveLength(2))
    connections[1].channel.open()
    expect(controlFrames(connections[1].channel)).toContainEqual(expect.objectContaining({ type: 'file_offer', file_id: 'file-1' }))
  })

  it.each([
    ['peer-offline', 'waiting', 'LAN_PEER_OFFLINE'],
    ['channel failure', 'failed', 'LAN_DATA_CHANNEL_ERROR'],
  ] as const)('cleans an incoming partial on %s', async (scenario, expectedStatus, expectedError) => {
    const signals = new FakeSignals()
    const connection = new FakeConnection()
    const directory = new FakeDirectory()
    const peer = new LanPeer(signals, () => connection, {
      setTimeout, clearTimeout, now: () => 0, id: () => 'unused',
    })
    peer.setReceiveDirectory(directory)
    signals.listener?.({ type: 'lan.peer_online', sessionId: 's1' })
    await vi.waitFor(() => expect(signals.offers).toHaveLength(1))
    connection.channel.open()
    connection.channel.receive(JSON.stringify({
      type: 'file_offer', file_id: 'incoming-1', name: 'incoming.txt', mime: 'text/plain', size: 3,
    }))
    await vi.waitFor(() => expect(controlFrames(connection.channel)).toContainEqual({ type: 'file_accept', file_id: 'incoming-1' }))
    connection.channel.receive(new Uint8Array([1]).buffer)
    await vi.waitFor(() => expect(directory.writable.write).toHaveBeenCalledOnce())

    if (scenario === 'peer-offline') signals.listener?.({ type: 'lan.peer_offline', sessionId: 's1' })
    else connection.channel.onerror?.()

    await vi.waitFor(() => expect(directory.writable.abort).toHaveBeenCalledOnce())
    expect(directory.removeEntry).toHaveBeenCalledOnce()
    expect(peer.state).toMatchObject({ status: expectedStatus, currentFileId: undefined })
    expect(peer.state.items[0]).toMatchObject({ status: 'failed', error: expectedError })
  })

  it('does not activate an incoming offer after peer-offline during file setup', async () => {
    const signals = new FakeSignals()
    const connection = new FakeConnection()
    const directory = new FakeDirectory()
    let finishWritableSetup: ((writable: FakeWritable) => void) | undefined
    const writableSetup = new Promise<FakeWritable>((resolve) => { finishWritableSetup = resolve })
    const createWritable = vi.fn(() => writableSetup)
    directory.getFileHandle = vi.fn(async (_name: string, options?: { create?: boolean }) => {
      if (!options?.create) throw new DOMException('Not found', 'NotFoundError')
      return { createWritable }
    })
    const peer = new LanPeer(signals, () => connection, {
      setTimeout, clearTimeout, now: () => 0, id: () => 'unused',
    })
    peer.setReceiveDirectory(directory)
    signals.listener?.({ type: 'lan.peer_online', sessionId: 's1' })
    await vi.waitFor(() => expect(signals.offers).toHaveLength(1))
    connection.channel.open()
    connection.channel.receive(JSON.stringify({
      type: 'file_offer', file_id: 'incoming-1', name: 'incoming.txt', mime: 'text/plain', size: 3,
    }))
    await vi.waitFor(() => expect(createWritable).toHaveBeenCalledOnce())

    signals.listener?.({ type: 'lan.peer_offline', sessionId: 's1' })
    finishWritableSetup?.(directory.writable)

    await vi.waitFor(() => expect(directory.writable.abort).toHaveBeenCalledOnce())
    expect(directory.removeEntry).toHaveBeenCalledWith('incoming.txt')
    expect(controlFrames(connection.channel)).not.toContainEqual({ type: 'file_accept', file_id: 'incoming-1' })
    expect(peer.state).toMatchObject({ status: 'waiting', currentFileId: undefined, items: [] })
  })

  it('does not reject an old incoming offer over a reconnected channel', async () => {
    const signals = new FakeSignals()
    const connections = [new FakeConnection(), new FakeConnection()]
    const directory = new FakeDirectory()
    let failWritableSetup: ((error: Error) => void) | undefined
    const writableSetup = new Promise<FakeWritable>((_resolve, reject) => { failWritableSetup = reject })
    const createWritable = vi.fn(() => writableSetup)
    directory.getFileHandle = vi.fn(async (_name: string, options?: { create?: boolean }) => {
      if (!options?.create) throw new DOMException('Not found', 'NotFoundError')
      return { createWritable }
    })
    let connectionIndex = 0
    const peer = new LanPeer(signals, () => connections[connectionIndex++], {
      setTimeout, clearTimeout, now: () => 0, id: () => 'unused',
    })
    peer.setReceiveDirectory(directory)
    signals.listener?.({ type: 'lan.peer_online', sessionId: 's1' })
    await vi.waitFor(() => expect(signals.offers).toHaveLength(1))
    connections[0].channel.open()
    connections[0].channel.receive(JSON.stringify({
      type: 'file_offer', file_id: 'incoming-old', name: 'old.txt', mime: 'text/plain', size: 3,
    }))
    await vi.waitFor(() => expect(createWritable).toHaveBeenCalledOnce())

    signals.listener?.({ type: 'lan.peer_offline', sessionId: 's1' })
    signals.listener?.({ type: 'lan.peer_online', sessionId: 's2' })
    await vi.waitFor(() => expect(signals.offers).toHaveLength(2))
    connections[1].channel.open()
    failWritableSetup?.(new Error('setup failed'))
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(controlFrames(connections[1].channel)).not.toContainEqual({
      type: 'file_reject', file_id: 'incoming-old', code: 'DESTINATION_UNAVAILABLE',
    })
    expect(peer.state.status).toBe('connected')
  })

  it('cleans an incoming partial when the peer is closed', async () => {
    const signals = new FakeSignals()
    const connection = new FakeConnection()
    const directory = new FakeDirectory()
    const peer = new LanPeer(signals, () => connection, {
      setTimeout, clearTimeout, now: () => 0, id: () => 'unused',
    })
    peer.setReceiveDirectory(directory)
    signals.listener?.({ type: 'lan.peer_online', sessionId: 's1' })
    await vi.waitFor(() => expect(signals.offers).toHaveLength(1))
    connection.channel.open()
    connection.channel.receive(JSON.stringify({
      type: 'file_offer', file_id: 'incoming-1', name: 'incoming.txt', mime: 'text/plain', size: 3,
    }))
    await vi.waitFor(() => expect(controlFrames(connection.channel)).toContainEqual({
      type: 'file_accept', file_id: 'incoming-1',
    }))

    peer.close()

    await vi.waitFor(() => expect(directory.writable.abort).toHaveBeenCalledOnce())
    expect(directory.removeEntry).toHaveBeenCalledWith('incoming.txt')
    expect(peer.state).toMatchObject({ status: 'closed', currentFileId: undefined })
  })

  it('cancels and removes an incoming partial while notifying the peer', async () => {
    const signals = new FakeSignals()
    const connection = new FakeConnection()
    const directory = new FakeDirectory()
    const peer = new LanPeer(signals, () => connection, {
      setTimeout, clearTimeout, now: () => 0, id: () => 'unused',
    })
    peer.setReceiveDirectory(directory)
    signals.listener?.({ type: 'lan.peer_online', sessionId: 's1' })
    await vi.waitFor(() => expect(signals.offers).toHaveLength(1))
    connection.channel.open()
    connection.channel.receive(JSON.stringify({
      type: 'file_offer', file_id: 'incoming-1', name: 'incoming.txt', mime: 'text/plain', size: 3,
    }))
    await vi.waitFor(() => expect(controlFrames(connection.channel)).toContainEqual({ type: 'file_accept', file_id: 'incoming-1' }))

    expect(peer.cancelTransfer()).toBe(true)
    expect(controlFrames(connection.channel)).toContainEqual({ type: 'transfer_cancel', file_id: 'incoming-1' })
    await vi.waitFor(() => expect(directory.writable.abort).toHaveBeenCalledOnce())
    expect(directory.removeEntry).toHaveBeenCalledWith('incoming.txt')
    expect(peer.state).toMatchObject({ status: 'connected', currentFileId: undefined })
    expect(peer.state.items[0]).toMatchObject({ status: 'cancelled', error: 'TRANSFER_CANCELLED' })
    expect(controlFrames(connection.channel).filter((frame) => frame.type === 'file_failed')).toHaveLength(0)
  })

  it('rejects the twenty-first incoming offer until queue-complete resets the boundary', async () => {
    const signals = new FakeSignals()
    const connection = new FakeConnection()
    const directory = new FakeDirectory()
    const peer = new LanPeer(signals, () => connection, {
      setTimeout, clearTimeout, now: () => 0, id: () => 'unused',
    })
    peer.setReceiveDirectory(directory)
    signals.listener?.({ type: 'lan.peer_online', sessionId: 's1' })
    await vi.waitFor(() => expect(signals.offers).toHaveLength(1))
    connection.channel.open()

    for (let index = 1; index <= 20; index += 1) {
      const fileId = `incoming-${index}`
      connection.channel.receive(JSON.stringify({
        type: 'file_offer', file_id: fileId, name: `${index}.txt`, mime: 'text/plain', size: 0,
      }))
      await vi.waitFor(() => expect(controlFrames(connection.channel)).toContainEqual({ type: 'file_accept', file_id: fileId }))
      connection.channel.receive(JSON.stringify({
        type: 'file_complete', file_id: fileId,
        sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      }))
      await vi.waitFor(() => expect(controlFrames(connection.channel)).toContainEqual({ type: 'file_verified', file_id: fileId }))
    }

    connection.channel.receive(JSON.stringify({
      type: 'file_offer', file_id: 'incoming-21', name: '21.txt', mime: 'text/plain', size: 0,
    }))
    await vi.waitFor(() => expect(controlFrames(connection.channel)).toContainEqual({
      type: 'file_reject', file_id: 'incoming-21', code: 'TOO_MANY_FILES',
    }))
    expect(peer.state.items.filter((item) => item.direction === 'receiving')).toHaveLength(20)

    connection.channel.receive(JSON.stringify({ type: 'queue_complete' }))
    connection.channel.receive(JSON.stringify({
      type: 'file_offer', file_id: 'incoming-22', name: '22.txt', mime: 'text/plain', size: 0,
    }))
    await vi.waitFor(() => expect(controlFrames(connection.channel)).toContainEqual({ type: 'file_accept', file_id: 'incoming-22' }))
  })
})

function controlFrames(channel: FakeChannel) {
  return channel.sent.filter((data): data is string => typeof data === 'string').map((data) => JSON.parse(data))
}
