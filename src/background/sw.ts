import { CONCURRENCY, HISTORY_CAP, getSettings, isMsg, type DownloadRequest, type Job, type Msg } from '../shared/types'
import { ensureExt, mapInterrupt, mimeMatches, policyError, sanitizeFilename, sanitizeFolder } from '../shared/url'

// MV3 workers are suspended at will: the queue lives in storage.session, history in storage.local.
// All read-modify-write of either goes through `serial` so concurrent events can't clobber each other.
let lock: Promise<unknown> = Promise.resolve()
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = lock.then(fn)
  lock = run.catch(() => {})
  return run
}

const withJobs = <T>(fn: (jobs: Job[]) => T) =>
  serial(async () => {
    const { jobs = [] } = (await chrome.storage.session.get('jobs')) as { jobs?: Job[] }
    const result = fn(jobs)
    await chrome.storage.session.set({ jobs })
    return result
  })

/** Jobs between downloads.download() and its id being persisted; onDeterminingFilename can fire in that gap. */
const starting: Job[] = []

/** Bounds each history entry so HISTORY_CAP entries always fit in storage.local. */
const MAX_HISTORY_URL = 4096

function compactForHistory(job: Job): Job {
  let { url, pageUrl } = job
  if (url.length > MAX_HISTORY_URL) {
    // Too long to keep: drop it (the popup hides Retry); a data: URL keeps its MIME prefix for the type badge.
    const comma = url.startsWith('data:') ? url.indexOf(',') : -1
    url = comma > 0 ? `${url.slice(0, comma + 1)}omitted` : ''
  }
  if (pageUrl.length > MAX_HISTORY_URL) pageUrl = ''
  return { ...job, url, pageUrl }
}

export async function enqueue(items: DownloadRequest[], origin: Job['origin'], tabId?: number): Promise<void> {
  const rejected: Job[] = []
  await withJobs((jobs) => {
    for (const it of items) {
      // Same URL already in flight for the same requester (popup, or the same tab): skip the duplicate.
      // Another tab still gets its own job, so its in-page button receives updates.
      if (jobs.some((j) => j.url === it.url && j.tabId === tabId)) continue
      const job: Job = { ...it, id: crypto.randomUUID(), origin, state: 'queued', time: Date.now(), ...(tabId !== undefined ? { tabId } : {}) }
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
  await serial(async () => {
    const { jobs = [] } = (await chrome.storage.session.get('jobs')) as { jobs?: Job[] }
    if (!jobs.some((j) => j.state === 'downloading')) return
    const kept: Job[] = []
    for (const j of jobs) {
      if (j.state !== 'downloading' || starting.some((s) => s.id === j.id)) {
        kept.push(j)
        continue
      }
      if (j.downloadId === undefined) {
        kept.push({ ...j, state: 'queued' })
        continue
      }
      const [item] = await chrome.downloads.search({ id: j.downloadId })
      if (!item) {
        finished.push({ ...j, state: 'failed', error: 'cancelled' })
      } else if (item.state === 'in_progress') {
        kept.push(j)
      } else {
        const done = judgeDownload(j, item.state === 'complete' ? 'complete' : 'interrupted', item)
        finished.push(done)
        if (done.error === 'wrong-type') wrongTypeIds.push(j.downloadId)
      }
    }
    await chrome.storage.session.set({ jobs: kept })
  })
  if (finished.length) await finishMany(finished)
  for (const id of wrongTypeIds) await discardWrongType(id)
  await pump()
}

async function pump(): Promise<void> {
  const next = await withJobs((jobs) => {
    const free = CONCURRENCY - jobs.filter((j) => j.state === 'downloading').length
    const picked = jobs.filter((j) => j.state === 'queued').slice(0, Math.max(0, free))
    for (const j of picked) j.state = 'downloading'
    return picked
  })
  await Promise.all(next.map(start))
}

async function start(job: Job): Promise<void> {
  starting.push(job)
  notify(job)
  try {
    const downloadId = await chrome.downloads.download({ url: job.url, conflictAction: 'uniquify', saveAs: false })
    await withJobs((jobs) => {
      const j = jobs.find((x) => x.id === job.id)
      if (j) j.downloadId = downloadId
    })
  } catch {
    await complete((j) => j.id === job.id, (j) => ({ ...j, state: 'failed', error: 'unsupported-url' }))
  } finally {
    const idx = starting.indexOf(job)
    if (idx >= 0) starting.splice(idx, 1)
  }
}

/** The finished job: done, wrong-type, or the interrupt mapped onto our error taxonomy. */
function judgeDownload(j: Job, state: 'complete' | 'interrupted', item: chrome.downloads.DownloadItem | undefined, fallbackError?: string): Job {
  if (state === 'interrupted') return { ...j, state: 'failed', error: mapInterrupt(item?.error ?? fallbackError, item?.url || j.url) }
  if (!mimeMatches(j.kind, item?.mime, item?.filename || j.filename)) return { ...j, state: 'failed', error: 'wrong-type' }
  return { ...j, state: 'done', ...(item?.fileSize && item.fileSize > 0 ? { bytes: item.fileSize } : {}) }
}

async function discardWrongType(id: number): Promise<void> {
  await chrome.downloads.removeFile(id).catch((e) => console.warn('removeFile failed', id, e))
  await chrome.downloads.erase({ id }).catch((e) => console.warn('erase failed', id, e))
}

async function complete(match: (j: Job) => boolean, decide: (j: Job) => Job): Promise<Job | null> {
  const job = await withJobs((jobs) => {
    const i = jobs.findIndex(match)
    if (i < 0) return null
    const [j] = jobs.splice(i, 1)
    return decide(j!)
  })
  if (job) {
    await finishMany([job])
    await pump()
  }
  return job
}

async function finishMany(done: Job[]): Promise<void> {
  const entries = done.map(compactForHistory).toReversed()
  await serial(async () => {
    const { history = [] } = (await chrome.storage.local.get('history')) as { history?: Job[] }
    await chrome.storage.local.set({ history: [...entries, ...history].slice(0, HISTORY_CAP) })
  })
  for (const j of done) notify(j)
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
  const ours = (j: Job) => j.downloadId === delta.id || (j.downloadId === undefined && j.state === 'downloading' && j.url === item?.url)
  // MIME is judged on completion, not at filename time: cancelling early raced Chrome's own HTTP-error
  // interrupt (error pages are text/*) and hid the real 403/404.
  // shortcut: a wrong-type body downloads fully before deletion; fine for login/error pages, revisit if big ones show up.
  const job = await complete(ours, (j) => judgeDownload({ ...j, downloadId: j.downloadId ?? delta.id }, state, item, delta.error?.current))
  if (job?.error === 'wrong-type') await discardWrongType(delta.id)
}

/** Chrome's own name, or a bare page number: use ours. */
const GENERIC = /^(\d+|(download|image|file|index|unnamed|untitled)?)(\.\w+)?$/i

export function chooseFilename(chromeName: string, job: Job, mime: string | undefined, folder: string): string {
  const base = chromeName.split(/[/\\]/).pop() ?? ''
  const name = ensureExt(sanitizeFilename(GENERIC.test(base) ? job.filename : base) || 'download', mime)
  const dir = sanitizeFolder(folder)
  return dir ? `${dir}/${name}` : name
}

/** Name our downloads; Chrome has already parsed Content-Disposition into item.filename. */
export function onDeterminingFilename(item: chrome.downloads.DownloadItem, suggest: (s?: chrome.downloads.FilenameSuggestion) => void): true {
  // Capture any in-flight start synchronously before awaiting storage so start()'s finally cannot race past us.
  const pending = starting.find((j) => j.url === item.url)
  void (async () => {
    try {
      const { jobs = [] } = (await chrome.storage.session.get('jobs')) as { jobs?: Job[] }
      const job = jobs.find((j) => j.downloadId === item.id) ?? pending ?? starting.find((j) => j.url === item.url)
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

// Listeners registered synchronously at top level so they fire after a cold start.
chrome.runtime.onMessage.addListener((msg: unknown, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !isMsg(msg)) return
  if (msg.type === 'getShortcut') {
    chrome.commands.getAll().then(
      (cs) => respond(cs.find((x) => x.name === 'download-image')?.shortcut ?? ''),
      () => respond(''),
    )
    return true
  }
  if (msg.type === 'clearHistory') {
    serial(() => chrome.storage.local.set({ history: [] })).then(() => respond(true), () => respond(false))
    return true
  }
  if (msg.type !== 'download') return
  enqueue(msg.items, msg.origin, sender.tab?.id).then(() => respond(true), () => respond(false))
  return true
})
chrome.downloads.onChanged.addListener((d) => void onChanged(d))
chrome.downloads.onDeterminingFilename.addListener(onDeterminingFilename)
chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== 'download-image' || tab?.id === undefined) return
  const tabId = tab.id
  // Re-inject for pages opened before install (the script guards against running twice).
  chrome.scripting
    .executeScript({ target: { tabId }, files: ['content.js'] })
    .then(() => chrome.tabs.sendMessage(tabId, { type: 'downloadFocused' } satisfies Msg))
    .catch((e) => console.warn('download-image command failed', e)) // e.g. chrome:// pages can't be scripted
})
