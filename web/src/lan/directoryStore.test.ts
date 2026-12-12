import { describe, expect, it, vi } from 'vitest'
import { DirectoryHandleStore, ensureDirectoryPermission } from './directoryStore'
import type { DirectoryHandle, HandlePersistence } from './types'

function fakeHandle(permission: 'granted' | 'prompt' | 'denied'): DirectoryHandle {
  return {
    kind: 'directory', name: 'Downloads',
    queryPermission: vi.fn(async () => permission),
    requestPermission: vi.fn(async () => permission === 'prompt' ? 'granted' : permission),
  } as unknown as DirectoryHandle
}

describe('LAN receive directory store', () => {
  it('starts with Downloads even if an older version required a writable directory', async () => {
    const legacy = fakeHandle('granted')
    const values = new Map([['receive-directory', legacy]])
    const request = (result: unknown) => {
      const job = { result, onsuccess: () => {} }
      queueMicrotask(() => job.onsuccess())
      return job
    }
    const db = {
      close() {},
      transaction: () => ({ objectStore: () => ({
        get: (key: string) => request(values.get(key)),
        put: (value: DirectoryHandle, key: string) => request(values.set(key, value)),
        delete: (key: string) => request(values.delete(key)),
      }) }),
    }
    vi.stubGlobal('indexedDB', { open: () => request(db) })
    try {
      const store = new DirectoryHandleStore()
      await expect(store.load()).resolves.toBeUndefined()
      const optional = fakeHandle('granted')
      await store.save(optional)
      await expect(store.load()).resolves.toBe(optional)
      await store.clear()
      await expect(store.load()).resolves.toBeUndefined()
      expect(values.get('receive-directory')).toBe(legacy)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('persists and reloads the selected handle', async () => {
    let saved: DirectoryHandle | undefined
    const persistence: HandlePersistence = {
      load: async () => saved,
      save: async (handle) => { saved = handle },
      clear: async () => { saved = undefined },
    }
    const store = new DirectoryHandleStore(persistence)
    const handle = fakeHandle('granted')
    await store.save(handle)
    await expect(store.load()).resolves.toBe(handle)
  })

  it('reports prompt without requesting permission outside a user gesture', async () => {
    const handle = fakeHandle('prompt')
    await expect(ensureDirectoryPermission(handle, false)).resolves.toBe('permission-required')
    expect(handle.requestPermission).not.toHaveBeenCalled()
    await expect(ensureDirectoryPermission(handle, true)).resolves.toBe('granted')
  })

  it('reports denied permission as unavailable', async () => {
    await expect(ensureDirectoryPermission(fakeHandle('denied'), true)).resolves.toBe('denied')
  })
})
