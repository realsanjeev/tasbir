import { HISTORY_CAP, getSettings, isMsg, isPageFetch, isZipProgress, type DownloadError, type DownloadRequest, type Job, type Msg, type OffscreenMsg, type OffscreenZipResult, type ZipProgressMsg } from '../shared/types'
import { fetchViaPage } from '../shared/pageFetch'
import { DOC_IN_URL, IMAGE_IN_URL, LINK_EXTS, filenameFromUrl, mapInterrupt, mimeMatches, pickFilename, policyError, sanitizeFilename, serverFilename, sourceUrl } from '../shared/url'

// MV3 workers are suspended at will: the queue lives in storage.session, history in storage.local.
// All read-modify-write goes through a lock so concurrent events can't clobber each other. History has its own:
// saving it is the slowest step of finishing a file, and the next downloads shouldn't wait for it.
function createLock() {
  let lock: Promise<unknown> = Promise.resolve()
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = lock.then(fn)
    lock = run.catch(() => {})
    return run
  }
}
const serial = createLock()
const historySerial = createLock()

/** Finished-but-not-yet-notified counts; the key is removed once the summary is shown. */
interface BatchState {
  done: number
  failed: number
}

const active = (j: Job) => j.state === 'queued' || j.state === 'downloading'
const batchKey = 'batch'

/** Toolbar count of queued + downloading jobs; empty at zero. */
function syncBadge(jobs: Job[]): void {
  const count = jobs.filter(active).length
  const text = count === 0 ? '' : count > 99 ? '99+' : String(count)
  void chrome.action.setBadgeText({ text }).catch(() => {})
}

/** Read, change and store the queue. `fn` returns null or false when it changed nothing: that skips rewriting the whole queue. */
const withJobs = <T>(fn: (jobs: Job[]) => T) =>
  serial(async () => {
    const { jobs = [] } = (await chrome.storage.session.get('jobs')) as { jobs?: Job[] }
    const result = fn(jobs)
    if (result === null || result === false) return result
    await chrome.storage.session.set({ jobs })
    syncBadge(jobs)
    return result
  })

/** Jobs between downloads.download() and its id being persisted; onDeterminingFilename can fire in that gap. */
const starting: Job[] = []
/** ZIP archive jobs currently fetching/packing in the offscreen document (not yet handed to chrome.downloads). */
const packing = new Set<string>()
let offscreenCreating: Promise<void> | null = null
let offscreenClosing: Promise<void> | null = null

/** What Chrome actually downloads for a job; a blob: URL for ZIPs and files fetched through the page. */
const sourceOf = (j: Job) => j.src ?? j.url

/** Bounds each history entry so HISTORY_CAP entries always fit in storage.local. */
const MAX_HISTORY_URL = 4096

function compactForHistory(job: Job): Job {
  let { url, pageUrl } = job
  const { src, ...rest } = job
  if (url.startsWith('blob:') || url.startsWith('zip:')) {
    url = ''
  } else if (url.length > MAX_HISTORY_URL) {
    // Too long to keep: drop it (the popup hides Retry); a data: URL keeps its MIME prefix for the type badge.
    const comma = url.startsWith('data:') ? url.indexOf(',') : -1
    url = comma > 0 ? `${url.slice(0, comma + 1)}omitted` : ''
  }
  if (pageUrl.length > MAX_HISTORY_URL) pageUrl = ''
  return { ...rest, ...(src && !src.startsWith('blob:') ? { src } : {}), url, pageUrl }
}

// Firefox has no offscreen documents, but its background is a page and can host the same document in a frame.
const offscreenFrame = () => document.querySelector('iframe')

async function hasOffscreen(url: string): Promise<boolean> {
  if (!chrome.offscreen) return !!offscreenFrame()
  return (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [url] })).length > 0
}

function createOffscreen(url: string): Promise<void> {
  if (chrome.offscreen) {
    return chrome.offscreen.createDocument({
      url,
      reasons: [chrome.offscreen.Reason.BLOBS],
      justification: 'Bundle bulk downloads into a ZIP Blob URL so Chrome prompts at most once.',
    })
  }
  return new Promise((resolve) => {
    const frame = document.createElement('iframe')
    frame.onload = () => resolve()
    frame.src = url
    document.body.append(frame)
  })
}

async function closeOffscreen(): Promise<void> {
  if (chrome.offscreen) await chrome.offscreen.closeDocument().catch(() => {})
  else offscreenFrame()?.remove()
}

async function ensureOffscreen(): Promise<void> {
  while (offscreenClosing) await offscreenClosing
  if (offscreenCreating) {
    await offscreenCreating
    return
  }
  const url = chrome.runtime.getURL('offscreen.html')
  if (await hasOffscreen(url)) return
  if (!offscreenCreating) {
    offscreenCreating = createOffscreen(url)
      .catch((e: unknown) => {
        if (!(e instanceof Error && /single offscreen/i.test(e.message))) throw e
      })
      .finally(() => {
        offscreenCreating = null
      })
  }
  await offscreenCreating
}

async function maybeCloseOffscreen(remaining: number | undefined): Promise<void> {
  if (remaining !== 0 || packing.size !== 0 || offscreenCreating) return
  if (!offscreenClosing) {
    offscreenClosing = closeOffscreen().finally(() => {
      offscreenClosing = null
    })
  }
  await offscreenClosing
}

async function sendPackZip(jobId: string, items: DownloadRequest[]): Promise<OffscreenZipResult | undefined> {
  const msg: OffscreenMsg = { target: 'offscreen', type: 'packZip', id: jobId, items }
  try {
    return (await chrome.runtime.sendMessage(msg)) as OffscreenZipResult | undefined
  } catch (e) {
    // Only retry when the offscreen document closed before handling the message, not on a mid-pack crash.
    const text = e instanceof Error ? e.message : String(e)
    if (!/receiving end does not exist/i.test(text)) throw e
    await ensureOffscreen()
    if (!(await withJobs((jobs) => jobs.some((j) => j.id === jobId)))) {
      return { ok: false, failed: [], error: 'cancelled', remaining: 0 }
    }
    return (await chrome.runtime.sendMessage(msg)) as OffscreenZipResult | undefined
  }
}

async function releaseBlob(url: string): Promise<void> {
  if (!url.startsWith('blob:')) return
  try {
    const res = (await chrome.runtime.sendMessage({ target: 'offscreen', type: 'revokeBlob', url } satisfies OffscreenMsg)) as { remaining?: number } | undefined
    await maybeCloseOffscreen(res?.remaining)
  } catch {
    /* offscreen document already closed */
  }
}

async function updateZipProgress(msg: ZipProgressMsg): Promise<void> {
  await withJobs((jobs) => {
    const job = jobs.find((j) => j.id === msg.id)
    if (job && job.url.startsWith('zip:')) {
      job.zipProgress = { done: msg.done, total: msg.total }
    }
  })
}

/** Map a chrome.downloads.download rejection onto the error taxonomy instead of blaming every failure on the URL. */
function mapStartError(e: unknown): DownloadError {
  const message = e instanceof Error ? e.message : String(e)
  if (/invalid url|unsupported|not allowed|scheme/i.test(message)) return 'unsupported-url'
  if (/file_|disk|no space|permission|quota|filename/i.test(message)) return 'disk'
  if (/network|offline|connection|internet/i.test(message)) return 'network'
  return 'unknown'
}

/** Cancel a queued, downloading, or packing job; the history entry is marked cancelled. */
export async function cancelJob(id: string): Promise<boolean> {
  const job = await withJobs((jobs) => {
    const index = jobs.findIndex((j) => j.id === id)
    if (index < 0) return null
    const [removed] = jobs.splice(index, 1)
    return removed ?? null
  })
  if (!job) return false

  if (job.url.startsWith('zip:')) {
    packing.delete(job.id)
    try {
      const res = (await chrome.runtime.sendMessage({ target: 'offscreen', type: 'cancelZip', id: job.id } satisfies OffscreenMsg)) as { remaining?: number } | undefined
      await maybeCloseOffscreen(res?.remaining)
    } catch {
      /* offscreen document already closed */
    }
  } else if (job.downloadId !== undefined) {
    await chrome.downloads.cancel(job.downloadId).catch(() => {})
  }
  await releaseBlob(sourceOf(job))

  await finishMany([{ ...job, state: 'failed', error: 'cancelled' }])
  await pump()
  return true
}

/** Cancel every job currently in the session queue. */
export async function cancelAll(): Promise<boolean> {
  const ids = await withJobs((jobs) => jobs.map((j) => j.id))
  for (const id of ids) await cancelJob(id)
  return true
}

async function createZipJob(items: DownloadRequest[], archiveName: string): Promise<Job | null> {
  const pageUrl = items[0]?.pageUrl ?? ''
  const clean = sanitizeFilename(archiveName).replace(/\.zip$/i, '') || 'downloads'
  return withJobs((jobs) => {
    if (jobs.some((j) => j.url.startsWith('zip:') && j.pageUrl === pageUrl && packing.has(j.id))) return null
    const job: Job = {
      id: crypto.randomUUID(),
      url: `zip:${crypto.randomUUID()}`,
      kind: 'document',
      filename: `${clean}.zip`,
      pageUrl,
      origin: 'popup',
      state: 'downloading',
      time: Date.now(),
    }
    packing.add(job.id)
    jobs.push(job)
    return job
  })
}

async function packAndDownloadZip(job: Job, items: DownloadRequest[]): Promise<void> {
  let blobUrl = ''
  let failedRemaining: number | undefined
  try {
    await ensureOffscreen()
    // A cancel may have arrived while the offscreen document was starting.
    if (!(await withJobs((jobs) => jobs.some((j) => j.id === job.id)))) {
      failedRemaining = 0
      return
    }
    const { googleOriginal } = await getSettings()
    const res = await sendPackZip(job.id, items.map((i) => ({ ...i, url: sourceUrl(i.url, googleOriginal) })))
    // A cancelled or too-large pack fails as one job; don't flood history with one row per item.
    const recordItems = !!res && (res.ok || (res.error !== 'too-large' && res.error !== 'cancelled'))
    if (recordItems && res.failed.length) {
      const failedJobs: Job[] = res.failed.map(({ item, error }) => ({
        ...item,
        id: crypto.randomUUID(),
        origin: 'popup',
        state: 'failed',
        error,
        time: Date.now(),
      }))
      await finishMany(failedJobs)
    }
    if (!res || !res.ok) {
      failedRemaining = res?.remaining
      await complete((j) => j.id === job.id, (j) => ({ ...j, state: 'failed', error: res?.error ?? 'unknown' }))
      return
    }
    blobUrl = res.blobUrl
    const liveJob: Job = { ...job, url: blobUrl, bytes: res.size }
    starting.push(liveJob)
    try {
      // A cancel can arrive while packing; the job is then gone and the archive is dropped.
      const alive = await withJobs((jobs) => {
        const j = jobs.find((x) => x.id === job.id)
        if (j) {
          j.url = blobUrl
          j.bytes = res.size
        }
        return !!j
      })
      // Packing is done; release the packing lock before download so onChanged -> releaseBlob can close offscreen cleanly.
      packing.delete(job.id)
      if (!alive) {
        await releaseBlob(blobUrl)
        return
      }
      const { folder } = await getSettings()
      const filename = chooseFilename('', liveJob, 'application/zip', folder)
      const downloadId = await chrome.downloads.download({ url: blobUrl, filename, conflictAction: 'uniquify', saveAs: false })
      await withJobs((jobs) => {
        const j = jobs.find((x) => x.id === job.id)
        if (j) j.downloadId = downloadId
      })
      const [item] = await chrome.downloads.search({ id: downloadId })
      if (!item) {
        const done = await complete((j) => j.id === job.id, (j) => ({ ...j, state: 'failed', error: 'cancelled' }))
        if (done) await releaseBlob(blobUrl)
      }
    } catch (e) {
      console.error('ZIP download start failed:', e)
      await complete((j) => j.id === job.id, (j) => ({ ...j, state: 'failed', error: mapStartError(e) }))
      await releaseBlob(blobUrl)
    } finally {
      const idx = starting.indexOf(liveJob)
      if (idx >= 0) starting.splice(idx, 1)
    }
  } catch (e) {
    console.error('ZIP pack failed:', e)
    await complete((j) => j.id === job.id, (j) => ({ ...j, state: 'failed', error: 'unknown' }))
    if (blobUrl) await releaseBlob(blobUrl)
  } finally {
    packing.delete(job.id)
    if (!blobUrl) await maybeCloseOffscreen(failedRemaining)
  }
}

export async function enqueue(items: DownloadRequest[], origin: Job['origin'], tabId?: number): Promise<void> {
  const rejected: Job[] = []
  const { googleOriginal } = await getSettings()
  await withJobs((jobs) => {
    for (const it of items) {
      // Same URL already in flight for the same requester (popup, or the same tab): skip the duplicate.
      // Another tab still gets its own job, so its in-page button receives updates.
      if (jobs.some((j) => j.url === it.url && j.tabId === tabId)) continue
      const src = sourceUrl(it.url, googleOriginal)
      const job: Job = { ...it, id: crypto.randomUUID(), origin, state: 'queued', time: Date.now(), ...(tabId !== undefined ? { tabId } : {}), ...(src !== it.url ? { src } : {}) }
      const err = policyError(it.url)
      if (err) rejected.push({ ...job, state: 'failed', error: err })
      else jobs.push(job)
    }
  })
  if (rejected.length) await finishMany(rejected)
  await pump()
}

/** Reconcile in-flight jobs left behind if the service worker restarted or missed a download event. */
async function reconcile(): Promise<void> {
  const finished: Job[] = []
  const wrongTypeIds: number[] = []
  const blobsToRelease: string[] = []
  const orphanZips: string[] = []
  let liveBlob = false
  await serial(async () => {
    const { jobs = [] } = (await chrome.storage.session.get('jobs')) as { jobs?: Job[] }
    syncBadge(jobs)
    if (!jobs.some((j) => j.state === 'downloading')) return
    const kept: Job[] = []
    for (const j of jobs) {
      if (j.state !== 'downloading' || starting.some((s) => s.id === j.id) || packing.has(j.id)) {
        kept.push(j)
        continue
      }
      if (j.downloadId === undefined) {
        if (j.url.startsWith('zip:') || j.url.startsWith('blob:')) {
          finished.push({ ...j, state: 'failed', error: 'cancelled' })
          if (j.url.startsWith('blob:')) blobsToRelease.push(j.url)
          else orphanZips.push(j.id)
        } else {
          kept.push({ ...j, state: 'queued' })
        }
        continue
      }
      const [item] = await chrome.downloads.search({ id: j.downloadId })
      if (!item) {
        finished.push({ ...j, state: 'failed', error: 'cancelled' })
        blobsToRelease.push(sourceOf(j))
      } else if (item.state === 'in_progress') {
        kept.push(j)
      } else {
        const done = judgeDownload(j, item.state === 'complete' ? 'complete' : 'interrupted', item)
        finished.push(done)
        if (done.error === 'wrong-type') wrongTypeIds.push(j.downloadId)
        blobsToRelease.push(sourceOf(j))
      }
    }
    await chrome.storage.session.set({ jobs: kept })
    syncBadge(kept)
    liveBlob = kept.some((j) => sourceOf(j).startsWith('blob:'))
  })
  // The worker died mid-pack, but the offscreen page may still be packing (or holding the finished blob).
  if (orphanZips.length) {
    if (!liveBlob) await closeOffscreen() // nothing else needs it: frees everything
    else {
      // ponytail: a pack that already finished keeps its blob until the offscreen page closes; track blob per pack id if that matters.
      for (const id of orphanZips) {
        await chrome.runtime.sendMessage({ target: 'offscreen', type: 'cancelZip', id } satisfies OffscreenMsg).catch(() => {})
      }
    }
  }
  if (finished.length) await finishMany(finished)
  for (const id of wrongTypeIds) await discardWrongType(id)
  for (const url of blobsToRelease) await releaseBlob(url)
  await pump()
}

/** Mark as many queued jobs as there are free slots as downloading; the caller starts them. */
function claimNext(jobs: Job[], limit: number): Job[] {
  // A ZIP still packing (zip: URL) isn't a Chrome download yet, so it doesn't take a slot.
  const free = limit - jobs.filter((j) => j.state === 'downloading' && !j.url.startsWith('zip:')).length
  const picked = jobs.filter((j) => j.state === 'queued').slice(0, Math.max(0, free))
  for (const j of picked) j.state = 'downloading'
  return picked
}

async function pump(): Promise<void> {
  const limit = (await getSettings()).concurrency
  const next = await withJobs((jobs) => {
    const picked = claimNext(jobs, limit)
    return picked.length ? picked : null
  })
  if (next) await Promise.all(next.map(start))
}

/**
 * Firefox can't name a download that has already started (no onDeterminingFilename) and by itself ignores the server's
 * name, so read the response headers first. Failures are left to the download itself, which reports them properly.
 */
async function nameUpFront(job: Job): Promise<string> {
  const url = sourceOf(job)
  let name = ''
  let mime: string | undefined
  try {
    const res = await fetch(url, { credentials: 'include', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(15_000) })
    void res.body?.cancel().catch(() => {})
    if (res.ok) {
      name = serverFilename(res, url)
      mime = res.headers.get('content-type') ?? undefined
    }
  } catch {
    /* use the name from the page */
  }
  return chooseFilename(name, job, mime, (await getSettings()).folder)
}

async function start(job: Job): Promise<void> {
  starting.push(job)
  notify(job)
  try {
    let filename: string | undefined
    if (!chrome.downloads.onDeterminingFilename) {
      // Firefox refuses to download data: URLs.
      if (sourceOf(job).startsWith('data:')) {
        if (!(await startFromData(job, sourceOf(job)))) throw new Error('Could not read the data: URL')
        return
      }
      filename = await nameUpFront(job)
      if (!(await withJobs((jobs) => jobs.some((j) => j.id === job.id)))) return // cancelled meanwhile
    }
    const downloadId = await chrome.downloads.download({ url: sourceOf(job), ...(filename ? { filename } : {}), conflictAction: 'uniquify', saveAs: false })
    await withJobs((jobs) => {
      const j = jobs.find((x) => x.id === job.id)
      if (j) j.downloadId = downloadId
    })
    // The item can already be gone (user erased it immediately); onErased may have fired before the id was stored.
    const [item] = await chrome.downloads.search({ id: downloadId })
    if (!item) {
      await complete((j) => j.id === job.id, (j) => ({ ...j, state: 'failed', error: 'cancelled' }))
      await releaseBlob(sourceOf(job))
    }
  } catch (e) {
    await complete((j) => j.id === job.id, (j) => ({ ...j, state: 'failed', error: mapStartError(e) }))
    await releaseBlob(sourceOf(job))
  } finally {
    const idx = starting.indexOf(job)
    if (idx >= 0) starting.splice(idx, 1)
  }
}

/**
 * Second attempt for a refused download: get the bytes through the open page and save those.
 * False when that didn't work either; true once the job is taken care of (started, or cancelled meanwhile).
 */
async function downloadViaPage(job: Job): Promise<boolean> {
  // A popup opened as a tab has its own tab id, so only the in-page button's id is the page's.
  const data = await fetchViaPage({ ...job, url: sourceOf(job) }, { tabId: job.origin === 'overlay' ? job.tabId : undefined })
  return !!data && mimeMatches(job.kind, /^data:([^;,]*)/.exec(data)?.[1], job.filename) && startFromData(job, data)
}

/** Download a data: URL as a blob:. False when it couldn't be converted; true once started, or cancelled meanwhile. */
async function startFromData(job: Job, data: string): Promise<boolean> {
  packing.add(job.id) // keeps the offscreen document open until it holds the blob
  const src: unknown = await ensureOffscreen()
    .then(() => chrome.runtime.sendMessage({ target: 'offscreen', type: 'toBlob', data } satisfies OffscreenMsg))
    .catch((e) => console.warn('Blob conversion failed', e))
    .finally(() => packing.delete(job.id))
  if (typeof src !== 'string') return false
  const alive = await withJobs((jobs) => {
    const j = jobs.find((x) => x.id === job.id)
    if (j) j.src = src
    return !!j
  })
  if (alive) await start({ ...job, src })
  else await releaseBlob(src)
  return true
}

/** The finished job: done, wrong-type, or the interrupt mapped onto our error taxonomy. */
function judgeDownload(j: Job, state: 'complete' | 'interrupted', item: chrome.downloads.DownloadItem | undefined, fallbackError?: string): Job {
  if (state === 'interrupted') return { ...j, state: 'failed', error: mapInterrupt(item?.error ?? fallbackError, item?.url || j.url) }
  if (!mimeMatches(j.kind, item?.mime, item?.filename || j.filename)) return { ...j, state: 'failed', error: 'wrong-type' }
  const bytes = item?.fileSize && item.fileSize > 0 ? item.fileSize : j.bytes
  return { ...j, state: 'done', ...(bytes && bytes > 0 ? { bytes } : {}) }
}

async function discardWrongType(id: number): Promise<void> {
  await chrome.downloads.removeFile(id).catch((e) => console.warn('removeFile failed', id, e))
  await chrome.downloads.erase({ id }).catch((e) => console.warn('erase failed', id, e))
}

/** Finish the matching job and start the next ones. `decide` can return null to keep the job in the queue, as changed by it. */
async function complete(match: (j: Job) => boolean, decide: (j: Job) => Job | null): Promise<Job | null> {
  const limit = (await getSettings()).concurrency
  // Finishing a job and claiming the next one share one queue write.
  const res = await withJobs((jobs) => {
    const i = jobs.findIndex(match)
    if (i < 0) return null
    const job = decide(jobs[i]!)
    if (!job) return { job, next: [] }
    jobs.splice(i, 1)
    return { job, next: claimNext(jobs, limit) }
  })
  if (!res?.job) return null
  await Promise.all([finishMany([res.job]), ...res.next.map(start)])
  return res.job
}

async function recordBatch(done: Job[]): Promise<void> {
  // Only popup downloads form a batch; the in-page button and its own status are feedback enough.
  const counted = done.filter((j) => j.origin === 'popup' && (j.state === 'done' || (j.state === 'failed' && j.error !== 'cancelled')))
  if (!counted.length) return
  await serial(async () => {
    const { batch = { done: 0, failed: 0 } } = (await chrome.storage.session.get(batchKey)) as { batch?: BatchState }
    for (const j of counted) {
      if (j.state === 'done') batch.done++
      else batch.failed++
    }
    await chrome.storage.session.set({ [batchKey]: batch })
  })
}

/** One summary notification per batch, once the queue is idle; skipped if disabled or the popup is open. */
async function maybeNotifyBatch(): Promise<void> {
  const batch = await serial(async () => {
    const { batch, jobs = [] } = (await chrome.storage.session.get([batchKey, 'jobs'])) as { batch?: BatchState; jobs?: Job[] }
    if (!batch || finishing || jobs.some(active)) return null
    await chrome.storage.session.remove(batchKey)
    return batch
  })
  // A single file (e.g. from the context menu) doesn't warrant an OS notification.
  if (!batch || batch.done + batch.failed < 2 || !(await getSettings()).notify) return
  const popup = await chrome.runtime.getContexts({ contextTypes: ['POPUP' as chrome.runtime.ContextType] }).catch(() => [])
  if (popup.length) return

  const total = batch.done + batch.failed
  await chrome.notifications.create({
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon128.png'),
    title: batch.failed ? 'Tasbir finished with errors' : 'Tasbir finished',
    message: `${batch.done} of ${total} saved${batch.failed ? `, ${batch.failed} failed` : ''}.`,
    priority: batch.failed ? 2 : 0,
  }).catch(() => {}) // OS notifications unavailable
}

/** Drop failures that a newer entry for the same URL supersedes (e.g. a retry). Expects newest first. */
function dropSuperseded(history: Job[]): Job[] {
  const seen = new Set<string>()
  return history.filter((j) => {
    // compactForHistory blanks or truncates some URLs; those no longer identify a file.
    if (!j.url || j.url.endsWith(',omitted')) return true
    if (j.state === 'failed' && seen.has(j.url)) return false
    seen.add(j.url)
    return true
  })
}

/** finishMany() calls not yet counted in the batch; the last one sends the summary. */
let finishing = 0

async function finishMany(done: Job[]): Promise<void> {
  finishing++
  try {
    const entries = done.map(compactForHistory).toReversed()
    await historySerial(async () => {
      const { history = [] } = (await chrome.storage.local.get('history')) as { history?: Job[] }
      await chrome.storage.local.set({ history: dropSuperseded([...entries, ...history]).slice(0, HISTORY_CAP) })
    })
    await recordBatch(done)
  } finally {
    finishing--
  }
  for (const j of done) notify(j)
  await maybeNotifyBatch()
}

function notify(job: Job): void {
  if (job.origin !== 'overlay' || job.tabId === undefined) return
  const msg: Msg = { type: 'jobUpdate', url: job.url, state: job.state, ...(job.error ? { error: job.error } : {}) }
  chrome.tabs.sendMessage(job.tabId, msg).catch(() => {}) // tab may be gone
}

export async function onChanged(delta: chrome.downloads.DownloadDelta): Promise<void> {
  const state = delta.state?.current
  if (state !== 'complete' && state !== 'interrupted') return
  const [item] = await chrome.downloads.search({ id: delta.id })
  // Fallback match by URL covers a download finishing before its id was stored.
  const ours = (j: Job) => j.downloadId === delta.id || (j.downloadId === undefined && j.state === 'downloading' && sourceOf(j) === item?.url)
  // MIME is judged on completion, not at filename time: cancelling early raced Chrome's own HTTP-error
  // interrupt (error pages are text/*) and hid the real 403/404.
  // shortcut: a wrong-type body downloads fully before deletion; fine for login/error pages, revisit if big ones show up.
  const judge = (j: Job) => judgeDownload({ ...j, downloadId: j.downloadId ?? delta.id }, state, item, delta.error?.current)
  // Refused (403, or a web page instead of the file): often hotlink protection, so try once more through the page.
  // Expired signed links are not retried.
  // ponytail: each file is refused once first; remember refusing hosts if that round trip ever matters.
  const refused: { job: Job; judged: Job }[] = []
  const job = await complete(ours, (j) => {
    const judged = judge(j)
    // A blob: is already the second attempt, or a ZIP.
    if (sourceOf(j).startsWith('blob:') || (judged.error !== 'forbidden' && judged.error !== 'wrong-type')) return judged
    delete j.downloadId
    refused.push({ job: { ...j }, judged })
    return null
  })
  for (const r of refused) {
    if (r.judged.error === 'wrong-type') await discardWrongType(delta.id)
    if (await downloadViaPage(r.job)) await chrome.downloads.erase({ id: delta.id }).catch(() => {}) // drop the refused attempt from Chrome's list
    else await complete((j) => j.id === r.job.id, () => r.judged)
  }
  if (job?.error === 'wrong-type') await discardWrongType(delta.id)
  if (job) await releaseBlob(sourceOf(job))
}

/**
 * The user erased a download (or the extension removed one). If it was still tracked, finish it as
 * cancelled so the queue does not keep a dead job forever.
 */
export async function onErased(id: number): Promise<void> {
  const job = await withJobs((jobs) => {
    const index = jobs.findIndex((j) => j.downloadId === id)
    if (index < 0) return null
    const [removed] = jobs.splice(index, 1)
    return removed ?? null
  })
  if (!job) return
  await releaseBlob(sourceOf(job))
  await finishMany([{ ...job, state: 'failed', error: 'cancelled' }])
  await pump()
}

async function openSaver(tab?: chrome.tabs.Tab): Promise<void> {
  try {
    await chrome.action.openPopup(tab?.windowId !== undefined ? { windowId: tab.windowId } : undefined)
    return
  } catch {
    /* openPopup can refuse (no focused window); fall back to a popup tab */
  }
  try {
    const query = tab?.id !== undefined ? `?tab=${tab.id}` : ''
    await chrome.tabs.create({ url: chrome.runtime.getURL(`popup.html${query}`) })
  } catch {
    /* ignore */
  }
}

/** Handle the three context-menu items; exported for tests. */
export async function onMenuClick(info: chrome.contextMenus.OnClickData, tab?: chrome.tabs.Tab): Promise<void> {
  if (info.menuItemId === 'open-saver') {
    await openSaver(tab)
    return
  }
  if (info.menuItemId !== 'download-image' && info.menuItemId !== 'download-link') return
  const raw = info.menuItemId === 'download-image' ? info.srcUrl : info.linkUrl
  if (!raw) return
  const isImage = info.menuItemId === 'download-image' || IMAGE_IN_URL.test(raw)
  const isDocument = !isImage && DOC_IN_URL.test(raw)
  const kind = isImage ? 'image' : isDocument ? 'document' : null
  if (!kind) return
  const pageUrl = info.pageUrl || tab?.url || ''
  const filename = filenameFromUrl(raw, kind === 'image' ? 'image' : 'document')
  await enqueue([{ url: raw, kind, filename, pageUrl }], 'popup')
}

function createMenus(): void {
  chrome.contextMenus.create({ id: 'download-image', title: 'Download image with Tasbir', contexts: ['image'] })
  // Only offered on links we can classify; any other link would make the item silently do nothing.
  const linkPatterns = LINK_EXTS.flatMap((e) => [e, e.toUpperCase()]).map((e) => `*://*/*.${e}*`)
  chrome.contextMenus.create({ id: 'download-link', title: 'Download linked resource with Tasbir', contexts: ['link'], targetUrlPatterns: linkPatterns })
  chrome.contextMenus.create({ id: 'open-saver', title: 'Open Tasbir', contexts: ['page'] })
}

/** Remove and recreate the item menus (install/update/startup). */
const installMenus = () => chrome.contextMenus.removeAll(createMenus)

export function chooseFilename(chromeName: string, job: Job, mime: string | undefined, folder: string): string {
  // Chrome gives blob: URLs a random UUID filename; always use our chosen archive name instead.
  return pickFilename(sourceOf(job).startsWith('blob:') ? '' : chromeName, job.filename, mime, folder)
}

/** Name our downloads; Chrome has already parsed Content-Disposition into item.filename. */
export function onDeterminingFilename(item: chrome.downloads.DownloadItem, suggest: (s?: chrome.downloads.FilenameSuggestion) => void): true {
  // Capture any in-flight start synchronously before awaiting storage so start()'s finally cannot race past us.
  const pending = starting.find((j) => sourceOf(j) === item.url)
  void (async () => {
    try {
      const { jobs = [] } = (await chrome.storage.session.get('jobs')) as { jobs?: Job[] }
      const job = jobs.find((j) => j.downloadId === item.id) ?? pending ?? starting.find((j) => sourceOf(j) === item.url)
      if (!job) return suggest() // not ours: Chrome's default
      const { folder } = await getSettings()
      suggest({ filename: chooseFilename(item.filename, job, item.mime, folder), conflictAction: 'uniquify' })
    } catch {
      suggest()
    }
  })()
  return true
}

// A worker restart may leave queued or orphaned downloading jobs behind; reconcile and resume them.
void reconcile()

/** True for extension pages (popup / E2E popup tab) and worker-only contexts; false for web content scripts. */
function isExtensionPage(sender: chrome.runtime.MessageSender): boolean {
  return sender.url ? sender.url.startsWith(chrome.runtime.getURL('')) : sender.tab === undefined
}

// Listeners registered synchronously at top level so they fire after a cold start.
chrome.runtime.onMessage.addListener((msg: unknown, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return
  if (isZipProgress(msg) && sender.url === chrome.runtime.getURL('offscreen.html')) {
    void updateZipProgress(msg)
    return
  }
  if (isPageFetch(msg) && sender.url === chrome.runtime.getURL('offscreen.html')) {
    void fetchViaPage(msg.item).then(respond)
    return true
  }
  if (!isMsg(msg)) return
  if (msg.type === 'getShortcut') {
    chrome.commands.getAll().then(
      (cs) => respond(cs.find((x) => x.name === 'download-image')?.shortcut ?? ''),
      () => respond(''),
    )
    return true
  }
  if (msg.type === 'cancel') {
    if (!isExtensionPage(sender)) return
    cancelJob(msg.id).then((ok) => respond(ok), () => respond(false))
    return true
  }
  if (msg.type === 'cancelAll') {
    if (!isExtensionPage(sender)) return
    cancelAll().then((ok) => respond(ok), () => respond(false))
    return true
  }
  if (msg.type === 'clearHistory') {
    if (!isExtensionPage(sender)) return
    historySerial(() => chrome.storage.local.set({ history: [] })).then(() => respond(true), () => respond(false))
    return true
  }
  if (msg.type === 'downloadZip') {
    if (!isExtensionPage(sender)) return
    createZipJob(msg.items, msg.archiveName).then(
      (job) => {
        respond(job?.id ?? true) // true: a ZIP for this page is already packing
        if (job) void packAndDownloadZip(job, msg.items)
      },
      () => respond(false),
    )
    return true
  }
  if (msg.type !== 'download') return
  enqueue(msg.items, msg.origin, sender.tab?.id).then(() => respond(true), () => respond(false))
  return true
})
void chrome.action.setBadgeBackgroundColor({ color: '#2563eb' }).catch(() => {})
chrome.contextMenus.onClicked.addListener((info, tab) => void onMenuClick(info, tab))
chrome.notifications.onClicked.addListener(() => void openSaver())
chrome.runtime.onInstalled.addListener((details) => {
  installMenus()
  if (details.reason === 'install') {
    void chrome.tabs.create({ url: chrome.runtime.getURL('welcome.html') }).catch(() => {})
  }
})
chrome.runtime.onStartup.addListener(() => installMenus())
// Content scripts don't listen to storage.local themselves (see content/index.ts).
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.sites) return
  void chrome.tabs.query({}).then((tabs) => {
    for (const { id } of tabs) {
      if (id !== undefined) chrome.tabs.sendMessage(id, { type: 'sitesChanged' } satisfies Msg).catch(() => {}) // no content script there
    }
  })
})
chrome.downloads.onChanged.addListener((d) => void onChanged(d))
chrome.downloads.onErased.addListener((id) => void onErased(id))
chrome.downloads.onDeterminingFilename?.addListener(onDeterminingFilename)
chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== 'download-image' || tab?.id === undefined) return
  const tabId = tab.id
  // Re-inject for pages opened before install (the script guards against running twice).
  chrome.scripting
    .executeScript({ target: { tabId }, files: ['content.js'] })
    .then(() => chrome.tabs.sendMessage(tabId, { type: 'downloadFocused' } satisfies Msg))
    .catch((e) => console.warn('download-image command failed', e)) // e.g. chrome:// pages can't be scripted
})
