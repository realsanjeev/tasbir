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
/** Ask for a ZIP the way the popup does. */
const enqueueZip = async (items: DownloadRequest[], archiveName: string) => {
  c.runtime.onMessage.fire({ type: 'downloadZip', items, archiveName }, { id: 'ext' }, () => {})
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

  it('leaves the stored queue alone when a download is not ours, and writes it twice per finished file', async () => {
    await sw.enqueue([1, 2, 3, 4].map((n) => req(n)), 'popup')
    await flush()
    const queueWrites = () => c.storage.session.set.mock.calls.filter(([items]) => 'jobs' in items).length
    const before = queueWrites()
    await sw.onChanged({ id: 999, state: { current: 'complete' } } as chrome.downloads.DownloadDelta)
    await flush()
    expect(queueWrites()).toBe(before)

    await finishDownload(1, 'complete')
    expect((await jobs()).map((j) => j.downloadId)).toEqual([2, 3, 4])
    expect(queueWrites()).toBe(before + 2) // finished + next claimed, then the new download's id
  })

  it('honours the simultaneous-download setting', async () => {
    await c.storage.sync.set({ settings: { concurrency: 1 } })
    await sw.enqueue([1, 2, 3].map((n) => req(n)), 'popup')
    await flush()
    expect(c.downloads.download).toHaveBeenCalledTimes(1)

    await finishDownload(1, 'complete')
    expect(c.downloads.download).toHaveBeenCalledTimes(2)

    await c.storage.sync.set({ settings: { concurrency: 5 } })
    await finishDownload(2, 'complete')
    await flush()
    expect(c.downloads.download).toHaveBeenCalledTimes(3)
  })

  it('does not let a ZIP that is still packing take a download slot', async () => {
    await c.storage.sync.set({ settings: { concurrency: 1 } })
    await c.storage.session.set({
      jobs: [{ ...req(9), id: 'pack', url: 'zip:pack', kind: 'document', filename: 'P.zip', state: 'downloading', origin: 'popup', time: 0 }],
    })
    await sw.enqueue([req(1)], 'popup')
    await flush()
    expect(c.downloads.download).toHaveBeenCalledTimes(1)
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

  it('fetches a refused file through the open page and saves it under the URL the page showed', async () => {
    const data = 'data:image/jpeg;base64,/9j/'
    c.tabs.query.mockResolvedValue([{ id: 3, url: 'https://other.example/' }, { id: 5, url: 'https://example.com/other-page' }] as never)
    c.scripting.executeScript.mockImplementation((async ({ args }: { args?: unknown[] }) =>
      [{ frameId: 0, result: args ? data : 'https://example.com' }]) as never)
    c.runtime.sendMessage.mockImplementation((async (m: { type: string }) => (m.type === 'toBlob' ? 'blob:ext/1' : { remaining: 0 })) as never)
    await sw.enqueue([req(1)], 'popup')
    await flush()
    await finishDownload(1, 'interrupted', 'SERVER_FORBIDDEN')
    expect(c.scripting.executeScript).toHaveBeenCalledWith(expect.objectContaining({ target: { tabId: 5, frameIds: [0] } }))
    expect(c.downloads.download).toHaveBeenLastCalledWith(expect.objectContaining({ url: 'blob:ext/1' }))
    expect(await history()).toEqual([])

    await finishDownload(2, 'complete')
    const [saved] = await history()
    expect(saved).toMatchObject({ url: req(1).url, state: 'done', downloadId: 2 })
    expect(saved).not.toHaveProperty('src')
    expect(c.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'revokeBlob', url: 'blob:ext/1' }))
    expect(await jobs()).toEqual([])
  })

  it('keeps the original error when the page is refused too, and never retries expired links', async () => {
    c.tabs.query.mockResolvedValue([{ id: 5, url: 'https://example.com/' }] as never)
    c.scripting.executeScript.mockImplementation((async ({ args }: { args?: unknown[] }) =>
      [{ frameId: 0, result: args ? null : 'https://example.com' }]) as never)
    await sw.enqueue([req(1), req(2, { url: 'https://example.com/a.jpg?X-Amz-Expires=60' })], 'popup')
    await flush()
    await finishDownload(2, 'interrupted', 'SERVER_FORBIDDEN')
    expect(c.scripting.executeScript).not.toHaveBeenCalled()
    await finishDownload(1, 'interrupted', 'SERVER_FORBIDDEN')
    expect(c.scripting.executeScript).toHaveBeenCalled()
    expect(c.downloads.download).toHaveBeenCalledTimes(2)
    expect((await history()).map((j) => j.error)).toEqual(['forbidden', 'expired'])
  })

  it('replaces a failed history entry when the same URL is retried, keeping unrelated ones', async () => {
    const old = { state: 'failed', error: 'network', origin: 'popup', time: 0 } as const
    const omitted = 'data:image/png;base64,omitted'
    await c.storage.local.set({ history: [
      { ...req(1), ...old, id: 'stale' },
      { ...req(2), ...old, id: 'other' },
      { ...req(3, { url: omitted }), ...old, id: 'd1' },
      { ...req(4, { url: omitted }), ...old, id: 'd2' },
      { ...req(1), id: 'saved-before', state: 'done', origin: 'popup', time: 0 },
    ] })
    await sw.enqueue([req(1)], 'popup')
    await flush()
    await finishDownload(1, 'complete')
    const h = await history()
    expect(h[0]).toMatchObject({ url: req(1).url, state: 'done' })
    expect(h.slice(1).map((j) => j.id)).toEqual(['other', 'd1', 'd2', 'saved-before'])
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

describe('Google original size', () => {
  const thumb = 'https://lh3.googleusercontent.com/abc123=w200-h190-p-rw'

  it('downloads the original but keeps tracking the URL the page showed', async () => {
    await sw.enqueue([req(1, { url: thumb })], 'popup')
    await flush()
    expect(c.downloads.download.mock.calls[0]![0]).toMatchObject({ url: 'https://lh3.googleusercontent.com/abc123=s0' })
    expect((await jobs())[0]).toMatchObject({ url: thumb, src: 'https://lh3.googleusercontent.com/abc123=s0' })
    await finishDownload(1, 'complete')
    expect((await history())[0]).toMatchObject({ url: thumb, state: 'done' })
  })

  it('downloads the shown size when the setting is off', async () => {
    await c.storage.sync.set({ settings: { googleOriginal: false } })
    await sw.enqueue([req(1, { url: thumb })], 'popup')
    await flush()
    expect(c.downloads.download.mock.calls[0]![0]).toMatchObject({ url: thumb })
  })

  it('packs the original into a ZIP', async () => {
    c.runtime.sendMessage.mockImplementation((async () => ({ ok: false, failed: [], error: 'not-found', remaining: 0 })) as never)
    await enqueueZip([req(1, { url: thumb }), req(2)], 'Album.zip')
    const pack = (c.runtime.sendMessage.mock.calls as unknown[][]).find(([m]) => (m as { type?: string }).type === 'packZip')
    expect((pack![0] as { items: DownloadRequest[] }).items.map((i) => i.url))
      .toEqual(['https://lh3.googleusercontent.com/abc123=s0', 'https://example.com/img/2.jpg'])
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
      c.storage.session.get.mockImplementationOnce(async (k?: string | string[]) => {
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

    await enqueueZip([req(1), req(2)], 'Reddit Pics')
    await flush()
    expect(c.offscreen.createDocument).toHaveBeenCalledTimes(1)
    expect(c.downloads.download).toHaveBeenCalledWith(expect.objectContaining({ url: 'blob:chrome-extension://ext/abc', filename: 'Albums/Reddit Pics.zip' }))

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
    expect(r1).toHaveBeenCalledWith(expect.any(String)) // the new job's id
    expect(r2).toHaveBeenCalledWith(true) // already packing
    // Duplicate click for the same pageUrl must only invoke packZip once.
    const packCalls = (c.runtime.sendMessage.mock.calls as unknown[][]).filter(
      ([m]) => typeof m === 'object' && m !== null && (m as { type?: string }).type === 'packZip',
    )
    expect(packCalls).toHaveLength(1)

    gate.resolve({ ok: false, failed: [{ item: req(1), error: 'not-found' }], error: 'not-found', remaining: 0 })
    await flush()
    expect(c.offscreen.closeDocument).toHaveBeenCalledTimes(1)
  })

  it('marks an erased download cancelled, releases its blob and starts the next queued job', async () => {
    c.runtime.sendMessage.mockResolvedValue({ remaining: 0 } as never)
    await c.storage.session.set({
      jobs: [
        { ...req(1), id: 'erased', url: 'blob:chrome-extension://ext/erased', downloadId: 5, kind: 'document', filename: 'Erased.zip', state: 'downloading', origin: 'popup', time: 0 },
        { ...req(2), id: 'next', state: 'queued', origin: 'popup', time: 0 },
      ],
    })
    await sw.onErased(5)
    await flush()
    expect((await history()).find((j) => j.id === 'erased')).toMatchObject({ state: 'failed', error: 'cancelled' })
    expect(c.runtime.sendMessage).toHaveBeenCalledWith({ target: 'offscreen', type: 'revokeBlob', url: 'blob:chrome-extension://ext/erased' })
    expect((await jobs()).some((j) => j.id === 'next' && j.state === 'downloading')).toBe(true)

    // An id that is not ours is a no-op.
    const before = (await history()).length
    await sw.onErased(999)
    expect((await history()).length).toBe(before)
  })

  it('cancels every queued and downloading job', async () => {
    await sw.enqueue([1, 2, 3, 4].map((n) => req(n)), 'popup')
    await flush()
    expect(await sw.cancelAll()).toBe(true)
    await flush()
    expect(await jobs()).toEqual([])
    const h = await history()
    expect(h).toHaveLength(4)
    expect(h.every((j) => j.state === 'failed' && j.error === 'cancelled')).toBe(true)
  })

  it('marks a download cancelled when Chrome erased it before the id was stored', async () => {
    c.downloads.download.mockImplementationOnce(async () => 42)
    await sw.enqueue([req(12)], 'popup')
    await flush()
    expect((await history())[0]).toMatchObject({ state: 'failed', error: 'cancelled' })
  })

  it('maps download-start failures instead of blaming the URL', async () => {
    c.downloads.download.mockRejectedValueOnce(new Error('Invalid URL'))
    await sw.enqueue([req(9)], 'popup')
    await flush()
    expect((await history())[0]).toMatchObject({ state: 'failed', error: 'unsupported-url' })

    c.downloads.download.mockRejectedValueOnce(new Error('FILE_NO_SPACE'))
    await sw.enqueue([req(10)], 'popup')
    await flush()
    expect((await history())[0]).toMatchObject({ state: 'failed', error: 'disk' })

    c.downloads.download.mockRejectedValueOnce(new Error('Network connection lost'))
    await sw.enqueue([req(11)], 'popup')
    await flush()
    expect((await history())[0]).toMatchObject({ state: 'failed', error: 'network' })
  })

  it('cancels a downloading job, records it as cancelled and starts the next queued one', async () => {
    await sw.enqueue([1, 2, 3, 4].map((n) => req(n)), 'popup')
    await flush()
    const target = (await jobs()).find((j) => j.url.endsWith('/1.jpg'))!
    expect(target.downloadId).toBeDefined()

    expect(await sw.cancelJob(target.id)).toBe(true)
    await flush()
    expect(c.downloads.cancel).toHaveBeenCalledWith(target.downloadId)
    expect((await history()).find((j) => j.id === target.id)).toMatchObject({ state: 'failed', error: 'cancelled' })
    expect((await jobs()).filter((j) => j.state === 'downloading')).toHaveLength(3)
  })

  it('releases the blob when cancelling a ZIP download that already started', async () => {
    c.runtime.sendMessage.mockResolvedValue({ remaining: 0 } as never)
    await c.storage.session.set({
      jobs: [{
        ...req(1), id: 'zip-blob', url: 'blob:chrome-extension://ext/zip', downloadId: 9,
        kind: 'document', filename: 'Start.zip', state: 'downloading', origin: 'popup', time: 0,
      }],
    })
    expect(await sw.cancelJob('zip-blob')).toBe(true)
    await flush()
    expect(c.downloads.cancel).toHaveBeenCalledWith(9)
    expect(c.runtime.sendMessage).toHaveBeenCalledWith({ target: 'offscreen', type: 'revokeBlob', url: 'blob:chrome-extension://ext/zip' })
    expect((await history()).find((j) => j.id === 'zip-blob')).toMatchObject({ state: 'failed', error: 'cancelled' })
  })

  it('cancels a packing ZIP job through the offscreen document', async () => {
    c.runtime.sendMessage.mockResolvedValue({ remaining: 0 } as never)
    await c.storage.session.set({
      jobs: [{ ...req(1), id: 'zip-cancel', url: 'zip:pack', kind: 'document', filename: 'Pack.zip', state: 'downloading', origin: 'popup', time: 0 }],
    })
    expect(await sw.cancelJob('zip-cancel')).toBe(true)
    await flush()
    expect(c.runtime.sendMessage).toHaveBeenCalledWith({ target: 'offscreen', type: 'cancelZip', id: 'zip-cancel' })
    expect((await history()).find((j) => j.id === 'zip-cancel')).toMatchObject({ state: 'failed', error: 'cancelled', url: '' })
  })

  it('stores ZIP packing progress reported by the offscreen document', async () => {
    await c.storage.session.set({
      jobs: [{ ...req(1), id: 'zip-progress', url: 'zip:pack', kind: 'document', filename: 'Pack.zip', state: 'downloading', origin: 'popup', time: 0 }],
    })
    const [onMessage] = c.runtime.onMessage.listeners
    onMessage!(
      { type: 'zipProgress', id: 'zip-progress', done: 2, total: 5 },
      { id: 'ext', url: 'chrome-extension://ext/offscreen.html' },
      vi.fn(),
    )
    await flush()
    expect((await jobs())[0]?.zipProgress).toEqual({ done: 2, total: 5 })
  })

  it('marks a too-large ZIP as one failed job without flooding history with item rows', async () => {
    c.runtime.sendMessage.mockImplementation((async (msg: unknown) => {
      const m = msg as { target?: string; type?: string }
      if (m.target === 'offscreen' && m.type === 'packZip') {
        return { ok: false, failed: [{ item: req(1), error: 'too-large' }], error: 'too-large', remaining: 0 }
      }
      return true
    }) as never)

    await enqueueZip([req(1)], 'Big')
    await flush()
    const h = await history()
    expect(h.find((j) => j.filename === 'Big.zip')).toMatchObject({ state: 'failed', error: 'too-large', url: '' })
    expect(h.filter((j) => j.url === req(1).url)).toHaveLength(0)
  })

  it('keeps the toolbar badge in sync with the active queue', async () => {
    await sw.enqueue([1, 2, 3].map((n) => req(n)), 'popup')
    await flush()
    expect(c.action.setBadgeText).toHaveBeenLastCalledWith({ text: '3' })

    await finishDownload(1, 'complete')
    expect(c.action.setBadgeText).toHaveBeenLastCalledWith({ text: '2' })
    await finishDownload(2, 'complete')
    expect(c.action.setBadgeText).toHaveBeenLastCalledWith({ text: '1' })
    await finishDownload(3, 'complete')
    expect(c.action.setBadgeText).toHaveBeenLastCalledWith({ text: '' })
  })

  it('tells open tabs when a per-site switch changes, but not when history does', async () => {
    c.tabs.query.mockResolvedValue([{ id: 3 }, { id: 5 }] as never)
    await c.storage.local.set({ history: [] })
    await flush()
    expect(c.tabs.sendMessage).not.toHaveBeenCalled()
    await c.storage.local.set({ sites: { 'https://example.com': false } })
    await flush()
    expect(c.tabs.sendMessage.mock.calls).toEqual([[3, { type: 'sitesChanged' }], [5, { type: 'sitesChanged' }]])
  })

  it('installs context menus and opens the welcome page only on install', async () => {
    const [onInstalled] = c.runtime.onInstalled.listeners
    onInstalled!({ reason: 'install' } as chrome.runtime.InstalledDetails)
    await flush()
    expect(c.contextMenus.removeAll).toHaveBeenCalled()
    expect(c.contextMenus.create).toHaveBeenCalledWith(expect.objectContaining({ id: 'download-image', contexts: ['image'] }))
    expect(c.contextMenus.create).toHaveBeenCalledWith(expect.objectContaining({ id: 'download-link', contexts: ['link'] }))
    expect(c.contextMenus.create).toHaveBeenCalledWith(expect.objectContaining({ id: 'open-saver', contexts: ['page'] }))
    expect(c.tabs.create).toHaveBeenCalledWith({ url: 'chrome-extension://ext/welcome.html' })

    c.tabs.create.mockClear()
    onInstalled!({ reason: 'update' } as chrome.runtime.InstalledDetails)
    await flush()
    expect(c.tabs.create).not.toHaveBeenCalled()

    c.contextMenus.removeAll.mockClear()
    const [onStartup] = c.runtime.onStartup.listeners
    onStartup!()
    expect(c.contextMenus.removeAll).toHaveBeenCalled()
  })

  it('downloads context-menu image and link targets, ignores unknown links, and opens the popup', async () => {
    await sw.onMenuClick(
      { menuItemId: 'download-image', srcUrl: 'https://example.com/pic.png', pageUrl: 'https://example.com/page' } as chrome.contextMenus.OnClickData,
      { id: 5, url: 'https://example.com/page' } as chrome.tabs.Tab,
    )
    await flush()
    expect((await jobs()).find((j) => j.url === 'https://example.com/pic.png')).toMatchObject({
      kind: 'image', pageUrl: 'https://example.com/page', origin: 'popup',
    })

    await sw.onMenuClick(
      { menuItemId: 'download-link', linkUrl: 'https://example.com/doc.pdf', pageUrl: 'https://example.com/page' } as chrome.contextMenus.OnClickData,
      { id: 5 } as chrome.tabs.Tab,
    )
    await flush()
    expect((await jobs()).find((j) => j.url === 'https://example.com/doc.pdf')).toMatchObject({ kind: 'document' })

    const before = (await jobs()).length
    await sw.onMenuClick({ menuItemId: 'download-link', linkUrl: 'https://example.com/page.html' } as chrome.contextMenus.OnClickData)
    await flush()
    expect((await jobs()).length).toBe(before)

    await sw.onMenuClick({ menuItemId: 'open-saver' } as chrome.contextMenus.OnClickData, { id: 5, windowId: 7 } as chrome.tabs.Tab)
    expect(c.action.openPopup).toHaveBeenCalledWith({ windowId: 7 })
  })

  it('sends one summary notification when a batch finishes', async () => {
    await sw.enqueue([req(1), req(2)], 'popup')
    await flush()
    await finishDownload(1, 'complete')
    expect(c.notifications.create).not.toHaveBeenCalled() // batch still running
    await finishDownload(2, 'complete')
    await flush()
    expect(c.notifications.create).toHaveBeenCalledTimes(1)
    expect(c.notifications.create).toHaveBeenCalledWith(expect.objectContaining({
      type: 'basic',
      title: 'Tasbir finished',
      message: '2 of 2 saved.',
    }))
  })

  it('counts files that finish at the same moment in one summary, without the queue waiting for the history', async () => {
    await sw.enqueue([1, 2, 3].map((n) => req(n)), 'popup')
    await flush()
    // Hold the first save so the other two files finish while it is still running.
    const save = c.storage.local.set.getMockImplementation()!
    const gate = Promise.withResolvers<void>()
    c.storage.local.set.mockImplementationOnce(async (items) => {
      await gate.promise
      return save(items)
    })
    const finished = Promise.all([1, 2, 3].map((id) => finishDownload(id, 'complete')))
    await flush()
    expect(await jobs()).toEqual([]) // the queue doesn't wait for the history
    expect(c.notifications.create).not.toHaveBeenCalled()
    gate.resolve()
    await finished
    expect((await history()).map((j) => j.downloadId).sort()).toEqual([1, 2, 3])
    expect(c.notifications.create).toHaveBeenCalledTimes(1)
    expect(c.notifications.create).toHaveBeenCalledWith(expect.objectContaining({ message: '3 of 3 saved.' }))
  })

  it('does not notify for a single download or for in-page button downloads', async () => {
    await sw.enqueue([req(1)], 'popup')
    await flush()
    await finishDownload(1, 'complete')
    await sw.enqueue([req(2), req(3)], 'overlay', 5)
    await flush()
    await finishDownload(2, 'complete')
    await finishDownload(3, 'complete')
    await flush()
    expect(c.notifications.create).not.toHaveBeenCalled()
  })

  it('includes failures in the summary and respects the notification setting', async () => {
    await sw.enqueue([req(1), req(2)], 'popup')
    await flush()
    await finishDownload(1, 'complete')
    await finishDownload(2, 'interrupted', 'SERVER_FORBIDDEN')
    await flush()
    expect(c.notifications.create).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Tasbir finished with errors',
      message: '1 of 2 saved, 1 failed.',
    }))

    c.notifications.create.mockClear()
    await c.storage.sync.set({ settings: { notify: false } })
    await sw.enqueue([req(3), req(4)], 'popup')
    await flush()
    await finishDownload(3, 'complete')
    await finishDownload(4, 'complete')
    await flush()
    expect(c.notifications.create).not.toHaveBeenCalled()
  })

  it('skips the notification while the popup is open', async () => {
    c.runtime.getContexts.mockResolvedValue([{ contextType: 'POPUP' }] as never)
    await sw.enqueue([req(1), req(2)], 'popup')
    await flush()
    await finishDownload(1, 'complete')
    await finishDownload(2, 'complete')
    await flush()
    expect(c.notifications.create).not.toHaveBeenCalled()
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
    // The offscreen page may still be packing z1 for the dead worker; nothing else needs it, so it is closed.
    expect(c.offscreen.closeDocument).toHaveBeenCalled()
  })

  it('retries packZip once if the offscreen document closed right before sendMessage, and closes offscreen when download completes immediately', async () => {
    let packAttempts = 0
    c.runtime.sendMessage.mockImplementation((async (msg: unknown) => {
      const m = msg as { target?: string; type?: string }
      if (m.target === 'offscreen' && m.type === 'packZip') {
        if (++packAttempts === 1) throw new Error('Could not establish connection. Receiving end does not exist.')
        return { ok: true, blobUrl: 'blob:chrome-extension://ext/retry', size: 128, failed: [] }
      }
      if (m.target === 'offscreen' && m.type === 'revokeBlob') return { remaining: 0 }
      return true
    }) as never)
    c.downloads.download.mockImplementationOnce(async ({ url }: { url: string }) => {
      c.downloads._items.set(88, { id: 88, url, filename: 'Retry.zip', mime: 'application/zip', state: 'complete', fileSize: 128 } as unknown as chrome.downloads.DownloadItem)
      void sw.onChanged({ id: 88, state: { current: 'complete' } } as chrome.downloads.DownloadDelta)
      return 88
    })

    await enqueueZip([req(1), req(2)], 'Retry')
    await flush()
    expect(packAttempts).toBe(2)
    expect(c.offscreen.createDocument).toHaveBeenCalledTimes(2)
    expect(c.offscreen.closeDocument).toHaveBeenCalledTimes(1)
    expect((await history())[0]).toMatchObject({ filename: 'Retry.zip', state: 'done', downloadId: 88 })
  })

  it('does not retry mid-pack port closes, maps ZIP download start errors, and releases blobs when immediately erased', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})

    // Mid-pack port close (e.g. OOM crash) must fail once rather than re-running the whole pack.
    let midPackAttempts = 0
    c.runtime.sendMessage.mockImplementation((async (msg: unknown) => {
      const m = msg as { target?: string; type?: string }
      if (m.target === 'offscreen' && m.type === 'packZip') {
        midPackAttempts++
        throw new Error('The message port closed before a response was received.')
      }
      return true
    }) as never)
    await enqueueZip([req(1), req(2)], 'Crash')
    await flush()
    expect(midPackAttempts).toBe(1)
    expect((await history())[0]).toMatchObject({ filename: 'Crash.zip', state: 'failed', error: 'unknown' })

    // Download start rejection maps the error and revokes the blob.
    c.runtime.sendMessage.mockImplementation((async (msg: unknown) => {
      const m = msg as { target?: string; type?: string }
      if (m.target === 'offscreen' && m.type === 'packZip') {
        return { ok: true, blobUrl: 'blob:chrome-extension://ext/fail-dl', size: 64, failed: [] }
      }
      if (m.target === 'offscreen' && m.type === 'revokeBlob') return { remaining: 0 }
      return true
    }) as never)
    c.downloads.download.mockRejectedValueOnce(new Error('FILE_NO_SPACE'))
    await enqueueZip([req(1), req(2)], 'NoSpace')
    await flush()
    expect((await history())[0]).toMatchObject({ filename: 'NoSpace.zip', state: 'failed', error: 'disk' })
    expect(c.runtime.sendMessage).toHaveBeenCalledWith({ target: 'offscreen', type: 'revokeBlob', url: 'blob:chrome-extension://ext/fail-dl' })

    // Immediately erased ZIP download marks the job cancelled and revokes the blob.
    c.downloads.download.mockImplementationOnce(async () => 91)
    await enqueueZip([req(1), req(2)], 'ErasedFast')
    await flush()
    expect((await history())[0]).toMatchObject({ filename: 'ErasedFast.zip', state: 'failed', error: 'cancelled' })
    expect(c.runtime.sendMessage).toHaveBeenCalledWith({ target: 'offscreen', type: 'revokeBlob', url: 'blob:chrome-extension://ext/fail-dl' })
  })
})

describe('in Firefox', () => {
  beforeEach(async () => {
    vi.resetModules()
    c = installChrome()
    Object.assign(c.downloads, { onDeterminingFilename: undefined })
    Object.assign(c, { offscreen: undefined })
    await c.storage.sync.set({ settings: { folder: 'Pics' } })
    sw = await import('../src/background/sw')
    await flush()
  })

  it('names the file up front from the response headers, or from the page when the request fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('/1.')) return new Response('x', { headers: { 'content-disposition': 'attachment; filename="Sunset.jpg"' } })
      throw new TypeError('blocked')
    }))
    await sw.enqueue([req(1), req(2)], 'popup')
    await flush()
    expect(c.downloads.download.mock.calls.map(([o]) => (o as { filename?: string }).filename).sort()).toEqual(['Pics/2.jpg', 'Pics/Sunset.jpg'])
  })

  it('does not start a download that was cancelled while its name was being looked up', async () => {
    let answer: (r: Response) => void = () => {}
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { answer = resolve })))
    await Promise.all([sw.enqueue([req(1)], 'popup'), flush().then(async () => {
      await sw.cancelJob((await jobs())[0]!.id)
      answer(new Response('x'))
    })])
    await flush()
    expect(c.downloads.download).not.toHaveBeenCalled()
    expect((await history())[0]).toMatchObject({ state: 'failed', error: 'cancelled' })
  })
})
