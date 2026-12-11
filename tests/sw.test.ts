import { beforeEach, describe, expect, it, vi } from 'vitest'
import { HISTORY_CAP, type DownloadRequest, type Job } from '../src/shared/types'
import { flush, installChrome, type ChromeMock } from './chrome'

let c: ChromeMock
let sw: typeof import('../src/background/sw')

const req = (n: number, extra: Partial<DownloadRequest> = {}): DownloadRequest => ({
  url: `https://example.com/img/${n}.jpg`, kind: 'image', filename: `${n}.jpg`, pageUrl: 'https://example.com/', ...extra,
})
const jobs = async () => ((await c.storage.session.get('jobs')).jobs ?? []) as Job[]
const history = async () => ((await c.storage.local.get('history')).history ?? []) as Job[]
const finishDownload = async (id: number, state: 'complete' | 'interrupted', error?: string, mime = 'image/jpeg') => {
  const item = c.downloads._items.get(id)!
  Object.assign(item, { state, error, mime, fileSize: 1234 })
  await sw.onChanged({ id, state: { current: state } } as chrome.downloads.DownloadDelta)
  await flush()
}

beforeEach(async () => {
  vi.resetModules()
  c = installChrome()
  sw = await import('../src/background/sw')
  await flush()
})

describe('download queue', () => {
  it('runs at most 3 downloads at once and starts the next when one finishes', async () => {
    await sw.enqueue([1, 2, 3, 4, 5].map((n) => req(n)), 'popup')
    await flush()
    expect(c.downloads.download).toHaveBeenCalledTimes(3)
    expect((await jobs()).map((j) => j.state)).toEqual(['downloading', 'downloading', 'downloading', 'queued', 'queued'])

    await finishDownload(1, 'complete')
    expect(c.downloads.download).toHaveBeenCalledTimes(4)
    expect(c.downloads.download.mock.calls[3]![0]).toMatchObject({ url: 'https://example.com/img/4.jpg', conflictAction: 'uniquify' })
    const [done] = await history()
    expect(done).toMatchObject({ url: 'https://example.com/img/1.jpg', state: 'done', bytes: 1234 })
  })

  it('rejects unsupported URLs before downloading, and notifies the overlay tab', async () => {
    await sw.enqueue([req(2, { url: 'blob:https://example.com/x' })], 'overlay', 7)
    await flush()
    expect(c.downloads.download).not.toHaveBeenCalled()
    expect((await history()).map((j) => j.error).sort()).toEqual(['unsupported-url'])
    expect(c.tabs.sendMessage).toHaveBeenCalledWith(7, expect.objectContaining({ type: 'jobUpdate', state: 'failed', error: 'unsupported-url' }))
  })

  it('maps interrupts to the error taxonomy', async () => {
    await sw.enqueue(
      [req(1), req(2, { url: 'https://cdn.example.com/a.jpg?X-Amz-Expires=60&X-Amz-Signature=x' })],
      'popup',
    )
    await flush()
    await finishDownload(1, 'interrupted', 'SERVER_FORBIDDEN')
    await finishDownload(2, 'interrupted', 'SERVER_FORBIDDEN')
    const errors = Object.fromEntries((await history()).map((j) => [j.url, j.error]))
    expect(errors['https://example.com/img/1.jpg']).toBe('forbidden')
    expect(errors['https://cdn.example.com/a.jpg?X-Amz-Expires=60&X-Amz-Signature=x']).toBe('expired')
  })

  it('caps history at HISTORY_CAP', async () => {
    await c.storage.local.set({ history: Array.from({ length: HISTORY_CAP }, (_, i) => ({ id: `old${i}` })) })
    await sw.enqueue([req(1)], 'popup')
    await flush()
    await finishDownload(1, 'complete')
    const h = await history()
    expect(h).toHaveLength(HISTORY_CAP)
    expect(h[0]!.url).toBe('https://example.com/img/1.jpg')
  })

  it('resumes queued jobs after a service-worker restart', async () => {
    await c.storage.session.set({ jobs: [{ ...req(9), id: 'j9', state: 'queued', origin: 'popup', time: 0 }] })
    vi.resetModules()
    sw = await import('../src/background/sw') // module top level pumps the stored queue
    await flush()
    expect(c.downloads.download).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://example.com/img/9.jpg' }))
  })

  it('reconciles orphaned downloading jobs on service-worker restart', async () => {
    c.downloads._items.set(41, { id: 41, url: 'https://example.com/img/41.jpg', state: 'complete', mime: 'image/jpeg', fileSize: 555 } as unknown as chrome.downloads.DownloadItem)
    c.downloads._items.set(42, { id: 42, url: 'https://example.com/img/42.jpg', state: 'complete', mime: 'text/html', fileSize: 99 } as unknown as chrome.downloads.DownloadItem)
    await c.storage.session.set({
      jobs: [
        { ...req(40), id: 'j40', state: 'downloading', origin: 'popup', time: 0 }, // no downloadId -> re-queue
        { ...req(41), id: 'j41', state: 'downloading', downloadId: 41, origin: 'popup', time: 0 }, // completed while SW dead
        { ...req(42), id: 'j42', state: 'downloading', downloadId: 42, origin: 'popup', time: 0 }, // wrong-type while SW dead
        { ...req(43), id: 'j43', state: 'downloading', downloadId: 43, origin: 'popup', time: 0 }, // missing from Chrome -> cancelled
      ],
    })
    vi.resetModules()
    sw = await import('../src/background/sw')
    await flush()

    expect(c.downloads.download).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://example.com/img/40.jpg' }))
    expect(c.downloads.removeFile).toHaveBeenCalledWith(42)
    expect(c.downloads.erase).toHaveBeenCalledWith({ id: 42 })
    const h = await history()
    expect(h.find((j) => j.id === 'j41')).toMatchObject({ state: 'done', bytes: 555, downloadId: 41 })
    expect(h.find((j) => j.id === 'j42')).toMatchObject({ state: 'failed', error: 'wrong-type' })
    expect(h.find((j) => j.id === 'j43')).toMatchObject({ state: 'failed', error: 'cancelled' })
  })

  it('preserves downloadId in history when onChanged fires before downloadId is persisted', async () => {
    c.downloads.download.mockImplementationOnce(async ({ url }: { url: string }) => {
      c.downloads._items.set(77, { id: 77, url, filename: '', mime: 'image/png', state: 'complete', fileSize: 321 } as unknown as chrome.downloads.DownloadItem)
      void sw.onChanged({ id: 77, state: { current: 'complete' } } as chrome.downloads.DownloadDelta)
      return 77
    })
    await sw.enqueue([req(1)], 'popup')
    await flush()
    expect((await history())[0]).toMatchObject({ state: 'done', downloadId: 77, bytes: 321 })
  })

  it('compacts oversized data URLs when archiving to history while still notifying overlay with full URL', async () => {
    const bigDataUrl = `data:image/png;base64,${'A'.repeat(5000)}`
    await sw.enqueue([req(1, { url: bigDataUrl, filename: 'big.png' })], 'overlay', 9)
    await flush()
    await finishDownload(1, 'complete', undefined, 'image/png')
    const [saved] = await history()
    expect(saved!.url).toBe('data:image/png;base64,omitted')
    expect(c.tabs.sendMessage).toHaveBeenCalledWith(9, expect.objectContaining({ type: 'jobUpdate', url: bigDataUrl, state: 'done' }))
  })

  it('drops oversized http and page URLs from history so HISTORY_CAP entries always fit', async () => {
    const longUrl = `https://example.com/a.jpg?q=${'x'.repeat(5000)}`
    await sw.enqueue([req(1, { url: longUrl, pageUrl: longUrl })], 'popup')
    await flush()
    await finishDownload(1, 'complete')
    expect((await history())[0]).toMatchObject({ url: '', pageUrl: '', state: 'done' })
  })

  it('skips a URL already in flight for the same requester, but not for another tab', async () => {
    await sw.enqueue([req(1), req(1)], 'popup')
    await sw.enqueue([req(1)], 'popup')
    await sw.enqueue([req(1)], 'overlay', 5)
    await sw.enqueue([req(1)], 'overlay', 5)
    await flush()
    expect((await jobs()).map((j) => j.tabId)).toEqual([undefined, 5])
  })
})

describe('filename and MIME check', () => {
  const determine = async (item: Partial<chrome.downloads.DownloadItem>) => {
    const suggest = vi.fn()
    sw.onDeterminingFilename(item as chrome.downloads.DownloadItem, suggest)
    await flush()
    return suggest
  }

  it('suggests Chrome’s (Content-Disposition) name, adds an extension, and honours the folder setting', async () => {
    await c.storage.sync.set({ settings: { folder: 'Saved/../Pics' } })
    await sw.enqueue([req(1)], 'popup')
    await flush()
    const suggest = await determine({ id: 1, url: 'https://example.com/img/1.jpg', filename: 'Holiday', mime: 'image/png' })
    expect(suggest).toHaveBeenCalledWith({ filename: 'Saved/Pics/Holiday.png', conflictAction: 'uniquify' })
  })

  it('uses our filename when Chrome only has a generic one', () => {
    const job = { ...req(1), filename: 'Page title-3', id: 'x', state: 'downloading', origin: 'popup', time: 0 } as Job
    expect(sw.chooseFilename('download', job, 'image/jpeg', '')).toBe('Page title-3.jpg')
    expect(sw.chooseFilename('1', job, 'image/jpeg', '')).toBe('Page title-3.jpg')
    expect(sw.chooseFilename('/home/u/Downloads/photo.webp', job, 'image/webp', '')).toBe('photo.webp')
  })

  it('leaves other extensions’ and the user’s downloads alone', async () => {
    const suggest = await determine({ id: 99, url: 'https://elsewhere.com/file.zip', filename: 'file.zip', mime: 'application/zip' })
    expect(suggest).toHaveBeenCalledWith()
  })

  it('deletes and erases a completed download whose MIME type is wrong', async () => {
    await sw.enqueue([req(1)], 'popup')
    await flush()
    await finishDownload(1, 'complete', undefined, 'text/html')
    expect((await history())[0]).toMatchObject({ state: 'failed', error: 'wrong-type' })
    expect(c.downloads.removeFile).toHaveBeenCalledWith(1)
    expect(c.downloads.erase).toHaveBeenCalledWith({ id: 1 })
  })

  it('keeps custom filename/folder even when onDeterminingFilename races start() clearing starting', async () => {
    await c.storage.sync.set({ settings: { folder: 'Shots' } })
    const gate = Promise.withResolvers<void>()
    const realGet = c.storage.session.get.getMockImplementation()!
    const suggest = vi.fn()
    c.downloads.download.mockImplementationOnce(async ({ url }: { url: string }) => {
      c.downloads._items.set(55, { id: 55, url, filename: 'download', mime: 'image/jpeg', state: 'in_progress', fileSize: 0 } as unknown as chrome.downloads.DownloadItem)
      c.storage.session.get.mockImplementationOnce(async (k?: string) => {
        await gate.promise
        return realGet(k)
      })
      sw.onDeterminingFilename({ id: 55, url, filename: 'download', mime: 'image/jpeg' } as chrome.downloads.DownloadItem, suggest)
      return 55
    })
    await sw.enqueue([req(1, { filename: 'sunset.jpg' })], 'popup')
    await flush()
    gate.resolve()
    await flush()
    expect(suggest).toHaveBeenCalledWith({ filename: 'Shots/sunset.jpg', conflictAction: 'uniquify' })
  })

  it('accepts SVGs served as application/xml when Chrome resolves the filename to .svg', async () => {
    await sw.enqueue([req(1, { url: 'https://example.com/asset/123', filename: '123' })], 'popup')
    await flush()
    c.downloads._items.get(1)!.filename = '/home/u/Downloads/logo.svg'
    await finishDownload(1, 'complete', undefined, 'application/xml')
    expect((await history())[0]).toMatchObject({ state: 'done' })
    expect(c.downloads.removeFile).not.toHaveBeenCalled()
  })

  it('reports the real HTTP error, not wrong-type, for error pages', async () => {
    await sw.enqueue([req(1)], 'popup')
    await flush()
    await finishDownload(1, 'interrupted', 'SERVER_FORBIDDEN', 'text/plain')
    expect((await history())[0]).toMatchObject({ state: 'failed', error: 'forbidden' })
  })

  it('omits bytes when Chrome reports unknown fileSize (-1)', async () => {
    await sw.enqueue([req(1)], 'popup')
    await flush()
    const item = c.downloads._items.get(1)!
    Object.assign(item, { state: 'complete', mime: 'image/jpeg', fileSize: -1 })
    await sw.onChanged({ id: 1, state: { current: 'complete' } } as chrome.downloads.DownloadDelta)
    await flush()
    expect((await history())[0]!.bytes).toBeUndefined()
  })

  it('still calls suggest() if storage throws inside onDeterminingFilename', async () => {
    c.storage.session.get.mockRejectedValueOnce(new Error('storage unavailable'))
    const suggest = await determine({ id: 9, url: 'https://example.com/a.jpg', filename: 'a.jpg', mime: 'image/jpeg' })
    expect(suggest).toHaveBeenCalledWith()
  })
})

describe('runtime messages and commands', () => {
  it('validates sender and message shape, handles clearHistory and getShortcut, and triggers downloadFocused on command', async () => {
    const [onMessage] = c.runtime.onMessage.listeners
    const respondBadSender = vi.fn()
    onMessage!({ type: 'clearHistory' }, { id: 'other-ext' }, respondBadSender)
    expect(respondBadSender).not.toHaveBeenCalled()

    await c.storage.local.set({ history: [{ ...req(1), id: 'h1', state: 'done', origin: 'popup', time: 0 }] })
    const respondClear = vi.fn()
    expect(onMessage!({ type: 'clearHistory' }, { id: 'ext' }, respondClear)).toBe(true)
    await flush()
    expect(respondClear).toHaveBeenCalledWith(true)
    expect(await history()).toEqual([])

    c.commands.getAll.mockResolvedValueOnce([{ name: 'download-image', shortcut: 'Ctrl+Shift+Y' }] as never)
    const respondShortcut = vi.fn()
    expect(onMessage!({ type: 'getShortcut' }, { id: 'ext' }, respondShortcut)).toBe(true)
    await flush()
    expect(respondShortcut).toHaveBeenCalledWith('Ctrl+Shift+Y')

    const [onCommand] = c.commands.onCommand.listeners
    onCommand!('download-image', { id: 12 })
    await flush()
    expect(c.scripting.executeScript).toHaveBeenCalledWith({ target: { tabId: 12 }, files: ['content.js'] })
    expect(c.tabs.sendMessage).toHaveBeenCalledWith(12, { type: 'downloadFocused' })
  })

  it('bundles bulk downloads into a ZIP via the offscreen document, names it cleanly, and revokes the blob after completion', async () => {
    await c.storage.sync.set({ settings: { folder: 'Albums' } })
    c.runtime.sendMessage.mockImplementation((async (msg: unknown) => {
      const m = msg as { target?: string; type?: string }
      if (m.target === 'offscreen' && m.type === 'packZip') {
        return {
          ok: true,
          blobUrl: 'blob:chrome-extension://ext/abc',
          size: 4096,
          failed: [{ item: req(2), error: 'forbidden' }],
        }
      }
      if (m.target === 'offscreen' && m.type === 'revokeBlob') return { remaining: 0 }
      return true
    }) as never)

    await sw.enqueueZip([req(1), req(2)], 'Reddit Pics')
    await flush()
    expect(c.offscreen.createDocument).toHaveBeenCalledTimes(1)
    expect(c.downloads.download).toHaveBeenCalledWith(expect.objectContaining({ url: 'blob:chrome-extension://ext/abc' }))

    // Chrome suggests a random UUID for blob: URLs; chooseFilename must keep our archive name + folder.
    const suggest = vi.fn()
    sw.onDeterminingFilename(
      { id: 1, url: 'blob:chrome-extension://ext/abc', filename: '550e8400-e29b-41d4-a716-446655440000', mime: 'application/zip' } as chrome.downloads.DownloadItem,
      suggest,
    )
    await flush()
    expect(suggest).toHaveBeenCalledWith({ filename: 'Albums/Reddit Pics.zip', conflictAction: 'uniquify' })

    await finishDownload(1, 'complete', undefined, 'application/zip')
    expect(c.runtime.sendMessage).toHaveBeenCalledWith({ target: 'offscreen', type: 'revokeBlob', url: 'blob:chrome-extension://ext/abc' })
    expect(c.offscreen.closeDocument).toHaveBeenCalledTimes(1)
    const h = await history()
    expect(h[0]).toMatchObject({ filename: 'Reddit Pics.zip', state: 'done', url: '' })
    expect(h[1]).toMatchObject({ url: 'https://example.com/img/2.jpg', state: 'failed', error: 'forbidden' })
  })

  it('rejects clearHistory and downloadZip from web content scripts, closes offscreen on all-failed ZIP, and deduplicates concurrent packs', async () => {
    const [onMessage] = c.runtime.onMessage.listeners
    const webSender = { id: 'ext', url: 'https://evil.example/page', tab: { id: 3 } }
    const popupSender = { id: 'ext', url: 'chrome-extension://ext/popup.html' }

    const respondWeb = vi.fn()
    onMessage!({ type: 'clearHistory' }, webSender, respondWeb)
    onMessage!({ type: 'downloadZip', archiveName: 'x.zip', items: [req(1)] }, webSender, respondWeb)
    expect(respondWeb).not.toHaveBeenCalled()

    const gate = Promise.withResolvers<unknown>()
    c.runtime.sendMessage.mockImplementation((async (msg: unknown) => {
      const m = msg as { target?: string; type?: string }
      if (m.target === 'offscreen' && m.type === 'packZip') return gate.promise
      return true
    }) as never)

    const r1 = vi.fn()
    const r2 = vi.fn()
    onMessage!({ type: 'downloadZip', archiveName: 'Album.zip', items: [req(1), req(2)] }, popupSender, r1)
    onMessage!({ type: 'downloadZip', archiveName: 'Album.zip', items: [req(1), req(2)] }, popupSender, r2)
    await flush()
    expect(r1).toHaveBeenCalledWith(true)
    expect(r2).toHaveBeenCalledWith(true)
    // Duplicate click for the same pageUrl must only invoke packZip once.
    const packCalls = (c.runtime.sendMessage.mock.calls as unknown[][]).filter(
      ([m]) => typeof m === 'object' && m !== null && (m as { type?: string }).type === 'packZip',
    )
    expect(packCalls).toHaveLength(1)

    gate.resolve({ ok: false, failed: [{ item: req(1), error: 'not-found' }], error: 'not-found', remaining: 0 })
    await flush()
    expect(c.offscreen.closeDocument).toHaveBeenCalledTimes(1)
  })

  it('reconciles orphaned zip: and blob: jobs on service-worker restart without re-downloading them', async () => {
    c.runtime.sendMessage.mockResolvedValue({ remaining: 0 } as never)
    await c.storage.session.set({
      jobs: [
        { ...req(1), id: 'z1', url: 'zip:old-pack', kind: 'document', filename: 'Old.zip', state: 'downloading', origin: 'popup', time: 0 },
        { ...req(2), id: 'z2', url: 'blob:chrome-extension://ext/orphan', kind: 'document', filename: 'Orphan.zip', state: 'downloading', origin: 'popup', time: 0 },
      ],
    })
    vi.resetModules()
    sw = await import('../src/background/sw')
    await flush()

    expect(c.downloads.download).not.toHaveBeenCalled()
    expect(c.runtime.sendMessage).toHaveBeenCalledWith({ target: 'offscreen', type: 'revokeBlob', url: 'blob:chrome-extension://ext/orphan' })
    const h = await history()
    expect(h.find((j) => j.id === 'z1')).toMatchObject({ state: 'failed', error: 'cancelled', url: '' })
    expect(h.find((j) => j.id === 'z2')).toMatchObject({ state: 'failed', error: 'cancelled', url: '' })
  })
})
