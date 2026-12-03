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

  it('reports the real HTTP error, not wrong-type, for error pages', async () => {
    await sw.enqueue([req(1)], 'popup')
    await flush()
    await finishDownload(1, 'interrupted', 'SERVER_FORBIDDEN', 'text/plain')
    expect((await history())[0]).toMatchObject({ state: 'failed', error: 'forbidden' })
  })
})
