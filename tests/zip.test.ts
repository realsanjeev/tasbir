import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildZip, crc32, uniquifyZipName } from '../src/shared/zip'
import type { DownloadRequest } from '../src/shared/types'
import { flush, installChrome, type ChromeMock } from './chrome'

const enc = new TextEncoder()
const dec = new TextDecoder()

/** Minimal ZIP reader for test verification: parses EOCD, central directory, and extracts STORE entries. */
function readZipEntries(buf: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const eocdOffset = buf.byteLength - 22
  expect(view.getUint32(eocdOffset, true)).toBe(0x06054b50)
  const count = view.getUint16(eocdOffset + 10, true)
  let cdOffset = view.getUint32(eocdOffset + 16, true)
  const out = new Map<string, Uint8Array>()
  for (let i = 0; i < count; i++) {
    expect(view.getUint32(cdOffset, true)).toBe(0x02014b50)
    const method = view.getUint16(cdOffset + 10, true)
    expect(method).toBe(0)
    const crc = view.getUint32(cdOffset + 16, true)
    const size = view.getUint32(cdOffset + 20, true)
    const nameLen = view.getUint16(cdOffset + 28, true)
    const localOffset = view.getUint32(cdOffset + 42, true)
    const name = dec.decode(buf.subarray(cdOffset + 46, cdOffset + 46 + nameLen))
    expect(view.getUint32(localOffset, true)).toBe(0x04034b50)
    const lfhNameLen = view.getUint16(localOffset + 26, true)
    const lfhExtraLen = view.getUint16(localOffset + 28, true)
    const dataStart = localOffset + 30 + lfhNameLen + lfhExtraLen
    const payload = buf.subarray(dataStart, dataStart + size)
    expect(crc32(payload)).toBe(crc)
    out.set(name, payload)
    cdOffset += 46 + nameLen
  }
  return out
}

describe('zip builder', () => {
  it('computes standard IEEE 802.3 CRC-32', () => {
    expect(crc32(enc.encode('123456789'))).toBe(0xcbf43926)
    expect(crc32(new Uint8Array(0))).toBe(0)
    expect(crc32(enc.encode('56789'), crc32(enc.encode('1234')))).toBe(0xcbf43926) // chunk by chunk
  })

  it('deduplicates filenames case-insensitively inside an archive', () => {
    const used = new Set<string>()
    expect(uniquifyZipName(used, 'photo.jpg')).toBe('photo.jpg')
    expect(uniquifyZipName(used, 'Photo.JPG')).toBe('Photo (1).JPG')
    expect(uniquifyZipName(used, 'photo.jpg')).toBe('photo (2).jpg')
    expect(uniquifyZipName(used, 'README')).toBe('README')
    expect(uniquifyZipName(used, 'readme')).toBe('readme (1)')
  })

  it('builds a valid UTF-8 STORE ZIP archive', async () => {
    const entry = (name: string, bytes: Uint8Array<ArrayBuffer>) => ({ name, data: new Blob([bytes]), crc: crc32(bytes) })
    const { parts, size } = buildZip([
      entry('hello.txt', enc.encode('Hello ZIP!')),
      entry('फोटो-1.png', new Uint8Array([137, 80, 78, 71])),
    ])
    const bytes = new Uint8Array(await new Blob(parts).arrayBuffer())
    expect(bytes.byteLength).toBe(size)
    const extracted = readZipEntries(bytes)
    expect(dec.decode(extracted.get('hello.txt')!)).toBe('Hello ZIP!')
    expect([...extracted.get('फोटो-1.png')!]).toEqual([137, 80, 78, 71])
  })
})

describe('offscreen packZip', () => {
  let c: ChromeMock
  const item = (name: string, kind: DownloadRequest['kind'] = 'image'): DownloadRequest => ({
    url: `https://example.com/${name}`,
    kind,
    filename: name,
    pageUrl: 'https://example.com/',
  })
  beforeEach(() => {
    vi.resetModules()
    c = installChrome()
  })
  afterEach(() => vi.restoreAllMocks())

  it('fetches valid files, respects Content-Disposition and redirected SVGs, dedupes names, and reports per-item errors', async () => {
    const createdBlobs: Blob[] = []
    vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => {
      createdBlobs.push(b as Blob)
      return 'blob:chrome-extension://ext/zip-1'
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/ok.png')) {
          return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { 'content-type': 'image/png' } })
        }
        if (url.endsWith('/asset/123')) {
          const res = new Response(enc.encode('<svg/>'), { status: 200, headers: { 'content-type': 'application/xml' } })
          Object.defineProperty(res, 'url', { value: 'https://cdn.example.com/logo.svg' })
          return res
        }
        if (url.endsWith('/export')) {
          return new Response(enc.encode('%PDF-1.4'), {
            status: 200,
            headers: { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="Quarterly Export.pdf"' },
          })
        }
        if (url.endsWith('/403.png')) return new Response('nope', { status: 403, headers: { 'content-type': 'text/plain' } })
        if (url.endsWith('/fake.png')) return new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html' } })
        return new Response('missing', { status: 404 })
      }),
    )

    const { packZip } = await import('../src/offscreen/offscreen')
    const res = await packZip([
      { url: 'https://example.com/ok.png', kind: 'image', filename: 'ok.png', pageUrl: 'https://example.com/' },
      { url: 'https://example.com/asset/123', kind: 'image', filename: '123', pageUrl: 'https://example.com/' },
      { url: 'https://example.com/export', kind: 'document', filename: 'export', pageUrl: 'https://example.com/' },
      { url: 'https://example.com/403.png', kind: 'image', filename: '403.png', pageUrl: 'https://example.com/' },
      { url: 'https://example.com/fake.png', kind: 'image', filename: 'fake.png', pageUrl: 'https://example.com/' },
      { url: 'blob:https://example.com/bad', kind: 'image', filename: 'bad.png', pageUrl: 'https://example.com/' },
    ])

    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.blobUrl).toBe('blob:chrome-extension://ext/zip-1')
    expect(res.failed.map((f) => [f.item.filename, f.error])).toEqual([
      ['403.png', 'forbidden'],
      ['fake.png', 'wrong-type'],
      ['bad.png', 'unsupported-url'],
    ])

    const zipBytes = new Uint8Array(await createdBlobs[0]!.arrayBuffer())
    const entries = readZipEntries(zipBytes)
    expect([...entries.keys()].sort()).toEqual(['Quarterly Export.pdf', 'logo.svg', 'ok.png'])
  })

  it('returns ok: false with remaining count without creating a blob when every item fails', async () => {
    const createSpy = vi.spyOn(URL, 'createObjectURL')
    vi.stubGlobal('fetch', vi.fn(async () => new Response('missing', { status: 404 })))

    const { packZip } = await import('../src/offscreen/offscreen')
    const res = await packZip([
      { url: 'https://example.com/a.png', kind: 'image', filename: 'a.png', pageUrl: 'https://example.com/' },
    ])
    expect(res).toMatchObject({ ok: false, error: 'not-found', remaining: 0 })
    expect(createSpy).not.toHaveBeenCalled()
  })

  it('enforces worker-only sender on onMessage, tracks in-flight packs in remaining, and revokes blobs', async () => {
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    let blobSeq = 0
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:chrome-extension://ext/z-${++blobSeq}`)
    const gate = Promise.withResolvers<Response>()
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        url.endsWith('/slow.png')
          ? gate.promise
          : Promise.resolve(new Response(new Uint8Array([1, 2]), { status: 200, headers: { 'content-type': 'image/png' } })),
      ),
    )

    await import('../src/offscreen/offscreen')
    const [onMessage] = c.runtime.onMessage.listeners

    // Content script (sender.tab set) and malformed messages must be ignored.
    const respondCs = vi.fn()
    onMessage!({ target: 'offscreen', type: 'packZip', items: [] }, { id: 'ext', tab: { id: 1 } }, respondCs)
    onMessage!({ target: 'offscreen', type: 'packZip', items: 'bad' }, { id: 'ext' }, respondCs)
    expect(respondCs).not.toHaveBeenCalled()

    // Pack #1 succeeds; Pack #2 stays in-flight while Pack #1's blob is revoked -> remaining must stay 1.
    const r1 = vi.fn()
    onMessage!(
      { target: 'offscreen', type: 'packZip', id: 'z1', items: [{ url: 'https://example.com/fast.png', kind: 'image', filename: 'fast.png', pageUrl: 'https://example.com/' }] },
      { id: 'ext' },
      r1,
    )
    await flush()
    expect(r1).toHaveBeenCalledWith(expect.objectContaining({ ok: true, blobUrl: 'blob:chrome-extension://ext/z-1' }))

    const r2 = vi.fn()
    onMessage!(
      { target: 'offscreen', type: 'packZip', id: 'z2', items: [{ url: 'https://example.com/slow.png', kind: 'image', filename: 'slow.png', pageUrl: 'https://example.com/' }] },
      { id: 'ext' },
      r2,
    )
    const rev1 = vi.fn()
    onMessage!({ target: 'offscreen', type: 'revokeBlob', url: 'blob:chrome-extension://ext/z-1' }, { id: 'ext' }, rev1)
    expect(revokeSpy).toHaveBeenCalledWith('blob:chrome-extension://ext/z-1')
    expect(rev1).toHaveBeenCalledWith({ remaining: 1 })

    gate.resolve(new Response(new Uint8Array([3, 4]), { status: 200, headers: { 'content-type': 'image/png' } }))
    await flush()
    const rev2 = vi.fn()
    onMessage!({ target: 'offscreen', type: 'revokeBlob', url: 'blob:chrome-extension://ext/z-2' }, { id: 'ext' }, rev2)
    expect(rev2).toHaveBeenCalledWith({ remaining: 0 })
  })

  it('refuses a Content-Length larger than the byte budget before reading the body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('hello', { status: 200, headers: { 'content-type': 'image/png', 'content-length': '5' } })),
    )
    const { packZip } = await import('../src/offscreen/offscreen')
    await expect(packZip([item('a.png')], { maxBytes: 4 })).resolves.toMatchObject({ ok: false, error: 'too-large' })
  })

  it('stops streaming a body that exceeds the byte budget without a Content-Length', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4, 5]), { status: 200, headers: { 'content-type': 'image/png' } })),
    )
    const { packZip } = await import('../src/offscreen/offscreen')
    await expect(packZip([item('a.png')], { maxBytes: 3 })).resolves.toMatchObject({ ok: false, error: 'too-large' })
  })

  it('does not let concurrent bodies exceed the shared byte budget', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { 'content-type': 'image/png' } })),
    )
    const { packZip } = await import('../src/offscreen/offscreen')
    await expect(packZip([item('a.png'), item('b.png')], { maxBytes: 5 })).resolves.toMatchObject({ ok: false, error: 'too-large' })
  })

  it('reads response bodies concurrently, not one after another', async () => {
    // a.png's body only finishes once b.png's body is being read; serialized reads would hang here.
    let bStarted!: () => void
    const gate = new Promise<void>((r) => (bStarted = r))
    const stream = (name: string) =>
      new ReadableStream<Uint8Array>({
        async pull(ctl) {
          if (name === 'a.png') await gate
          else bStarted()
          ctl.enqueue(new Uint8Array([1]))
          ctl.close()
        },
      }, { highWaterMark: 0 }) // pull only when the body is actually read
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(stream(url.split('/').pop()!), { status: 200, headers: { 'content-type': 'image/png' } })))
    const { packZip } = await import('../src/offscreen/offscreen')
    await expect(packZip([item('a.png'), item('b.png')])).resolves.toMatchObject({ ok: true, failed: [] })
  })

  it('reports per-item progress and emits zipProgress messages', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array([1, 2]), { status: 200, headers: { 'content-type': 'image/png' } })),
    )
    await import('../src/offscreen/offscreen')
    const [onMessage] = c.runtime.onMessage.listeners
    const respond = vi.fn()
    onMessage!(
      { target: 'offscreen', type: 'packZip', id: 'zip-progress', items: [item('a.png'), item('b.png'), item('c.png')] },
      { id: 'ext' },
      respond,
    )
    await flush()
    expect(respond).toHaveBeenCalledWith(expect.objectContaining({ ok: true }))
    expect(c.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'zipProgress', id: 'zip-progress', done: 3, total: 3 }),
    )
  })

  it('aborts an in-flight pack when cancelZip arrives', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        }),
      ),
    )
    await import('../src/offscreen/offscreen')
    const [onMessage] = c.runtime.onMessage.listeners
    const respond = vi.fn()
    onMessage!(
      { target: 'offscreen', type: 'packZip', id: 'zip-cancel', items: [item('slow.png')] },
      { id: 'ext' },
      respond,
    )
    await flush()

    const cancel = vi.fn()
    onMessage!({ target: 'offscreen', type: 'cancelZip', id: 'zip-cancel' }, { id: 'ext' }, cancel)
    expect(cancel).toHaveBeenCalledWith({ remaining: 1 })
    await flush()
    expect(respond).toHaveBeenCalledWith(expect.objectContaining({ ok: false, error: 'cancelled' }))
  })

  it('retries with credentials: omit when credentialed fetch throws a TypeError', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:chrome-extension://ext/fallback')
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.credentials === 'include') throw new TypeError('Failed to fetch')
      return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png' } })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { packZip } = await import('../src/offscreen/offscreen')
    const res = await packZip([item('cdn.png')])
    expect(res).toMatchObject({ ok: true, blobUrl: 'blob:chrome-extension://ext/fallback', failed: [] })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ credentials: 'include' })
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ credentials: 'omit' })
  })
})
