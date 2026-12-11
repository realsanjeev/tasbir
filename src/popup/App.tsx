import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { DEFAULT_SETTINGS, type Job, type Msg, type Resource, type ScanResult, type Settings, type Sites } from '../shared/types'
import { DOC_EXT, archiveFilename } from '../shared/url'
import { fileType, formatBytes, hostOf } from './format'
import { HistoryPanel } from './HistoryPanel'
import { targetTabId, useStored } from './hooks'
import { Row } from './ResourceRow'
import { SettingsPanel, type SettingsSave } from './SettingsPanel'

/** Popup lists more than the overlay does, but still skips icons and tracking pixels. */
const POPUP_MIN_SIZE = 32
const SMALL_IMAGE_PX = 200
const HEAD_LIMIT = 40

function isSmall(r: Resource, dims: Record<string, [number, number]>): boolean {
  const w = r.width || dims[r.url]?.[0] || 0
  const h = r.height || dims[r.url]?.[1] || 0
  return (w > 0 && w < SMALL_IMAGE_PX) || (h > 0 && h < SMALL_IMAGE_PX)
}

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
  const [hideSmall, setHideSmall] = useState(false)
  const [typeFilter, setTypeFilter] = useState<string | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [sizes, setSizes] = useState<Record<string, number>>({})
  const [dims, setDims] = useState<Record<string, [number, number]>>({})
  const [progress, setProgress] = useState<Record<number, [number, number]>>({})
  const [packingZip, setPackingZip] = useState(false)
  const packingZipRef = useRef(false)
  const [announcement, setAnnouncement] = useState('')
  const scanSeq = useRef(0)
  const probedUrls = useRef<Set<string>>(new Set())
  const selectAllRef = useRef<HTMLInputElement>(null)
  const tabRefs = useRef<Record<View, HTMLButtonElement | null>>({ image: null, document: null, history: null, settings: null })

  const jobs = useStored<Job[]>('session', 'jobs', [])
  const history = useStored<Job[]>('local', 'history', [])
  const stored = useStored<Partial<Settings>>('sync', 'settings', {})
  const settings: Settings = { ...DEFAULT_SETTINGS, ...stored }
  const settingsRef = useRef(settings)
  useEffect(() => {
    settingsRef.current = { ...DEFAULT_SETTINGS, ...stored }
  }, [stored])
  const sites = useStored<Sites>('local', 'sites', {})
  const sitesRef = useRef(sites)
  useEffect(() => {
    sitesRef.current = sites
  }, [sites])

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
      const result = (await chrome.tabs.sendMessage(id, { type: 'scan', minSize: POPUP_MIN_SIZE } satisfies Msg)) as ScanResult
      if (seq !== scanSeq.current) return
      setScan(result)
      setSelected(new Set())
      setHideSmall(false)
      setTypeFilter(null)
      setQuery('')
      probedUrls.current.clear()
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
    const worker = async () => {
      for (let r = queue.shift(); r && !ac.signal.aborted; r = queue.shift()) {
        const url = r.url
        try {
          const res = await fetch(url, { method: 'HEAD', credentials: 'omit', signal: ac.signal })
          probedUrls.current.add(url)
          const len = Number(res.headers.get('content-length'))
          if (res.ok && len > 0 && !ac.signal.aborted) setSizes((s) => ({ ...s, [url]: len }))
        } catch {
          if (!ac.signal.aborted) probedUrls.current.add(url)
        }
      }
    }
    void Promise.all([worker(), worker(), worker(), worker()])
    return () => ac.abort()
  }, [scan, view])

  const recordDims = useCallback((url: string, w: number, h: number) => setDims((s) => ({ ...s, [url]: [w, h] })), [])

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

  const saveSettings: SettingsSave = (patch) => {
    const next = { ...settingsRef.current, ...patch }
    settingsRef.current = next
    return chrome.storage.sync.set({ settings: next })
  }

  /** Refs, not state, so rapid toggles build on each other before storage.onChanged comes back. */
  const setSite = (site: string, on: boolean) => {
    const { [site]: _, ...rest } = sitesRef.current
    const next = on ? rest : { ...rest, [site]: false }
    sitesRef.current = next
    return chrome.storage.local.set({ sites: next })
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

  const pageUrl = scan?.page.url
  const pageTitle = scan?.page.title ?? ''
  const download = useCallback((items: Resource[]) => {
    const fresh = items.filter((r) => !inFlightUrls.has(r.url))
    if (!fresh.length || !pageUrl) return
    const msg: Msg = {
      type: 'download',
      origin: 'popup',
      items: fresh.map((r) => ({ url: r.url, kind: r.kind, filename: r.filename, pageUrl })),
    }
    const label = `${fresh.length} ${fresh.length === 1 ? 'item' : 'items'}`
    void chrome.runtime.sendMessage(msg).catch(() => false)
      .then((ok) => setAnnouncement(ok === true ? `Started downloading ${label}.` : `Couldn’t start downloading ${label}.`))
  }, [inFlightUrls, pageUrl])

  // Clear optimistic ZIP lock once session jobs or history reflect the update.
  useEffect(() => {
    packingZipRef.current = false
    setPackingZip(false)
  }, [jobs, history])

  const downloadZip = useCallback((items: Resource[]) => {
    if (!items.length || !pageUrl || packingZipRef.current) return
    packingZipRef.current = true
    setPackingZip(true)
    const archiveName = archiveFilename(pageTitle, pageUrl)
    const msg: Msg = {
      type: 'downloadZip',
      archiveName,
      items: items.map((r) => ({ url: r.url, kind: r.kind, filename: r.filename, pageUrl })),
    }
    void chrome.runtime.sendMessage(msg).catch(() => false).then((ok) => {
      if (ok === true) {
        setAnnouncement(`Packing ${items.length} items into ${archiveName}.`)
      } else {
        packingZipRef.current = false
        setPackingZip(false)
        setAnnouncement(`Couldn’t pack ${archiveName}.`)
      }
    })
  }, [pageTitle, pageUrl])

  const downloadOne = useCallback((r: Resource) => download([r]), [download])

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
  const imageTypes = useMemo(() => {
    if (view !== 'image') return []
    const freq = new Map<string, number>()
    for (const r of kindResources) {
      const t = fileType(r)
      freq.set(t, (freq.get(t) ?? 0) + 1)
    }
    return [...freq.entries()].toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t]) => t)
  }, [kindResources, view])
  const hasSmallImages = view === 'image' && kindResources.some((r) => isSmall(r, dims))
  const trimmedQuery = query.trim().toLowerCase()
  const isFiltered = view === 'image' ? hideSmall || typeFilter !== null : trimmedQuery !== ''
  const shown = useMemo(() => {
    if (view === 'image') {
      return kindResources.filter((r) => {
        if (typeFilter && fileType(r) !== typeFilter) return false
        return !(hideSmall && isSmall(r, dims))
      })
    }
    return trimmedQuery
      ? kindResources.filter((r) => r.filename.toLowerCase().includes(trimmedQuery) || fileType(r).toLowerCase().includes(trimmedQuery))
      : kindResources
  }, [kindResources, view, typeFilter, hideSmall, dims, trimmedQuery])
  const shownSelected = useMemo(() => shown.filter((r) => selected.has(r.url)), [shown, selected])
  const bulkTargets = shownSelected.length ? shownSelected : shown
  const bulkActionable = useMemo(() => bulkTargets.filter((r) => !inFlightUrls.has(r.url)), [bulkTargets, inFlightUrls])
  const zipMode = settings.zipBulk && bulkTargets.length > 1
  const zipBusy = packingZip || jobs.some((j) => j.url.startsWith('zip:') || j.url.startsWith('blob:'))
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
    setQuery('')
    setHideSmall(false)
    setTypeFilter(null)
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

  const siteEnabled = settings.overlay && (origin ? sites[origin] !== false : true)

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
            {view === 'image' && kindResources.length > 1 && (hasSmallImages || hideSmall || imageTypes.length > 1) && (
              <div className="chip-bar" role="group" aria-label="Filter images">
                {(hasSmallImages || hideSmall) && (
                  <button
                    type="button"
                    className="chip"
                    aria-pressed={hideSmall}
                    onClick={() => setHideSmall((v) => !v)}
                  >
                    Hide small (&lt;{SMALL_IMAGE_PX}px)
                  </button>
                )}
                {(hasSmallImages || hideSmall) && imageTypes.length > 1 && <span className="chip-sep" aria-hidden="true" />}
                {imageTypes.length > 1 && (
                  <>
                    <button
                      type="button"
                      className="chip"
                      aria-pressed={typeFilter === null}
                      onClick={() => setTypeFilter(null)}
                    >
                      All
                    </button>
                    {imageTypes.map((t) => (
                      <button
                        key={t}
                        type="button"
                        className="chip"
                        aria-pressed={typeFilter === t}
                        onClick={() => setTypeFilter((cur) => (cur === t ? null : t))}
                      >
                        {t}
                      </button>
                    ))}
                  </>
                )}
              </div>
            )}

            {view === 'document' && kindResources.length > 1 && (
              <div className="filter-bar">
                <input
                  type="search"
                  className="filter-input"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Filter documents by name or type…"
                  aria-label="Filter documents"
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
                    {isFiltered && <span className="filter-count">({shown.length} of {kindResources.length})</span>}
                  </label>
                  <button
                    type="button"
                    className="primary"
                    disabled={zipMode ? zipBusy : bulkActionable.length === 0}
                    onClick={() => (zipMode ? downloadZip(bulkTargets) : download(bulkTargets))}
                  >
                    {zipMode
                      ? zipBusy
                        ? 'Packing ZIP…'
                        : shownSelected.length
                          ? `Download ZIP (${shownSelected.length})`
                          : `Download all as ZIP (${shown.length})`
                      : bulkActionable.length === 0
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
                <p>{view === 'image' ? 'No images match the active filters.' : `No matches for “${query.trim()}”.`}</p>
                <div className="empty-actions">
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => {
                      setQuery('')
                      setHideSmall(false)
                      setTypeFilter(null)
                    }}
                  >
                    {view === 'image' ? 'Reset filters' : 'Clear filter'}
                  </button>
                </div>
              </div>
            ) : (
              <p className="empty">No {view === 'image' ? 'images' : 'documents'} found on this page.</p>
            )}

            {view === 'image' && origin && (
              <div className="site-footer">
                <label className="site-toggle">
                  <input
                    type="checkbox"
                    checked={siteEnabled}
                    disabled={!settings.overlay}
                    onChange={(e) => origin && void setSite(origin, e.target.checked)}
                  />
                  <span>Show download button on {hostOf(origin)}</span>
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
          </>
        )}

        {view === 'history' && (
          <HistoryPanel
            jobs={jobs}
            history={history}
            progress={progress}
            inFlightUrls={inFlightUrls}
            onAnnounce={setAnnouncement}
            onCleared={() => tabRefs.current.history?.focus()}
          />
        )}

        {view === 'settings' && <SettingsPanel settings={settings} save={saveSettings} sites={sites} setSite={setSite} />}
      </section>
    </main>
  )
}
