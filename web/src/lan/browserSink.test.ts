import { describe, expect, it, vi } from 'vitest'
import { BrowserDownloadSink } from './browserSink'

const file = { name: 'video.mp4', mime: 'video/mp4', size: 3 }
describe('browser LAN download sink', () => {
  it('does not download before commit and keeps a manual URL when auto-download throws', async () => {
    const click = vi.fn(() => { throw new Error('blocked') })
    const sink = new BrowserDownloadSink(async () => { throw new Error('unavailable') }, click)
    const handle = await sink.open(file)
    await handle.write(new Uint8Array([1, 2, 3]))
    expect(click).not.toHaveBeenCalled()
    await handle.close()
    expect(handle.downloadUrl).toMatch(/^blob:/)
    expect(click).toHaveBeenCalledWith(handle.downloadUrl, file.name)
    sink.dispose()
    await expect(sink.open(file)).rejects.toThrow()
  })

  it('never buffers a large file in RAM if temporary storage is unavailable', async () => {
    const sink = new BrowserDownloadSink(async () => { throw new Error('unavailable') })
    await expect(sink.open({ ...file, size: 2 ** 31 })).rejects.toThrow('DESTINATION_SPACE_LOW')
    sink.dispose()
  })

  it('streams to a private temporary name and removes the partial on cancellation', async () => {
    const stream = { write: vi.fn(), close: vi.fn(), abort: vi.fn(async () => {}) }
    const folder = { getFileHandle: vi.fn(async () => ({ createWritable: async () => stream })), removeEntry: vi.fn() }
    const click = vi.fn()
    const sink = new BrowserDownloadSink(async () => folder as unknown as FileSystemDirectoryHandle, click)
    const handle = await sink.open(file)
    await handle.write(new Uint8Array([1]))
    await handle.abort?.()
    expect(stream.write).toHaveBeenCalledOnce()
    expect(stream.abort).toHaveBeenCalledOnce()
    expect(click).not.toHaveBeenCalled()
    expect(folder.removeEntry).toHaveBeenCalledWith(expect.stringMatching(/^part-/))
    sink.dispose()
  })
})
