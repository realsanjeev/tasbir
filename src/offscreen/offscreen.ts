import type { DownloadError, DownloadRequest, OffscreenMsg, OffscreenZipResult } from '../shared/types'
import { filenameFromUrl, mapHttpStatus, mimeMatches, parseContentDisposition, pickFilename, policyError } from '../shared/url'
import { buildZip, uniquifyZipName, type ZipEntry } from '../shared/zip'

const FETCH_CONCURRENCY = 6
const FETCH_TIMEOUT_MS = 30_000

const activeBlobs = new Set<string>()
let inFlight = 0

type ItemOutcome =
  | { ok: true; name: string; data: Uint8Array<ArrayBuffer> }
  | { ok: false; item: DownloadRequest; error: DownloadError }

async function fetchOne(item: DownloadRequest): Promise<ItemOutcome> {
  const err = policyError(item.url)
  if (err) return { ok: false, item, error: err }
  try {
    const res = await fetch(item.url, {
      credentials: 'include',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    if (!res.ok) return { ok: false, item, error: mapHttpStatus(res.status, item.url) }
    const mime = res.headers.get('content-type') ?? undefined
    const cdName = parseContentDisposition(res.headers.get('content-disposition')) ?? ''
    const redirectedName = !cdName && res.url && res.url !== item.url ? filenameFromUrl(res.url, '') : ''
    const chosen = pickFilename(cdName || redirectedName, item.filename, mime)
    if (!mimeMatches(item.kind, mime, chosen) && !(res.url && mimeMatches(item.kind, mime, res.url))) {
      return { ok: false, item, error: 'wrong-type' }
    }
    const data = new Uint8Array(await res.arrayBuffer())
    return { ok: true, name: chosen, data }
  } catch (e) {
    const error: DownloadError = e instanceof DOMException && e.name === 'TimeoutError' ? 'timeout' : 'network'
    return { ok: false, item, error }
  }
}

export async function packZip(items: DownloadRequest[]): Promise<OffscreenZipResult> {
  inFlight++
  try {
    const results: (ItemOutcome | undefined)[] = Array.from({ length: items.length })
    let next = 0
    const worker = async () => {
      while (next < items.length) {
        const idx = next++
        results[idx] = await fetchOne(items[idx]!)
      }
    }
    const workers = Math.min(FETCH_CONCURRENCY, items.length)
    await Promise.all(Array.from({ length: workers }, worker))

    const used = new Set<string>()
    const entries: ZipEntry[] = []
    const failed: { item: DownloadRequest; error: DownloadError }[] = []

    for (const r of results) {
      if (!r) continue
      if (r.ok) entries.push({ name: uniquifyZipName(used, r.name), data: r.data })
      else failed.push({ item: r.item, error: r.error })
    }

    if (!entries.length) {
      return { ok: false, failed, error: failed[0]?.error ?? 'unknown', remaining: activeBlobs.size + inFlight - 1 }
    }

    const { parts, size } = buildZip(entries)
    const blobUrl = URL.createObjectURL(new Blob(parts, { type: 'application/zip' }))
    activeBlobs.add(blobUrl)
    return { ok: true, blobUrl, size, failed }
  } finally {
    inFlight--
  }
}

function isOffscreenMsg(m: unknown): m is OffscreenMsg {
  const x = m as OffscreenMsg
  if (typeof x !== 'object' || x === null || x.target !== 'offscreen') return false
  if (x.type === 'revokeBlob') return typeof x.url === 'string'
  if (x.type === 'packZip') return Array.isArray(x.items)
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
  packZip(msg.items).then(respond, () =>
    respond({ ok: false, failed: [], error: 'unknown', remaining: activeBlobs.size + inFlight } satisfies OffscreenZipResult),
  )
  return true
})
