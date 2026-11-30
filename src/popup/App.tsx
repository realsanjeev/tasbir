import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  DEFAULT_SETTINGS, ERROR_TEXT, type Job, type Msg, type Position, type Resource, type ScanResult, type Settings,
} from '../shared/types'
import { isRestrictedHost, sanitizeFolder } from '../shared/url'

/** Popup lists more than the overlay does, but still skips icons and tracking pixels. */
const POPUP_MIN_SIZE = 32
const HEAD_LIMIT = 100
const MIN_OVERLAY_SIZE = 32
const MAX_OVERLAY_SIZE = 2000

type View = 'image' | 'document' | 'history' | 'settings'
const VIEWS: View[] = ['image', 'document', 'history', 'settings']

function useStored<T>(area: 'local' | 'session' | 'sync', key: string, fallback: T): T {
  const [value, setValue] = useState<T>(fallback)
  const fb = useRef(fallback)
  useEffect(() => {
    void chrome.storage[area].get(key).then((r) => r[key] !== undefined && setValue(r[key] as T))
    const listener = (c: Record<string, chrome.storage.StorageChange>, a: string) => {
      if (a === area && c[key]) setValue((c[key].newValue ?? fb.current) as T)
    }
    chrome.storage.onChanged.addListener(listener)
    return () => chrome.storage.onChanged.removeListener(listener)
  }, [area, key])
  return value
}

const send = (tabId: number, msg: Msg) => chrome.tabs.sendMessage(tabId, msg)

/** Tests open the popup as a tab and pass ?tab=<id>; the real popup uses the active tab (activeTab grant). */
async function targetTabId(): Promise<number | undefined> {
  const param = Number(new URLSearchParams(location.search).get('tab'))
  if (param) return param
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  return tab?.id
}

export function fileType(r: Pick<Resource, 'url' | 'filename' | 'kind'>): string {
  const data = /^data:image\/([\w+.-]+)/i.exec(r.url)?.[1]
  if (data) return data.replace('+xml', '').toUpperCase()
  return /\.(\w{2,5})$/.exec(r.filename)?.[1]?.toUpperCase() ?? (r.kind === 'image' ? 'IMAGE' : 'FILE')
}

export function formatBytes(n: number | undefined): string {
  if (!n) return ''
  const units = ['B', 'KB', 'MB', 'GB']
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1)
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`
}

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
  const selectAllRef = useRef<HTMLInputElement>(null)
  const clearBtnRef = useRef<HTMLButtonElement>(null)
  const cancelClearRef = useRef<HTMLButtonElement>(null)
  const tabRefs = useRef<Record<View, HTMLButtonElement | null>>({ image: null, document: null, history: null, settings: null })

  const jobs = useStored<Job[]>('session', 'jobs', [])
  const history = useStored<Job[]>('local', 'history', [])
  const stored = useStored<Partial<Settings>>('sync', 'settings', {})
  const settings: Settings = { ...DEFAULT_SETTINGS, ...stored }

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
      setSizes({})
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
      return /^https?:$/.test(u.protocol) && !isRestrictedHost(u.hostname) ? u.origin : null
    } catch {
      return null
    }
  }, [scan])

  // Best-effort size/type via CORS HEAD; servers without CORS just show no size.
  useEffect(() => {
    const ac = new AbortController()
    const queue = (scan?.resources ?? []).filter((r) => r.url.startsWith('http')).slice(0, HEAD_LIMIT)
    const worker = async () => {
      for (let r = queue.shift(); r && !ac.signal.aborted; r = queue.shift()) {
        const url = r.url
        try {
          const res = await fetch(url, { method: 'HEAD', credentials: 'omit', signal: ac.signal })
          const len = Number(res.headers.get('content-length'))
          if (res.ok && len) setSizes((s) => ({ ...s, [url]: len }))
        } catch {
          /* CORS or network: size unknown */
        }
      }
    }
    void Promise.all([worker(), worker(), worker(), worker()])
    return () => ac.abort()
  }, [scan])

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

  // Move focus cleanly when opening the destructive clear confirmation.
  useEffect(() => {
    if (confirmClear) cancelClearRef.current?.focus()
  }, [confirmClear])

  const saveSettings = (patch: Partial<Settings>) => chrome.storage.sync.set({ settings: { ...settings, ...patch } })

  const toggleSite = (on: boolean) => {
    if (!origin) return
    const { [origin]: _, ...rest } = settings.sites
    void saveSettings({ sites: on ? rest : { ...rest, [origin]: false } })
  }

  const isInFlight = (url: string) => jobs.some((j) => j.url === url && (j.state === 'queued' || j.state === 'downloading'))

  const download = (items: Resource[]) => {
    const fresh = items.filter((r) => !isInFlight(r.url))
    if (!fresh.length || !scan) return
    const msg: Msg = {
      type: 'download',
      origin: 'popup',
      items: fresh.map((r) => ({ url: r.url, kind: r.kind, filename: r.filename, pageUrl: scan.page.url })),
    }
    void chrome.runtime.sendMessage(msg)
    setAnnouncement(`Started downloading ${fresh.length} ${fresh.length === 1 ? 'item' : 'items'}.`)
  }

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
      if (found.length > 0 && found[0]?.exists === false) {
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

  const statusOf = (url: string): Job | undefined => jobs.find((j) => j.url === url) ?? history.find((j) => j.url === url)
  const resources = scan?.resources ?? []
  const kindResources = resources.filter((r) => r.kind === view)
  const trimmedQuery = query.trim().toLowerCase()
  const shown = trimmedQuery
    ? kindResources.filter((r) => r.filename.toLowerCase().includes(trimmedQuery) || fileType(r).toLowerCase().includes(trimmedQuery))
    : kindResources
  const counts = { image: resources.filter((r) => r.kind === 'image').length, document: resources.filter((r) => r.kind === 'document').length }
  const shownSelected = shown.filter((r) => selected.has(r.url))
  const bulkTargets = shownSelected.length ? shownSelected : shown
  const bulkActionable = bulkTargets.filter((r) => !isInFlight(r.url))
  const activeCount = jobs.length

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = shownSelected.length > 0 && shownSelected.length < shown.length
    }
  }, [shownSelected.length, shown.length])

  const toggle = (url: string) =>
    setSelected((s) => {
      const n = new Set(s)
      if (!n.delete(url)) n.add(url)
      return n
    })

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

        {scan?.classification && isResourceView && (
          <section className="notice" role="note" aria-label="Site restriction">
            <strong>{scan.classification.title}</strong>
            {scan.classification.pageCount ? <span className="muted"> · {scan.classification.pageCount} pages</span> : null}
            <p>{scan.classification.message}</p>
            {resources.length > 0 && <p>Public images from this page are listed below — no account needed.</p>}
            <div className="actions">
              <a href={scan.classification.officialUrl} target="_blank" rel="noreferrer">Open on Scribd</a>
              {scan.classification.cls === 'downloadable' && tabId !== undefined && (
                <button type="button" onClick={() => void send(tabId, { type: 'reveal' }).then(() => window.close())}>
                  Show Scribd’s Download button
                </button>
              )}
            </div>
          </section>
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
                    const job = statusOf(r.url)
                    const busy = job?.state === 'queued' || job?.state === 'downloading'
                    const d = r.width && r.height ? [r.width, r.height] : dims[r.url]
                    const p = job?.downloadId !== undefined ? progress[job.downloadId] : undefined
                    return (
                      <Row
                        key={r.url}
                        r={r}
                        checked={selected.has(r.url)}
                        busy={busy}
                        onCheck={() => toggle(r.url)}
                        onDownload={() => download([r])}
                        onDims={(w, h) => setDims((s) => ({ ...s, [r.url]: [w, h] }))}
                        meta={[fileType(r), d && `${d[0]}×${d[1]}`, formatBytes(sizes[r.url] ?? job?.bytes)].filter(Boolean).join(' · ')}
                        status={job && <JobStatus job={job} progress={p} />}
                      />
                    )
                  })}
                </ul>
              </>
            ) : kindResources.length > 0 ? (
              <div className="empty">
                <p style={{ margin: 0 }}>No matches for “{query.trim()}”.</p>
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
                  if (e.key === 'Escape' && confirmClear) {
                    setConfirmClear(false)
                    setTimeout(() => clearBtnRef.current?.focus(), 0)
                  }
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
                        onClick={() => {
                          setConfirmClear(false)
                          setTimeout(() => clearBtnRef.current?.focus(), 0)
                        }}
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
                        {j.state === 'failed' && (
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

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}

function Thumb({
  resource,
  small,
  onDims,
}: {
  resource: Pick<Resource, 'url' | 'filename' | 'kind' | 'width'>
  small?: boolean
  onDims?: (w: number, h: number) => void
}) {
  const [broken, setBroken] = useState(false)
  useEffect(() => setBroken(false), [resource.url])
  const cls = `thumb${small ? ' small' : ''}`
  if (resource.kind === 'image' && !broken) {
    return (
      <img
        className={cls}
        src={resource.url}
        alt=""
        loading="lazy"
        referrerPolicy="no-referrer"
        onLoad={(e) => {
          if (onDims && !resource.width) onDims(e.currentTarget.naturalWidth, e.currentTarget.naturalHeight)
        }}
        onError={() => setBroken(true)}
      />
    )
  }
  return <span className={`${cls} doc`} aria-hidden="true">{fileType(resource)}</span>
}

function Row(props: {
  r: Resource
  checked: boolean
  busy: boolean
  meta: string
  status: ReactNode
  onCheck: () => void
  onDownload: () => void
  onDims: (w: number, h: number) => void
}) {
  const { r } = props
  const checkId = useId()
  return (
    <li className={`row${props.checked ? ' selected' : ''}`}>
      <input
        id={checkId}
        className="row-check"
        type="checkbox"
        checked={props.checked}
        onChange={props.onCheck}
        aria-label={`Select ${r.filename}`}
      />
      <div className="row-content">
        <label className="row-label" htmlFor={checkId}>
          <Thumb resource={r} onDims={props.onDims} />
          <div className="meta">
            <div className="name" title={r.url}>{r.filename}</div>
            <div className="sub">{props.meta}</div>
          </div>
        </label>
        {props.status}
      </div>
      <button
        type="button"
        className={`icon${props.busy ? ' busy' : ''}`}
        disabled={props.busy}
        aria-busy={props.busy}
        onClick={props.onDownload}
        aria-label={props.busy ? `Downloading ${r.filename}` : `Download ${r.filename}`}
        title={props.busy ? 'Downloading…' : 'Download'}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d={props.busy ? 'M12 4a8 8 0 1 0 8 8' : 'M12 4v10m0 0l-4-4m4 4l4-4M5 19h14'} />
        </svg>
      </button>
    </li>
  )
}

function JobStatus({ job, progress }: { job: Job; progress?: [number, number] | undefined }) {
  if (job.state === 'failed') return <div className="status failed">{ERROR_TEXT[job.error ?? 'unknown']}</div>
  if (job.state === 'done') return <div className="status done">Downloaded</div>
  const pct = progress && progress[1] > 0 ? Math.round((progress[0] / progress[1]) * 100) : undefined
  return (
    <div className="status">
      {job.state === 'queued' ? 'Queued' : 'Downloading'}
      {pct !== undefined && <progress max={100} value={pct} aria-label="Download progress" />}
    </div>
  )
}

function SettingsPanel({ settings, save }: { settings: Settings; save: (p: Partial<Settings>) => Promise<void> }) {
  const [shortcut, setShortcut] = useState('')
  const [minSizeDraft, setMinSizeDraft] = useState(String(settings.minSize))
  const [minSizeError, setMinSizeError] = useState<string | null>(null)
  const [folderDraft, setFolderDraft] = useState(settings.folder)
  const [savedNotice, setSavedNotice] = useState(false)
  const savedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    void chrome.commands.getAll().then((c) => setShortcut(c.find((x) => x.name === 'download-image')?.shortcut ?? ''))
    return () => clearTimeout(savedTimer.current)
  }, [])

  useEffect(() => {
    setMinSizeDraft(String(settings.minSize))
    setMinSizeError(null)
  }, [settings.minSize])

  useEffect(() => {
    setFolderDraft(settings.folder)
  }, [settings.folder])

  const flashSaved = () => {
    setSavedNotice(true)
    clearTimeout(savedTimer.current)
    savedTimer.current = setTimeout(() => setSavedNotice(false), 1800)
  }

  const commitMinSize = (raw: string) => {
    const trimmed = raw.trim()
    const n = Number(trimmed)
    if (trimmed !== '' && Number.isInteger(n) && n >= MIN_OVERLAY_SIZE && n <= MAX_OVERLAY_SIZE) {
      setMinSizeError(null)
      if (n !== settings.minSize) {
        void save({ minSize: n }).then(flashSaved)
      }
      return
    }
    setMinSizeError(`Enter a whole number between ${MIN_OVERLAY_SIZE} and ${MAX_OVERLAY_SIZE}.`)
  }

  const sanitizedFolder = sanitizeFolder(folderDraft)
  const folderChangedBySanitizer = folderDraft.trim() !== '' && sanitizedFolder !== folderDraft.trim()

  const commitFolder = (raw: string) => {
    const next = sanitizeFolder(raw)
    setFolderDraft(next)
    if (next !== settings.folder) {
      void save({ folder: next }).then(flashSaved)
    }
  }

  const sites = Object.keys(settings.sites).filter((o) => settings.sites[o] === false)
  const enableSite = (o: string) => {
    const { [o]: _, ...rest } = settings.sites
    void save({ sites: rest }).then(flashSaved)
  }

  const openShortcuts = () => {
    if (typeof chrome.tabs?.create === 'function') {
      void chrome.tabs.create({ url: 'chrome://extensions/shortcuts' })
    }
  }

  return (
    <form
      className="settings"
      onSubmit={(e) => {
        e.preventDefault()
        commitMinSize(minSizeDraft)
        commitFolder(folderDraft)
      }}
    >
      <div className="field check">
        <label>
          <input
            type="checkbox"
            checked={settings.overlay}
            onChange={(e) => void save({ overlay: e.target.checked }).then(flashSaved)}
          />
          In-page image download button on hover
        </label>
      </div>

      <div className={`field${!settings.overlay ? ' disabled' : ''}`}>
        <label>
          Minimum image size (px)
          <input
            type="number"
            min={MIN_OVERLAY_SIZE}
            max={MAX_OVERLAY_SIZE}
            disabled={!settings.overlay}
            value={minSizeDraft}
            aria-invalid={minSizeError !== null}
            aria-describedby={minSizeError ? 'min-size-error' : undefined}
            onChange={(e) => {
              const v = e.target.value
              setMinSizeDraft(v)
              commitMinSize(v)
            }}
            onBlur={() => commitMinSize(minSizeDraft)}
          />
        </label>
        {minSizeError && (
          <p id="min-size-error" className="field-error" aria-live="polite">
            <span>{minSizeError}</span>
            <button
              type="button"
              className="link-btn"
              onClick={() => {
                setMinSizeDraft(String(settings.minSize))
                setMinSizeError(null)
              }}
            >
              Reset
            </button>
          </p>
        )}
      </div>

      <div className={`field${!settings.overlay ? ' disabled' : ''}`}>
        <label>
          Button position
          <select
            disabled={!settings.overlay}
            value={settings.position}
            onChange={(e) => void save({ position: e.target.value as Position }).then(flashSaved)}
          >
            <option value="top-right">Top right</option>
            <option value="top-left">Top left</option>
            <option value="bottom-right">Bottom right</option>
            <option value="bottom-left">Bottom left</option>
          </select>
        </label>
      </div>

      <div className="field">
        <label>
          Save into subfolder of Downloads
          <input
            type="text"
            placeholder="(Downloads folder)"
            value={folderDraft}
            aria-describedby={folderChangedBySanitizer ? 'folder-hint' : undefined}
            onChange={(e) => setFolderDraft(e.target.value)}
            onBlur={() => commitFolder(folderDraft)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitFolder(folderDraft)
            }}
          />
        </label>
        {folderChangedBySanitizer && (
          <p id="folder-hint" className="field-hint">
            Saves to Downloads/{sanitizedFolder || '(root)'}
          </p>
        )}
      </div>

      <div className="settings-status" role="status" aria-live="polite" aria-atomic="true">
        {savedNotice && <p className="field-ok">Settings saved</p>}
      </div>

      <p className="muted settings-note">
        Keyboard: focus an image or its link and press {shortcut || 'Alt+Shift+D'} to download it.{' '}
        <button type="button" className="link-btn" onClick={openShortcuts}>
          Configure shortcut
        </button>
      </p>

      <fieldset>
        <legend>Sites where the image button is off</legend>
        {sites.length ? (
          <ul className="sites">
            {sites.map((o) => (
              <li key={o}>
                <span className="site-origin" title={o}>{o}</span>
                <button
                  type="button"
                  className="ghost"
                  aria-label={`Turn image button back on for ${o}`}
                  onClick={() => enableSite(o)}
                >
                  Turn back on
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted settings-note">None. Turn it off for a site from the Images tab.</p>
        )}
      </fieldset>
    </form>
  )
}
