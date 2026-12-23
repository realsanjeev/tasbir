import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { DEFAULT_SETTINGS, ERROR_TEXT, MAX_ZIP_FILES, type Job, type Msg, type Post, type Resource, type ScanResult, type Settings, type Sites } from '../shared/types'
import { fetchViaPage } from '../shared/pageFetch'
import { DOC_EXT, archiveFilename } from '../shared/url'
import { fileType, formatBytes, hostOf } from './format'
import { HistoryPanel } from './HistoryPanel'
import { showDownload, targetTabId, useStored } from './hooks'
import { Icon } from './Icon'
import { Row, Thumb } from './ResourceRow'
import { mergeScans } from './scan'
import { SettingsPanel, type SettingsSave } from './SettingsPanel'

/** Popup lists more than the overlay does, but still skips icons and tracking pixels. */
const POPUP_MIN_SIZE = 32
const SMALL_IMAGE_PX = 200
const HEAD_LIMIT = 40
/** Rows rendered per page; large galleries otherwise mount thousands of thumbnails at once. */
const PAGE_SIZE = 100

type SortKey = 'default' | 'name' | 'type' | 'size' | 'dimensions'
const SORT_OPTIONS: [SortKey, string][] = [
  ['default', 'Page order'],
  ['name', 'Name'],
  ['type', 'Type'],
  ['size', 'Size'],
  ['dimensions', 'Dimensions'],
]

/**
 * Scan every frame, top frame first. Content scripts expose `__tasbirScan` in their isolated world, which is
 * the same world `chrome.scripting.executeScript` uses. Chrome skips frames it can't access and only rejects
 * when the page itself is off-limits.
 */
async function scanTab(tabId: number): Promise<ScanResult> {
  const target = { tabId, allFrames: true }
  await chrome.scripting.executeScript({ target, files: ['content.js'] })
  const merged = mergeScans(await chrome.scripting.executeScript({
    target,
    func: (minSize: number) => {
      const w = globalThis as typeof globalThis & { __tasbirScan?: (minSize: number) => unknown }
      return w.__tasbirScan?.(minSize) ?? null
    },
    args: [POPUP_MIN_SIZE],
  }))
  if (!merged) throw new Error('No frame returned a scan')
  return merged
}

/** Have the page's content script ask the site for the whole post; null when it can't. */
async function fetchPost(tabId: number, post: Post): Promise<Post | null> {
  try {
    const [top] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (p: Post) => (globalThis as typeof globalThis & { __tasbirFetchPost?: (post: Post) => Promise<Post> }).__tasbirFetchPost?.(p) ?? null,
      args: [post],
    })
    return top?.result ?? null
  } catch {
    return null // tab closed or navigated away
  }
}

function isSmall(r: Resource, dims: Record<string, [number, number]>): boolean {
  const w = r.width || dims[r.url]?.[0] || 0
  const h = r.height || dims[r.url]?.[1] || 0
  return (w > 0 && w < SMALL_IMAGE_PX) || (h > 0 && h < SMALL_IMAGE_PX)
}

const FETCHING_POST = 'Getting the full-size photos… Keep this window open.'

/** Shared: localeCompare() with options builds a new collator for every comparison. */
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

const canProbeHead = (r: Resource) => {
  if (!r.url.startsWith('http')) return false
  if (r.kind === 'image') return true
  try {
    return DOC_EXT.test(new URL(r.url).pathname)
  } catch {
    return false
  }
}

type Tab = 'image' | 'document' | 'history'
type View = Tab | 'settings'

export function App() {
  const [tabId, setTabId] = useState<number>()
  const [scan, setScan] = useState<ScanResult | null>(null)
  const [scanning, setScanning] = useState(true)
  const [scanError, setScanError] = useState<string | null>(null)
  const [view, setView] = useState<View>('image')
  /** The last tab shown: where closing Settings returns to. */
  const [tab, setTab] = useState<Tab>('image')
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<SortKey>('default')
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE)
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [hideSmall, setHideSmall] = useState(false)
  const [typeFilter, setTypeFilter] = useState<string | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [sizes, setSizes] = useState<Record<string, number>>({})
  const [dims, setDims] = useState<Record<string, [number, number]>>({})
  const [progress, setProgress] = useState<Record<number, [number, number]>>({})
  const [fetchingPost, setFetchingPost] = useState(false)
  const [packingZip, setPackingZip] = useState(false)
  const packingZipRef = useRef(false)
  const [zipError, setZipError] = useState<string | null>(null)
  /** Id of the ZIP job this popup started; its history entry drives the Saved/failed banner. */
  const [zipWatch, setZipWatch] = useState<string | null>(null)
  const [announcement, setAnnouncement] = useState('')
  const scanSeq = useRef(0)
  const probedUrls = useRef<Set<string>>(new Set())
  const selectAllRef = useRef<HTMLInputElement>(null)
  const tabRefs = useRef<Record<Tab, HTMLButtonElement | null>>({ image: null, document: null, history: null })

  const jobs = useStored<Job[]>('session', 'jobs', [])
  const history = useStored<Job[]>('local', 'history', [])
  const layout = useStored<'grid' | 'list'>('local', 'layout', 'grid')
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
      const result = await scanTab(id)
      if (seq !== scanSeq.current) return
      setScan(result)
      setSelected(new Set())
      setHideSmall(false)
      setTypeFilter(null)
      setQuery('')
      setZipError(null)
      setZipWatch(null)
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
      setScanError('This page can’t be scanned. Browser pages and extension stores are off-limits to extensions.')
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

  const resetSettings = useCallback(async () => {
    settingsRef.current = DEFAULT_SETTINGS
    await chrome.storage.sync.set({ settings: DEFAULT_SETTINGS })
  }, [])

  const clearSites = useCallback(async () => {
    sitesRef.current = {}
    await chrome.storage.local.set({ sites: {} })
  }, [])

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

  const activeZip = useMemo(() => jobs.find((j) => j.url.startsWith('zip:') || j.url.startsWith('blob:')), [jobs])
  const finishedZip = useMemo(() => (zipWatch && !activeZip ? history.find((j) => j.id === zipWatch) : undefined), [zipWatch, activeZip, history])

  const zipFail = (text: string) => {
    setZipError(text)
    setAnnouncement(text)
  }

  const dismissZipNotice = () => {
    setZipError(null)
    setZipWatch(null)
  }

  const showZipFile = async (j: Job) => {
    if (j.downloadId === undefined) return
    const result = await showDownload(j.downloadId)
    if (result !== 'ok') zipFail(result === 'missing' ? `${j.filename}: File was moved or deleted` : `${j.filename}: Couldn’t open file location`)
  }

  const downloadZip = useCallback((items: Resource[]) => {
    if (!pageUrl || packingZipRef.current) return
    // Skip anything already queued/downloading so a ZIP click cannot duplicate work.
    const fresh = items.filter((r) => !inFlightUrls.has(r.url))
    if (!fresh.length) return
    if (fresh.length > MAX_ZIP_FILES) {
      zipFail(`Too many items for one ZIP (max ${MAX_ZIP_FILES}). Turn off ZIP bundling or select fewer.`)
      return
    }
    // One remaining item is cheaper as a normal download (and avoids a pointless archive).
    if (fresh.length === 1) {
      download(fresh)
      return
    }
    packingZipRef.current = true
    setPackingZip(true)
    setZipError(null)
    setZipWatch(null)
    const archiveName = archiveFilename(pageTitle, pageUrl)
    const msg: Msg = {
      type: 'downloadZip',
      archiveName,
      items: fresh.map((r) => ({ url: r.url, kind: r.kind, filename: r.filename, pageUrl })),
    }
    // The worker answers with the new job's id, or true when a ZIP for this page is already packing.
    void chrome.runtime.sendMessage(msg).catch(() => false).then((res: unknown) => {
      if (typeof res === 'string' || res === true) {
        if (typeof res === 'string') setZipWatch(res)
        setAnnouncement(`Packing ${fresh.length} items into ${archiveName}.`)
      } else {
        packingZipRef.current = false
        setPackingZip(false)
        zipFail(`Couldn’t start packing ${archiveName}.`)
      }
    })
  }, [download, inFlightUrls, pageTitle, pageUrl])

  const downloadPost = async (post: Post) => {
    let full = post
    if (post.fetchable && settings.googleOriginal && tabId !== undefined) {
      setFetchingPost(true)
      setAnnouncement(FETCHING_POST)
      full = (await fetchPost(tabId, post)) ?? post
      setFetchingPost(false)
      setScan((s) => (s?.post === post ? { ...s, post: full } : s))
    }
    if (settings.zipBulk) downloadZip(full.photos)
    else download(full.photos)
  }

  const downloadOne = useCallback((r: Resource) => download([r]), [download])

  const copyUrl = useCallback((r: Resource) => {
    return navigator.clipboard.writeText(r.url).then(() => true, () => false).then((ok) => {
      setAnnouncement(ok ? `Copied link to ${r.filename}.` : `Couldn’t copy the link to ${r.filename}.`)
      return ok
    })
  }, [])

  const loadPreview = useCallback(
    async (url: string) => (pageUrl ? fetchViaPage({ url, kind: 'image', pageUrl }, { tabId, preview: true }) : null),
    [pageUrl, tabId],
  )

  const openUrl = useCallback((r: Resource) => {
    void chrome.tabs.create({ url: r.url }).then(
      () => setAnnouncement(`Opened ${r.filename} in a new tab.`),
      () => setAnnouncement(`Couldn’t open ${r.filename}.`),
    )
  }, [])

  const post = scan?.post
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
  const isFiltered = trimmedQuery !== '' || (view === 'image' && (hideSmall || typeFilter !== null))
  const shown = useMemo(() => {
    const filtered = kindResources.filter((r) => {
      if (view === 'image') {
        if (typeFilter && fileType(r) !== typeFilter) return false
        if (hideSmall && isSmall(r, dims)) return false
      }
      if (trimmedQuery) {
        const haystack = `${r.filename} ${fileType(r)}`.toLowerCase()
        if (!haystack.includes(trimmedQuery)) return false
      }
      return true
    })
    if (sort === 'default') return filtered

    const areaOf = (r: Resource) => {
      const d = r.width && r.height ? [r.width, r.height] : dims[r.url]
      return d ? (d[0] ?? 0) * (d[1] ?? 0) : 0
    }
    const byName = (a: Resource, b: Resource) => collator.compare(a.filename, b.filename)
    // Largest first; unknown (0) values sort last.
    const desc = (f: (r: Resource) => number) => (a: Resource, b: Resource) => (f(b) || -1) - (f(a) || -1) || byName(a, b)
    if (sort === 'name') return filtered.toSorted(byName)
    if (sort === 'type') return filtered.toSorted((a, b) => fileType(a).localeCompare(fileType(b)) || byName(a, b))
    return filtered.toSorted(sort === 'size' ? desc((r) => sizes[r.url] ?? 0) : desc(areaOf))
  }, [kindResources, view, typeFilter, hideSmall, dims, trimmedQuery, sort, sizes])
  const visible = useMemo(() => shown.slice(0, visibleCount), [shown, visibleCount])
  const remaining = shown.length - visible.length

  useEffect(() => {
    setVisibleCount(PAGE_SIZE)
  }, [scan, view, query, hideSmall, typeFilter, sort])
  const shownSelected = useMemo(() => shown.filter((r) => selected.has(r.url)), [shown, selected])
  const bulkTargets = shownSelected.length ? shownSelected : shown
  const bulkActionable = useMemo(() => bulkTargets.filter((r) => !inFlightUrls.has(r.url)), [bulkTargets, inFlightUrls])
  const zipMode = settings.zipBulk && bulkTargets.length > 1
  const zipBusy = packingZip || activeZip !== undefined
  const activeCount = jobs.length
  const grid = view === 'image' && layout !== 'list'
  const canFilter = view === 'image' && kindResources.length > 1 && (hasSmallImages || hideSmall || imageTypes.length > 1)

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
    if (next !== 'settings') setTab(next)
    setQuery('')
    setHideSmall(false)
    setTypeFilter(null)
    setSort('default')
  }

  const onTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    let nextIdx: number | null = null
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length
    else if (e.key === 'Home') nextIdx = 0
    else if (e.key === 'End') nextIdx = tabs.length - 1
    if (nextIdx === null) return
    e.preventDefault()
    const next = tabs[nextIdx]![0]
    switchView(next)
    tabRefs.current[next]?.focus()
  }

  const isResourceView = view === 'image' || view === 'document'
  const tabs: [Tab, string][] = [
    ['image', `Images (${counts.image})`],
    ['document', `Documents (${counts.document})`],
    ['history', 'History'],
  ]

  const siteEnabled = settings.overlay && (origin ? sites[origin] !== false : true)

  return (
    <main>
      <header>
        <img src="/icons/icon48.png" alt="" width="28" height="28" />
        <div className="brand">
          <h1>Tasbir</h1>
          {pageUrl && hostOf(pageUrl) && <p title={pageTitle}>{hostOf(pageUrl)}</p>}
        </div>
        <button
          type="button"
          className={`icon${scanning ? ' busy' : ''}`}
          disabled={scanning}
          aria-busy={scanning}
          aria-label="Rescan"
          title={scanning ? 'Scanning…' : 'Rescan'}
          onClick={() => void rescan()}
        >
          <Icon name="rescan" />
        </button>
        <button
          id="settings-button"
          type="button"
          className={`icon${view === 'settings' ? ' filtering' : ''}`}
          aria-label="Settings"
          aria-pressed={view === 'settings'}
          title={view === 'settings' ? 'Close settings' : 'Settings'}
          onClick={() => switchView(view === 'settings' ? tab : 'settings')}
        >
          <Icon name="settings" />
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
            tabIndex={tab === v ? 0 : -1}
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

      {scan?.skippedData && view === 'image' && (
        <p className="notice info" role="status">
          Some inline data images were skipped to keep the scan responsive.
        </p>
      )}

      <section
        id={`panel-${view}`}
        role={view === 'settings' ? 'region' : 'tabpanel'}
        aria-labelledby={view === 'settings' ? 'settings-button' : `tab-${view}`}
        className={`panel${isResourceView || view === 'history' ? ' panel-list' : ''}`}
      >
        {isResourceView && scanError && (
          <div className="empty" role="alert">
            <Icon name="alert" />
            <p>{scanError}</p>
          </div>
        )}

        {isResourceView && scanning && !scan && !scanError && (
          <p className="empty loading" role="status" aria-live="polite">
            <span className="spinner" aria-hidden="true" />
            Scanning page…
          </p>
        )}

        {isResourceView && scan && (
          <>
            {kindResources.length > 1 && (
              <div className="filter-bar">
                <input
                  type="search"
                  className="filter-input"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Filter by name or type…"
                  aria-label={view === 'image' ? 'Filter images' : 'Filter documents'}
                />
                <select
                  className="sort-select"
                  value={sort}
                  onChange={(e) => setSort(e.target.value as SortKey)}
                  aria-label="Sort resources"
                >
                  {SORT_OPTIONS.map(([value, label]) => (
                    <option key={value} value={value}>{label}</option>
                  ))}
                </select>
                {canFilter && (
                  <button
                    type="button"
                    className={`icon${hideSmall || typeFilter ? ' filtering' : ''}`}
                    aria-expanded={filtersOpen}
                    onClick={() => setFiltersOpen((v) => !v)}
                    aria-label={hideSmall || typeFilter ? 'Size and type filters (active)' : 'Size and type filters'}
                    title="Size and type filters"
                  >
                    <Icon name="filter" />
                  </button>
                )}
                {view === 'image' && (
                  <button
                    type="button"
                    className="icon"
                    onClick={() => void chrome.storage.local.set({ layout: grid ? 'list' : 'grid' }).catch(() => {})}
                    aria-label={grid ? 'Show as list' : 'Show as grid'}
                    title={grid ? 'Show as list' : 'Show as grid'}
                  >
                    <Icon name={grid ? 'list' : 'grid'} />
                  </button>
                )}
              </div>
            )}

            {canFilter && filtersOpen && (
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

            {view === 'image' && post && (
              <div className="post-card">
                <div className="post-thumbs" aria-hidden="true">
                  {post.photos.slice(0, 4).map((r) => <Thumb key={r.url} resource={r} small loadPreview={loadPreview} />)}
                </div>
                <div className="post-text">
                  <strong>This post</strong>
                  <p>{post.photos.length} photos{post.complete ? '' : ' so far'}</p>
                </div>
                <button
                  type="button"
                  className={`with-icon${fetchingPost ? ' busy' : ''}`}
                  aria-busy={fetchingPost}
                  disabled={fetchingPost || (settings.zipBulk ? zipBusy : post.photos.every((r) => inFlightUrls.has(r.url)))}
                  onClick={() => void downloadPost(post)}
                >
                  <Icon name={fetchingPost ? 'busy' : 'download'} />
                  Download post
                </button>
                {(fetchingPost || !post.complete) && (
                  <p className="post-hint">
                    {fetchingPost ? FETCHING_POST : post.fetchable && settings.googleOriginal ? 'Downloading it gets the others too.' : 'View the others to add them.'}
                  </p>
                )}
              </div>
            )}

            {shown.length ? (
              <ul className={`list${grid ? ' grid' : ''}`}>
                {visible.map((r) => {
                  const job = statusByUrl.get(r.url)
                  const busy = job?.state === 'queued' || job?.state === 'downloading'
                  const d = r.width && r.height ? [r.width, r.height] : dims[r.url]
                  const info = [fileType(r), d && `${d[0]}×${d[1]}`, formatBytes(sizes[r.url] ?? job?.bytes)].filter(Boolean)
                  const p = job?.downloadId !== undefined ? progress[job.downloadId] : undefined
                  return (
                    <Row
                      key={r.url}
                      r={r}
                      checked={selected.has(r.url)}
                      busy={busy}
                      onCheck={toggle}
                      onDownload={downloadOne}
                      onCopy={copyUrl}
                      onOpen={openUrl}
                      onDims={recordDims}
                      loadPreview={loadPreview}
                      meta={(grid ? info.slice(0, 2) : info).join(' · ')} // a card has no room for all three
                      title={[r.filename, ...info].join(' · ')}
                      job={job}
                      progress={p}
                    />
                  )
                })}
                {remaining > 0 && (
                  <li className="load-more">
                    <button type="button" className="ghost" onClick={() => setVisibleCount((count) => count + PAGE_SIZE)}>
                      Show {Math.min(PAGE_SIZE, remaining)} more ({remaining} remaining)
                    </button>
                  </li>
                )}
              </ul>
            ) : kindResources.length > 0 ? (
              <div className="empty">
                <Icon name={view === 'image' ? 'image' : 'document'} />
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
              <div className="empty">
                <Icon name={view === 'image' ? 'image' : 'document'} />
                <p>No {view === 'image' ? 'images' : 'documents'} found on this page.</p>
                <p className="empty-hint">Content that loads as you scroll appears after a rescan.</p>
              </div>
            )}

            <div className="bottom-bar">
              {zipError ? (
                <div className="notice error zip-banner" role="alert">
                  <span className="zip-banner-text">{zipError}</span>
                  <button type="button" className="link-btn" onClick={dismissZipNotice}>Dismiss</button>
                </div>
              ) : activeZip ? (
                <div className="notice info zip-banner" role="status">
                  <span className="zip-banner-text">
                    {activeZip.url.startsWith('zip:')
                      ? activeZip.zipProgress
                        ? `Packing ${activeZip.filename}… ${activeZip.zipProgress.done}/${activeZip.zipProgress.total}`
                        : `Packing ${activeZip.filename}…`
                      : `Saving ${activeZip.filename}…`}
                  </span>
                  {activeZip.url.startsWith('zip:') && activeZip.zipProgress && activeZip.zipProgress.total > 0 && (
                    <progress max={activeZip.zipProgress.total} value={activeZip.zipProgress.done} aria-label="ZIP packing progress" />
                  )}
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => void chrome.runtime.sendMessage({ type: 'cancel', id: activeZip.id } satisfies Msg).catch(() => {})}
                  >
                    Cancel
                  </button>
                </div>
              ) : finishedZip ? (
                <div
                  className={`notice ${finishedZip.state === 'done' ? 'ok' : 'error'} zip-banner`}
                  role={finishedZip.state === 'done' ? 'status' : 'alert'}
                >
                  <span className="zip-banner-text">
                    {finishedZip.state === 'done'
                      ? `Saved ${finishedZip.filename}`
                      : `${finishedZip.filename}: ${ERROR_TEXT[finishedZip.error ?? 'unknown']}`}
                  </span>
                  <div className="zip-banner-actions">
                    {finishedZip.state === 'done' && finishedZip.downloadId !== undefined && (
                      <button type="button" className="link-btn" onClick={() => void showZipFile(finishedZip)}>
                        Show
                      </button>
                    )}
                    {finishedZip.state === 'failed' && (
                      <button type="button" className="link-btn" onClick={() => switchView('history')}>History</button>
                    )}
                    <button type="button" className="link-btn" onClick={dismissZipNotice}>Dismiss</button>
                  </div>
                </div>
              ) : null}

              {shown.length > 0 && (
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
            </div>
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

        {view === 'settings' && (
          <SettingsPanel
            settings={settings}
            save={saveSettings}
            sites={sites}
            setSite={setSite}
            reset={resetSettings}
            clearSites={clearSites}
          />
        )}
      </section>
    </main>
  )
}
