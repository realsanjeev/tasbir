import {
  MAX_ZIP_BYTES,
  type DownloadError,
  type DownloadRequest,
  type OffscreenMsg,
  type OffscreenZipResult,
  type PageFetchMsg,
  type ZipProgressMsg,
} from '../shared/types'
import { mapHttpStatus, mimeMatches, pickFilename, policyError, serverFilename } from '../shared/url'
import { buildZip, crc32, uniquifyZipName, ZIP_TOO_LARGE, type ZipEntry } from '../shared/zip'

const FETCH_CONCURRENCY = 6
const FETCH_TIMEOUT_MS = 5 * 60_000
const TOO_LARGE = new Error('too-large')

const activeBlobs = new Set<string>()
const packAborts = new Map<string, AbortController>()
let inFlight = 0

interface PackZipOptions {
  id?: string
  maxBytes?: number
  onProgress?: (done: number, total: number) => void
}

interface PackContext {
  signal: AbortSignal
  maxBytes: number
  /** Bytes read so far across all workers; checked per chunk, so the cap holds without serializing reads. */
  bytes: number
}

type ItemOutcome =
  | ({ ok: true } & ZipEntry)
  | { ok: false; item: DownloadRequest; error: DownloadError }

/** Read a response body against the shared archive budget; never buffers past the cap. The checksum is computed on the way. */
async function readBody(res: Response, ctx: PackContext): Promise<Pick<ZipEntry, 'data' | 'crc'>> {
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let size = 0
  let crc = 0
  const take = (chunk: Uint8Array<ArrayBuffer>) => {
    size += chunk.byteLength
    ctx.bytes += chunk.byteLength
    if (ctx.bytes > ctx.maxBytes) throw TOO_LARGE
    crc = crc32(chunk, crc)
    chunks.push(chunk)
  }
  const reader = res.body?.getReader()
  try {
    if (!reader) take(new Uint8Array(await res.arrayBuffer()))
    else {
      for (let r = await reader.read(); !r.done; r = await reader.read()) take(r.value as Uint8Array<ArrayBuffer>)
    }
  } catch (e) {
    ctx.bytes -= size // a failed item frees its share of the budget
    await reader?.cancel().catch(() => {})
    throw e
  }
  return { data: new Blob(chunks), crc } // the browser stores Blobs outside this page's memory, on disk if need be
}

async function fetchOne(item: DownloadRequest, ctx: PackContext): Promise<ItemOutcome> {
  const err = policyError(item.url)
  if (err) return { ok: false, item, error: err }
  if (ctx.signal.aborted) return { ok: false, item, error: 'cancelled' }
  try {
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)])
    let res: Response
    try {
      res = await fetch(item.url, { credentials: 'include', referrerPolicy: 'no-referrer', signal })
    } catch (e) {
      if (ctx.signal.aborted || e instanceof DOMException) throw e
      // Retry without credentials: succeeds on public CORS CDNs even when host permissions are restricted.
      res = await fetch(item.url, { credentials: 'omit', referrerPolicy: 'no-referrer', signal })
    }
    // Refused, or a web page instead of the file: often hotlink protection, so ask the open page to fetch it.
    if (res.ok ? /^text\/html/i.test(res.headers.get('content-type') ?? '') : mapHttpStatus(res.status, item.url) === 'forbidden') {
      const data: unknown = await chrome.runtime.sendMessage({ type: 'pageFetch', item } satisfies PageFetchMsg).catch(() => null)
      if (typeof data === 'string') {
        void res.body?.cancel().catch(() => {})
        res = await fetch(data, { signal })
      }
    }
    if (!res.ok) return { ok: false, item, error: mapHttpStatus(res.status, item.url) }
    const mime = res.headers.get('content-type') ?? undefined
    const chosen = pickFilename(serverFilename(res, item.url), item.filename, mime)
    if (!mimeMatches(item.kind, mime, chosen) && !(res.url && mimeMatches(item.kind, mime, res.url))) {
      return { ok: false, item, error: 'wrong-type' }
    }
    const length = Number(res.headers.get('content-length'))
    if (Number.isFinite(length) && length > 0 && ctx.bytes + length > ctx.maxBytes) throw TOO_LARGE
    return { ok: true, name: chosen, ...(await readBody(res, ctx)) }
  } catch (e) {
    if (e === TOO_LARGE) return { ok: false, item, error: 'too-large' }
    if (ctx.signal.aborted) return { ok: false, item, error: 'cancelled' }
    // A combined abort signal can surface the timeout leg as AbortError too.
    if (e instanceof DOMException && (e.name === 'TimeoutError' || e.name === 'AbortError')) return { ok: false, item, error: 'timeout' }
    return { ok: false, item, error: 'network' }
  }
}

/**
 * Fetch and pack a ZIP in the offscreen document. The archive is capped by total bytes (file count is capped by isMsg);
 * progress is reported per item; `cancelZip` aborts the shared controller.
 */
export async function packZip(items: DownloadRequest[], options: PackZipOptions = {}): Promise<OffscreenZipResult> {
  const maxBytes = options.maxBytes ?? MAX_ZIP_BYTES

  const controller = new AbortController()
  if (options.id) {
    packAborts.get(options.id)?.abort()
    packAborts.set(options.id, controller)
  }
  const ctx: PackContext = { signal: controller.signal, maxBytes, bytes: 0 }
  const remaining = () => activeBlobs.size + inFlight - 1
  const failed: { item: DownloadRequest; error: DownloadError }[] = []

  inFlight++
  try {
    const results: (ItemOutcome | undefined)[] = Array.from({ length: items.length })
    let next = 0
    let done = 0
    let tooLarge = false
    const worker = async () => {
      while (!controller.signal.aborted) {
        const idx = next++
        if (idx >= items.length) return
        const outcome = await fetchOne(items[idx]!, ctx)
        results[idx] = outcome
        done++
        options.onProgress?.(done, items.length)
        if (!outcome.ok && outcome.error === 'too-large') {
          tooLarge = true
          controller.abort()
          return
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(FETCH_CONCURRENCY, items.length) }, worker))

    const used = new Set<string>()
    const entries: ZipEntry[] = []
    for (const r of results) {
      if (!r) continue
      if (r.ok) entries.push({ name: uniquifyZipName(used, r.name), data: r.data, crc: r.crc })
      else failed.push({ item: r.item, error: r.error })
    }

    if (tooLarge) return { ok: false, failed, error: 'too-large', remaining: remaining() }
    if (controller.signal.aborted) return { ok: false, failed, error: 'cancelled', remaining: remaining() }
    if (!entries.length) return { ok: false, failed, error: failed[0]?.error ?? 'unknown', remaining: remaining() }

    const { parts, size } = buildZip(entries)
    const blobUrl = URL.createObjectURL(new Blob(parts, { type: 'application/zip' }))
    activeBlobs.add(blobUrl)
    return { ok: true, blobUrl, size, failed }
  } catch (e) {
    const error: DownloadError = e instanceof Error && e.message === ZIP_TOO_LARGE
      ? 'too-large'
      : controller.signal.aborted ? 'cancelled' : 'unknown'
    return { ok: false, failed, error, remaining: remaining() }
  } finally {
    if (options.id) packAborts.delete(options.id)
    inFlight--
  }
}

function isOffscreenMsg(m: unknown): m is OffscreenMsg {
  const x = m as OffscreenMsg
  if (typeof x !== 'object' || x === null || x.target !== 'offscreen') return false
  if (x.type === 'revokeBlob') return typeof x.url === 'string'
  if (x.type === 'toBlob') return typeof x.data === 'string' && x.data.startsWith('data:')
  if (x.type === 'cancelZip') return typeof x.id === 'string' && x.id.length > 0
  if (x.type === 'packZip') return typeof x.id === 'string' && x.id.length > 0 && Array.isArray(x.items)
  return false
}

chrome.runtime.onMessage.addListener((msg: unknown, sender, respond) => {
  // Only the service worker (no sender.tab) may invoke the offscreen packer.
  if (sender.id !== chrome.runtime.id || sender.tab !== undefined || !isOffscreenMsg(msg)) return
  if (msg.type === 'revokeBlob') {
    URL.revokeObjectURL(msg.url)
    activeBlobs.delete(msg.url)
    respond({ remaining: activeBlobs.size + inFlight })
    return
  }
  if (msg.type === 'toBlob') {
    inFlight++
    fetch(msg.data).then((r) => r.blob()).then((blob) => {
      const url = URL.createObjectURL(blob)
      activeBlobs.add(url)
      return url
    }).catch(() => null).then((url) => {
      inFlight--
      respond(url)
    })
    return true
  }
  if (msg.type === 'cancelZip') {
    packAborts.get(msg.id)?.abort()
    respond({ remaining: activeBlobs.size + inFlight })
    return
  }
  const id = msg.id
  packZip(msg.items, {
    id,
    onProgress: (done, total) => {
      void chrome.runtime.sendMessage({ type: 'zipProgress', id, done, total } satisfies ZipProgressMsg).catch(() => {})
    },
  }).then(respond, () =>
    respond({ ok: false, failed: [], error: 'unknown', remaining: activeBlobs.size + inFlight } satisfies OffscreenZipResult),
  )
  return true
})

// In Firefox this document is a frame of the background page, which is suspended after 30 s without events, however busy
// the frame is. The worker removes the frame once no work or blob is left, which ends this too.
if (window !== top) setInterval(() => void chrome.runtime.sendMessage({ type: 'keepalive' }).catch(() => {}), 5000)
