import { CONCURRENCY, HISTORY_CAP, getSettings, isMsg, type DownloadError, type DownloadRequest, type Job, type JobState, type Msg } from '../shared/types'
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

const MAX_HISTORY_DATA_URL = 4096

function compactForHistory(job: Job): Job {
  if (!job.url.startsWith('data:') || job.url.length <= MAX_HISTORY_DATA_URL) return job
  const comma = job.url.indexOf(',')
  return { ...job, url: comma > 0 ? `${job.url.slice(0, comma + 1)}omitted` : '' }
}

export async function enqueue(items: DownloadRequest[], origin: Job['origin'], tabId?: number): Promise<void> {
  const rejected: Job[] = []
  await withJobs((jobs) => {
    for (const it of items) {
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
      } else if (item.state === 'complete') {
        if (mimeMatches(j.kind, item.mime, item.filename || j.filename)) {
          finished.push({ ...j, state: 'done', ...(item.fileSize ? { bytes: item.fileSize } : {}) })
        } else {
          finished.push({ ...j, state: 'failed', error: 'wrong-type' })
          wrongTypeIds.push(j.downloadId)
        }
      } else {
        finished.push({ ...j, state: 'failed', error: mapInterrupt(item.error, item.url || j.url) })
      }
    }
    await chrome.storage.session.set({ jobs: kept })
  })
  if (finished.length) await finishMany(finished)
  for (const id of wrongTypeIds) {
    await chrome.downloads.removeFile(id).catch(() => {})
    await chrome.downloads.erase({ id }).catch(() => {})
  }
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
    await complete((j) => j.id === job.id, () => ({ state: 'failed', error: 'unsupported-url' }))
  } finally {
    const idx = starting.indexOf(job)
    if (idx >= 0) starting.splice(idx, 1)
  }
}

type Outcome = { state: JobState; error?: DownloadError | undefined; bytes?: number | undefined; downloadId?: number | undefined }

async function complete(match: (j: Job) => boolean, decide: (j: Job) => Outcome): Promise<Job | null> {
  const job = await withJobs((jobs) => {
    const i = jobs.findIndex(match)
    if (i < 0) return null
    const [j] = jobs.splice(i, 1)
    const o = decide(j!)
    return {
      ...j!,
      state: o.state,
      ...(o.downloadId !== undefined ? { downloadId: o.downloadId } : {}),
      ...(o.error ? { error: o.error } : {}),
      ...(o.bytes ? { bytes: o.bytes } : {}),
    }
  })
  if (job) {
    await finish(job)
    await pump()
  }
  return job
}

async function finishMany(done: Job[]): Promise<void> {
  const entries = done.map(compactForHistory).toReversed()
  await serial(async () => {
    const { history = [] } = (await chrome.storage.local.get('history')) as { history?: Job[] }
    const next = [...entries, ...history].slice(0, HISTORY_CAP)
    try {
      await chrome.storage.local.set({ history: next })
    } catch {
      const reduced = next.length > 1 ? next.slice(0, Math.max(1, Math.floor(next.length / 2))) : next
      await chrome.storage.local.set({ history: reduced }).catch(() => {})
    }
  })
  for (const j of done) notify(j)
}

async function finish(job: Job): Promise<void> {
  await finishMany([job])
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
  const job = await complete(ours, (j): Outcome => {
    const downloadId = j.downloadId ?? delta.id
    return state === 'complete'
      ? mimeMatches(j.kind, item?.mime, item?.filename || j.filename)
        ? { state: 'done', bytes: item?.fileSize, downloadId }
        : { state: 'failed', error: 'wrong-type', downloadId }
      : { state: 'failed', error: mapInterrupt(item?.error ?? delta.error?.current, item?.url ?? j.url), downloadId }
  })
  if (job?.error === 'wrong-type') {
    await chrome.downloads.removeFile(delta.id).catch(() => {})
    await chrome.downloads.erase({ id: delta.id }).catch(() => {})
  }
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
    const { jobs = [] } = (await chrome.storage.session.get('jobs')) as { jobs?: Job[] }
    const job = jobs.find((j) => j.downloadId === item.id) ?? pending ?? starting.find((j) => j.url === item.url)
    if (!job) return suggest() // not ours: Chrome's default
    const { folder } = await getSettings()
    suggest({ filename: chooseFilename(item.filename, job, item.mime, folder), conflictAction: 'uniquify' })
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
    .catch(() => {})
})
