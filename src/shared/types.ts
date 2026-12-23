export type Kind = 'image' | 'document'

export interface Resource {
  url: string
  kind: Kind
  filename: string
  /** Natural size when known (images). */
  width?: number
  height?: number
  /** Preview image for looping <video> GIFs when the page provides a poster. */
  poster?: string
}

/** The multi-photo post on screen (Instagram, Facebook). */
export interface Post {
  photos: Resource[]
  /** False when only the photos seen so far are known; viewing the others adds them. */
  complete: boolean
  /** The content script can ask the site for all photos at full size (`__tasbirFetchPost`). */
  fetchable?: boolean
}

export interface ScanResult {
  page: { url: string; title: string }
  resources: Resource[]
  /** True when inline data: images were skipped to keep the scan message/storage bounded. */
  skippedData?: boolean
  post?: Post
}

export type DownloadError =
  | 'network'
  | 'timeout'
  | 'forbidden'
  | 'expired'
  | 'not-found'
  | 'server'
  | 'wrong-type'
  | 'unsupported-url'
  | 'too-large'
  | 'rate-limited'
  | 'disk'
  | 'cancelled'
  | 'unknown'

export const ERROR_TEXT: Record<DownloadError, string> = {
  network: 'Network error',
  timeout: 'Timed out',
  forbidden: 'Access denied (403)',
  expired: 'Link expired',
  'not-found': 'File not found or removed',
  server: 'Server error',
  'wrong-type': 'Not a valid file of this type',
  'unsupported-url': 'This link type can’t be downloaded',
  'too-large': 'Too large for ZIP — download individually',
  'rate-limited': 'Rate limited (429)',
  disk: 'Couldn’t save the file',
  cancelled: 'Cancelled',
  unknown: 'Download failed',
}

export type JobState = 'queued' | 'downloading' | 'done' | 'failed'

export interface DownloadRequest {
  url: string
  kind: Kind
  filename: string
  pageUrl: string
}

export interface Job extends DownloadRequest {
  id: string
  state: JobState
  origin: 'popup' | 'overlay'
  time: number
  tabId?: number
  downloadId?: number
  error?: DownloadError
  bytes?: number
  /** ZIP packing progress while the archive is still being fetched. */
  zipProgress?: ZipProgressState
  /** The URL actually downloaded when it differs from `url` (e.g. a Google image at original size); `url` stays what the page showed.
   *  A blob: URL when the server refused the extension and the open page fetched the file. */
  src?: string
}

interface ZipProgressState {
  done: number
  total: number
}

export interface ZipProgressMsg extends ZipProgressState {
  type: 'zipProgress'
  id: string
}

export type Position = 'top-right' | 'top-left' | 'bottom-right' | 'bottom-left'

export interface Settings {
  /** Global switch for the in-page image button. */
  overlay: boolean
  /** Minimum rendered size (px, both sides) for the in-page button. */
  minSize: number
  position: Position
  /** Optional subfolder inside the Downloads folder; empty = Downloads root. */
  folder: string
  /** Bundle multi-file downloads from the popup into a single .zip archive (one Save As prompt). */
  zipBulk: boolean
  /** Show a system notification when a batch finishes (and the popup is closed). */
  notify: boolean
  /** How many direct downloads may run at once (1–6). */
  concurrency: number
  /** Download images hosted by Google (Photos, Blogger, Drive thumbnails) and Facebook at original size instead of the size shown. */
  googleOriginal: boolean
}

export const DEFAULT_SETTINGS: Settings = {
  overlay: true,
  minSize: 100,
  position: 'top-right',
  folder: '',
  zipBulk: true,
  notify: true,
  concurrency: 3,
  googleOriginal: true,
}

/**
 * Origins where the in-page button is turned off (`sites[origin] === false`). Kept in storage.local under
 * its own key: inside the synced settings item it would hit sync's 8 KB per-item cap after ~150 sites.
 */
export type Sites = Record<string, boolean>

export const HISTORY_CAP = 200
export const MAX_RESOURCES = 2000
export const MAX_URL_LENGTH = 2_000_000
/** Inline data: payload budget for the top frame's scan; each iframe gets an eighth (see content/index.ts). */
export const MAX_SCAN_DATA_BYTES = 8 * 1024 * 1024
/** One ZIP selection is capped so the offscreen document cannot exhaust memory or produce a ZIP32 overflow. */
export const MAX_ZIP_FILES = 500
export const MAX_ZIP_BYTES = 1024 * 1024 * 1024

export type Msg =
  | { type: 'downloadFocused' }
  | { type: 'getShortcut' }
  | { type: 'sitesChanged' }
  | { type: 'clearHistory' }
  | { type: 'download'; items: DownloadRequest[]; origin: 'popup' | 'overlay' }
  | { type: 'downloadZip'; items: DownloadRequest[]; archiveName: string }
  | { type: 'cancel'; id: string }
  | { type: 'cancelAll' }
  | { type: 'jobUpdate'; url: string; state: JobState; error?: DownloadError }

export type OffscreenMsg =
  | { target: 'offscreen'; type: 'packZip'; id: string; items: DownloadRequest[] }
  | { target: 'offscreen'; type: 'cancelZip'; id: string }
  | { target: 'offscreen'; type: 'revokeBlob'; url: string }
  | { target: 'offscreen'; type: 'toBlob'; data: string }

/** Offscreen → worker: fetch a refused ZIP item through its page (offscreen documents have no tabs/scripting API). */
export interface PageFetchMsg {
  type: 'pageFetch'
  item: DownloadRequest
}

export type OffscreenZipResult =
  | { ok: true; blobUrl: string; size: number; failed: { item: DownloadRequest; error: DownloadError }[] }
  | { ok: false; failed: { item: DownloadRequest; error: DownloadError }[]; error: DownloadError; remaining: number }

const TYPES = new Set<Msg['type']>(['downloadFocused', 'getShortcut', 'sitesChanged', 'clearHistory', 'download', 'downloadZip', 'cancel', 'cancelAll', 'jobUpdate'])

const isRequest = (r: unknown): r is DownloadRequest => {
  const x = r as DownloadRequest
  return (
    typeof x === 'object' && x !== null &&
    typeof x.url === 'string' && x.url.length <= MAX_URL_LENGTH &&
    (x.kind === 'image' || x.kind === 'document') &&
    typeof x.filename === 'string' && typeof x.pageUrl === 'string'
  )
}

/** Guard at every onMessage boundary; messages from content scripts are untrusted. */
export function isMsg(m: unknown): m is Msg {
  const x = m as Msg & { target?: unknown }
  if (typeof x !== 'object' || x === null || x.target !== undefined || !TYPES.has(x.type)) return false
  if (x.type === 'download') return Array.isArray(x.items) && x.items.length <= MAX_RESOURCES && x.items.every(isRequest) && (x.origin === 'popup' || x.origin === 'overlay')
  if (x.type === 'downloadZip') {
    return Array.isArray(x.items) && x.items.length > 0 && x.items.length <= MAX_ZIP_FILES && x.items.every(isRequest) && typeof x.archiveName === 'string' && x.archiveName.length <= 200
  }
  if (x.type === 'cancel') return typeof x.id === 'string' && x.id.length > 0 && x.id.length <= 100
  return true
}

/** Progress comes only from our offscreen document; the worker checks the sender before trusting it. */
export const isZipProgress = (m: unknown): m is ZipProgressMsg => (m as ZipProgressMsg | null)?.type === 'zipProgress'

/** Like progress, only trusted from our offscreen document. */
export const isPageFetch = (m: unknown): m is PageFetchMsg =>
  (m as PageFetchMsg | null)?.type === 'pageFetch' && isRequest((m as PageFetchMsg).item)

export async function getSettings(): Promise<Settings> {
  // Callers (download queue, filenames, overlay) must keep working on defaults if sync storage fails.
  const { settings } = await chrome.storage.sync.get('settings').catch(() => ({ settings: undefined }))
  const merged = { ...DEFAULT_SETTINGS, ...(settings as Partial<Settings> | undefined) }
  return { ...merged, concurrency: Math.max(1, Math.min(6, Math.round(merged.concurrency) || DEFAULT_SETTINGS.concurrency)) }
}
