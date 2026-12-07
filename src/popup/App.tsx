import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { DEFAULT_SETTINGS, type Job, type Msg, type Resource, type ScanResult, type Settings } from '../shared/types'
import { DOC_EXT } from '../shared/url'
import { fileType, formatBytes, hostOf } from './format'
import { send, targetTabId, useStored } from './hooks'
import { JobStatus } from './JobStatus'
import { SettingsPanel } from './SettingsPanel'
import { Row, Thumb } from './ResourceRow'

/** Popup lists more than the overlay does, but still skips icons and tracking pixels. */
const POPUP_MIN_SIZE = 32
const HEAD_LIMIT = 40

const canProbeHead = (r: Resource) => {
  if (!r.url.startsWith('http')) return false
  if (r.kind === 'image') return true
  try {
    return DOC_EXT.test(new URL(r.url).pathname)
  } catch {
    return false
  }
}

type View = 'image' | 'document' | 'history' | 'settings'
const VIEWS: View[] = ['image', 'document', 'history', 'settings']

export function App() {
  const [tabId, setTabId] = useState<number>()
  const [scan, setScan] = useState<ScanResult | null>(null)
  const [scanning, setScanning] = useState(true)
  const [scanError, setScanError] = useState<string | null>(null)
  const [view, setView] = useState<View>('image')
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [sizes, setSizes] = useState<Record<string, number>>({})
  const [dims, setDims] = useState<Record<string, [number, number]>>({})
  const [progress, setProgress] = useState<Record<number, [number, number]>>({})
  const [confirmClear, setConfirmClear] = useState(false)
  const [retryingUrls, setRetryingUrls] = useState<Set<string>>(new Set())
  const [showError, setShowError] = useState<Record<string, string>>({})
  const [announcement, setAnnouncement] = useState('')
  const scanSeq = useRef(0)
  const probedUrls = useRef<Set<string>>(new Set())
  const pendingDims = useRef<Record<string, [number, number]>>({})
  const dimsTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const selectAllRef = useRef<HTMLInputElement>(null)
  const clearBtnRef = useRef<HTMLButtonElement>(null)
  const cancelClearRef = useRef<HTMLButtonElement>(null)
  const tabRefs = useRef<Record<View, HTMLButtonElement | null>>({ image: null, document: null, history: null, settings: null })

  const jobs = useStored<Job[]>('session', 'jobs', [])
  const history = useStored<Job[]>('local', 'history', [])
  const stored = useStored<Partial<Settings>>('sync', 'settings', {})
  const settings: Settings = { ...DEFAULT_SETTINGS, ...stored }
  const settingsRef = useRef(settings)
  useEffect(() => {
    settingsRef.current = { ...DEFAULT_SETTINGS, ...stored }
  }, [stored])

  const rescan = async () => {
    const seq = ++scanSeq.current
    setScanning(true)
    setScanError(null)
    const id = tabId ?? (await targetTabId())
    if (seq !== scanSeq.current) return
    if (id === undefined) {
      setScan(null)
      setScanError('No active tab.')
      setScanning(false)
      return
    }
    setTabId(id)
    try {
      await chrome.scripting.executeScript({ target: { tabId: id }, files: ['content.js'] })
      const result = (await send(id, { type: 'scan', minSize: POPUP_MIN_SIZE })) as ScanResult
      if (seq !== scanSeq.current) return
      setScan(result)
      setSelected(new Set())
      probedUrls.current.clear()
      setSizes({})
      clearTimeout(dimsTimer.current)
      dimsTimer.current = undefined
      pendingDims.current = {}
      setDims({})
      const imgCount = result.resources.filter((r) => r.kind === 'image').length
      const docCount = result.resources.filter((r) => r.kind === 'document').length
      setAnnouncement(`Found ${imgCount} ${imgCount === 1 ? 'image' : 'images'} and ${docCount} ${docCount === 1 ? 'document' : 'documents'}.`)
    } catch {
      if (seq !== scanSeq.current) return
      setScan(null)
      setSelected(new Set())
      setScanError('This page can’t be scanned. Browser pages and the Chrome Web Store are off-limits to extensions.')
    } finally {
      if (seq === scanSeq.current) setScanning(false)
    }
  }
  useEffect(() => void rescan(), []) // oxlint-disable-line react-hooks/exhaustive-deps -- scan once on open

  const origin = useMemo(() => {
    try {
      const u = new URL(scan?.page.url ?? '')
      return /^https?:$/.test(u.protocol) ? u.origin : null
    } catch {
      return null
    }
  }, [scan])

  // Best-effort size via CORS HEAD on demand for the active tab (skipping extensionless export endpoints).
  useEffect(() => {
    if (view !== 'image' && view !== 'document') return
    const ac = new AbortController()
    const queue = (scan?.resources ?? [])
      .filter((r) => r.kind === view && canProbeHead(r) && !probedUrls.current.has(r.url))
      .slice(0, HEAD_LIMIT)
    if (!queue.length) return
    let pending: Record<string, number> = {}
    let pendingCount = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const flushSizes = () => {
      clearTimeout(timer)
      timer = undefined
      if (!pendingCount || ac.signal.aborted) return
      const batch = pending
      pending = {}
      pendingCount = 0
      setSizes((s) => ({ ...s, ...batch }))
    }
    const worker = async () => {
      for (let r = queue.shift(); r && !ac.signal.aborted; r = queue.shift()) {
        const url = r.url
        try {
          const res = await fetch(url, { method: 'HEAD', credentials: 'omit', signal: ac.signal })
          probedUrls.current.add(url)
          const len = Number(res.headers.get('content-length'))
          if (res.ok && len) {
            pending[url] = len
            pendingCount++
            if (!timer) timer = setTimeout(flushSizes, 60)
          }
        } catch {
          if (!ac.signal.aborted) probedUrls.current.add(url)
        }
      }
    }
    void Promise.all([worker(), worker(), worker(), worker()]).then(flushSizes)
    return () => {
      ac.abort()
      clearTimeout(timer)
    }
  }, [scan, view])

  useEffect(() => () => clearTimeout(dimsTimer.current), [])

  const recordDims = useCallback((url: string, w: number, h: number) => {
    pendingDims.current[url] = [w, h]
    if (!dimsTimer.current) {
      dimsTimer.current = setTimeout(() => {
        dimsTimer.current = undefined
        const batch = pendingDims.current
        pendingDims.current = {}
        setDims((s) => ({ ...s, ...batch }))
      }, 60)
    }
  }, [])

  // Byte progress: downloads.onChanged doesn't report bytes, so poll in-flight items while open.
  useEffect(() => {
    const live = jobs.filter((j) => j.state === 'downloading' && j.downloadId !== undefined)
    if (!live.length) return
    const poll = async () => {
      const items = await Promise.all(live.map((j) => chrome.downloads.search({ id: j.downloadId! })))
      setProgress(Object.fromEntries(items.flat().map((i) => [i.id, [i.bytesReceived, i.totalBytes]])))
    }
    void poll()
    const t = setInterval(() => void poll(), 500)
    return () => clearInterval(t)
  }, [jobs])

  // Clear optimistic retry markers once the active queue or history updates.
  useEffect(() => {
    setRetryingUrls((prev) => {
      if (!prev.size) return prev
      const active = new Set(jobs.map((j) => j.url))
      const next = new Set<string>()
      for (const u of prev) {
        if (active.has(u)) next.add(u)
      }
      return next.size === prev.size ? prev : next
    })
  }, [jobs, history])

  // Move focus cleanly when opening or cancelling the destructive clear confirmation.
  const wasConfirmClear = useRef(false)
  useEffect(() => {
    if (confirmClear) cancelClearRef.current?.focus()
    else if (wasConfirmClear.current) clearBtnRef.current?.focus()
    wasConfirmClear.current = confirmClear
  }, [confirmClear])

  const saveSettings = (patch: Partial<Settings>) => {
    const next = { ...settingsRef.current, ...patch }
    settingsRef.current = next
    return chrome.storage.sync.set({ settings: next })
  }

  const toggleSite = (on: boolean) => {
    if (!origin) return
    const { [origin]: _, ...rest } = settings.sites
    void saveSettings({ sites: on ? rest : { ...rest, [origin]: false } })
  }

  const inFlightUrls = useMemo(() => {
    const set = new Set<string>()
    for (const j of jobs) {
      if (j.state === 'queued' || j.state === 'downloading') set.add(j.url)
    }
    return set
  }, [jobs])

  const statusByUrl = useMemo(() => {
    const map = new Map<string, Job>()
    for (const j of history) {
      if (!map.has(j.url)) map.set(j.url, j)
    }
    for (let i = jobs.length - 1; i >= 0; i--) map.set(jobs[i]!.url, jobs[i]!)
    return map
  }, [jobs, history])

  const isInFlight = useCallback((url: string) => inFlightUrls.has(url), [inFlightUrls])

  const pageUrl = scan?.page.url
  const download = useCallback((items: Resource[]) => {
    const fresh = items.filter((r) => !inFlightUrls.has(r.url))
    if (!fresh.length || !pageUrl) return
    const msg: Msg = {
      type: 'download',
      origin: 'popup',
      items: fresh.map((r) => ({ url: r.url, kind: r.kind, filename: r.filename, pageUrl })),
    }
    void chrome.runtime.sendMessage(msg)
    setAnnouncement(`Started downloading ${fresh.length} ${fresh.length === 1 ? 'item' : 'items'}.`)
  }, [inFlightUrls, pageUrl])

  const downloadOne = useCallback((r: Resource) => download([r]), [download])

  const retryJob = (j: Job) => {
    if (isInFlight(j.url) || retryingUrls.has(j.url)) return
    setRetryingUrls((s) => new Set(s).add(j.url))
    const msg: Msg = {
      type: 'download',
      origin: 'popup',
      items: [{ url: j.url, kind: j.kind, filename: j.filename, pageUrl: j.pageUrl }],
    }
    void chrome.runtime.sendMessage(msg)
    setAnnouncement(`Retrying download for ${j.filename}.`)
  }

  const showFile = async (j: Job) => {
    if (j.downloadId === undefined) return
    try {
      const found = await chrome.downloads.search({ id: j.downloadId })
      if (found.length === 0 || found[0]?.exists === false) {
        setShowError((prev) => ({ ...prev, [j.id]: 'File was moved or deleted' }))
        setAnnouncement(`${j.filename} was moved or deleted.`)
        return
      }
      chrome.downloads.show(j.downloadId)
      setShowError((prev) => {
        if (!(j.id in prev)) return prev
        const { [j.id]: _, ...rest } = prev
        return rest
      })
    } catch {
      setShowError((prev) => ({ ...prev, [j.id]: 'Couldn’t open file location' }))
      setAnnouncement(`Couldn’t open location for ${j.filename}.`)
    }
  }

  const resources = scan?.resources ?? []
  const counts = useMemo(() => {
    let image = 0
    let document = 0
    for (const r of resources) {
      if (r.kind === 'image') image++
      else document++
    }
    return { image, document }
  }, [resources])
  const kindResources = useMemo(() => resources.filter((r) => r.kind === view), [resources, view])
  const trimmedQuery = query.trim().toLowerCase()
  const shown = useMemo(
    () => (trimmedQuery
      ? kindResources.filter((r) => r.filename.toLowerCase().includes(trimmedQuery) || fileType(r).toLowerCase().includes(trimmedQuery))
      : kindResources),
    [kindResources, trimmedQuery],
  )
  const shownSelected = useMemo(() => shown.filter((r) => selected.has(r.url)), [shown, selected])
  const bulkTargets = shownSelected.length ? shownSelected : shown
  const bulkActionable = useMemo(() => bulkTargets.filter((r) => !inFlightUrls.has(r.url)), [bulkTargets, inFlightUrls])
  const activeCount = jobs.length

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = shownSelected.length > 0 && shownSelected.length < shown.length
    }
  }, [shownSelected.length, shown.length])

  const toggle = useCallback((url: string) =>
    setSelected((s) => {
      const n = new Set(s)
      if (!n.delete(url)) n.add(url)
      return n
    }), [])

  const switchView = (next: View) => {
    setView(next)
    setConfirmClear(false)
    setQuery('')
  }

  const onTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    let nextIdx: number | null = null
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % VIEWS.length
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + VIEWS.length) % VIEWS.length
    else if (e.key === 'Home') nextIdx = 0
    else if (e.key === 'End') nextIdx = VIEWS.length - 1
    if (nextIdx === null) return
    e.preventDefault()
    const next = VIEWS[nextIdx]!
    switchView(next)
    tabRefs.current[next]?.focus()
  }

  const isResourceView = view === 'image' || view === 'document'
  const tabs: [View, string][] = [
    ['image', `Images (${counts.image})`],
    ['document', `Documents (${counts.document})`],
    ['history', 'History'],
    ['settings', 'Settings'],
  ]

  const siteEnabled = settings.overlay && (origin ? settings.sites[origin] !== false : true)

  return (
    <main>
      <header>
        <h1>Resource Saver</h1>
        <button type="button" className="ghost" disabled={scanning} aria-busy={scanning} onClick={() => void rescan()}>
          {scanning ? 'Scanning…' : 'Rescan'}
        </button>
      </header>

      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>

      <div className="tablist" role="tablist" aria-label="Sections">
        {tabs.map(([v, label], i) => (
          <button
            key={v}
            ref={(el) => { tabRefs.current[v] = el }}
            id={`tab-${v}`}
            type="button"
            role="tab"
            aria-selected={view === v}
            aria-controls={`panel-${v}`}
            tabIndex={view === v ? 0 : -1}
            onClick={() => switchView(v)}
            onKeyDown={(e) => onTabKeyDown(e, i)}
          >
            {label}
            {v === 'history' && activeCount > 0 && (
              <span className="tab-badge" aria-label={`${activeCount} active`}>{activeCount}</span>
            )}
          </button>
        ))}
      </div>

      {scanError && <p className="notice error" role="alert">{scanError}</p>}

      <section
        id={`panel-${view}`}
        role="tabpanel"
        aria-labelledby={`tab-${view}`}
        className={`panel${isResourceView || view === 'history' ? ' panel-list' : ''}`}
      >
        {isResourceView && scanning && !scan && !scanError && (
          <p className="empty loading" role="status" aria-live="polite">
            <span className="spinner" aria-hidden="true" />
            Scanning page…
          </p>
        )}

        {isResourceView && scan && (
          <>
            {view === 'image' && origin && (
              <div className="site-toggle-wrap">
                <label className={`site-toggle${!settings.overlay ? ' disabled' : ''}`}>
                  <input
                    type="checkbox"
                    checked={siteEnabled}
                    disabled={!settings.overlay}
                    onChange={(e) => toggleSite(e.target.checked)}
                  />
                  <span>Show a download button on images on {new URL(origin).hostname}</span>
                </label>
                {!settings.overlay && (
                  <p className="site-toggle-hint">
                    <span>In-page button is turned off globally.</span>
                    <button type="button" className="link-btn" onClick={() => switchView('settings')}>
                      Open Settings
                    </button>
                  </p>
                )}
              </div>
            )}

            {kindResources.length > 1 && (
              <div className="filter-bar">
                <input
                  type="search"
                  className="filter-input"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={`Filter ${view === 'image' ? 'images' : 'documents'} by name or type…`}
                  aria-label={`Filter ${view === 'image' ? 'images' : 'documents'}`}
                />
              </div>
            )}

            {shown.length ? (
              <>
                <div className="bulk">
                  <label>
                    <input
                      ref={selectAllRef}
                      type="checkbox"
                      checked={shownSelected.length === shown.length}
                      onChange={(e) =>
                        setSelected((s) => {
                          const n = new Set(s)
                          for (const r of shown) {
                            if (e.target.checked) n.add(r.url)
                            else n.delete(r.url)
                          }
                          return n
                        })
                      }
                    />
                    Select all
                  </label>
                  <button
                    type="button"
                    className="primary"
                    disabled={bulkActionable.length === 0}
                    onClick={() => download(bulkTargets)}
                  >
                    {bulkActionable.length === 0
                      ? `Downloading (${bulkTargets.length})…`
                      : shownSelected.length
                        ? `Download selected (${shownSelected.length})`
                        : `Download all (${shown.length})`}
                  </button>
                </div>
                <ul className="list">
                  {shown.map((r) => {
                    const job = statusByUrl.get(r.url)
                    const busy = job?.state === 'queued' || job?.state === 'downloading'
                    const d = r.width && r.height ? [r.width, r.height] : dims[r.url]
                    const p = job?.downloadId !== undefined ? progress[job.downloadId] : undefined
                    return (
                      <Row
                        key={r.url}
                        r={r}
                        checked={selected.has(r.url)}
                        busy={busy}
                        onCheck={toggle}
                        onDownload={downloadOne}
                        onDims={recordDims}
                        meta={[fileType(r), d && `${d[0]}×${d[1]}`, formatBytes(sizes[r.url] ?? job?.bytes)].filter(Boolean).join(' · ')}
                        job={job}
                        progress={p}
                      />
                    )
                  })}
                </ul>
              </>
            ) : kindResources.length > 0 ? (
              <div className="empty">
                <p>No matches for “{query.trim()}”.</p>
                <div className="empty-actions">
                  <button type="button" className="ghost" onClick={() => setQuery('')}>
                    Clear filter
                  </button>
                </div>
              </div>
            ) : (
              <p className="empty">No {view === 'image' ? 'images' : 'documents'} found on this page.</p>
            )}
          </>
        )}

        {view === 'history' && (
          <>
            {jobs.length > 0 && (
              <>
                <div className="section-label">In progress ({jobs.length})</div>
                <ul className="list list-active">
                  {jobs.map((j) => {
                    const p = j.downloadId !== undefined ? progress[j.downloadId] : undefined
                    const host = hostOf(j.pageUrl)
                    return (
                      <li key={j.id} className="row">
                        <Thumb resource={j} small />
                        <div className="meta">
                          <div className="name" title={j.url}>{j.filename}</div>
                          {host && <div className="sub">{host}</div>}
                          <JobStatus job={j} progress={p} />
                        </div>
                      </li>
                    )
                  })}
                </ul>
              </>
            )}

            {history.length > 0 && (
              <div
                className="bulk"
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && confirmClear) setConfirmClear(false)
                }}
              >
                <span className="muted">
                  {history.length} recent {history.length === 1 ? 'download' : 'downloads'}
                </span>
                <div className="bulk-actions">
                  {confirmClear ? (
                    <>
                      <button
                        type="button"
                        className="danger"
                        onClick={() => {
                          void chrome.storage.local.set({ history: [] })
                          setConfirmClear(false)
                          setAnnouncement('Download history cleared.')
                          tabRefs.current.history?.focus()
                        }}
                      >
                        Confirm clear
                      </button>
                      <button
                        ref={cancelClearRef}
                        type="button"
                        className="ghost"
                        onClick={() => setConfirmClear(false)}
                      >
                        Cancel
                      </button>
                    </>
                  ) : (
                    <button ref={clearBtnRef} type="button" className="ghost" onClick={() => setConfirmClear(true)}>
                      Clear history
                    </button>
                  )}
                </div>
              </div>
            )}

            {history.length ? (
              <ul className="list">
                {history.map((j) => {
                  const host = hostOf(j.pageUrl)
                  const sub = [new Date(j.time).toLocaleString(), host].filter(Boolean).join(' · ')
                  const retrying = isInFlight(j.url) || retryingUrls.has(j.url)
                  const missingNote = showError[j.id]
                  return (
                    <li key={j.id} className="row">
                      <Thumb resource={j} small />
                      <div className="meta">
                        <div className="name" title={j.url}>{j.filename}</div>
                        <div className="sub">{sub}</div>
                        <JobStatus job={j} />
                        {missingNote && <div className="status failed">{missingNote}</div>}
                      </div>
                      <div className="row-actions">
                        {j.state === 'done' && j.downloadId !== undefined && (
                          <button
                            type="button"
                            className="ghost"
                            aria-label={`Show ${j.filename} in folder`}
                            onClick={() => void showFile(j)}
                          >
                            Show
                          </button>
                        )}
                        {j.state === 'failed' && j.url && !j.url.endsWith(',omitted') && (
                          <button
                            type="button"
                            className="ghost"
                            disabled={retrying}
                            aria-busy={retrying}
                            aria-label={`Retry downloading ${j.filename}`}
                            onClick={() => retryJob(j)}
                          >
                            {retrying ? 'Retrying…' : 'Retry'}
                          </button>
                        )}
                      </div>
                    </li>
                  )
                })}
              </ul>
            ) : jobs.length === 0 ? (
              <p className="empty">No downloads yet.</p>
            ) : null}
          </>
        )}

        {view === 'settings' && <SettingsPanel settings={settings} save={saveSettings} />}
      </section>
    </main>
  )
}
