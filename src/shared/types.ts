export type Kind = 'image' | 'document'

export interface Resource {
  url: string
  kind: Kind
  filename: string
  /** Natural size when known (images). */
  width?: number
  height?: number
}

/** Scribd classes from docs/01-scribd-feasibility.md §5, plus `page` for non-document Scribd pages. */
export type ScribdClass = 'downloadable' | 'preview' | 'auth' | 'payment' | 'protected' | 'page'

export interface Classification {
  site: 'scribd'
  cls: ScribdClass
  title: string
  officialUrl: string
  message: string
  pageCount?: number
}

export interface ScanResult {
  page: { url: string; title: string }
  classification: Classification | null
  resources: Resource[]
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
  | 'disk'
  | 'cancelled'
  | 'restricted'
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
  disk: 'Couldn’t save the file',
  cancelled: 'Cancelled',
  restricted: 'Restricted by the site’s access policy',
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
}

export type Position = 'top-right' | 'top-left' | 'bottom-right' | 'bottom-left'

export interface Settings {
  /** Global switch for the in-page image button. */
  overlay: boolean
  /** Minimum rendered size (px, both sides) for the in-page button. */
  minSize: number
  position: Position
  /** Origins where the in-page button is turned off (`sites[origin] === false`). */
  sites: Record<string, boolean>
  /** Optional subfolder inside the Downloads folder; empty = Downloads root. */
  folder: string
}

export const DEFAULT_SETTINGS: Settings = { overlay: true, minSize: 100, position: 'top-right', sites: {}, folder: '' }

export const HISTORY_CAP = 200
export const CONCURRENCY = 3

export type Msg =
  | { type: 'scan'; minSize: number }
  | { type: 'reveal' }
  | { type: 'downloadFocused' }
  | { type: 'getShortcut' }
  | { type: 'download'; items: DownloadRequest[]; origin: 'popup' | 'overlay' }
  | { type: 'jobUpdate'; url: string; state: JobState; error?: DownloadError }

const TYPES = new Set<Msg['type']>(['scan', 'reveal', 'downloadFocused', 'getShortcut', 'download', 'jobUpdate'])

const isRequest = (r: unknown): r is DownloadRequest => {
  const x = r as DownloadRequest
  return (
    typeof x === 'object' && x !== null &&
    typeof x.url === 'string' && x.url.length < 100_000 &&
    (x.kind === 'image' || x.kind === 'document') &&
    typeof x.filename === 'string' && typeof x.pageUrl === 'string'
  )
}

/** Guard at every onMessage boundary; messages from content scripts are untrusted. */
export function isMsg(m: unknown): m is Msg {
  const x = m as Msg
  if (typeof x !== 'object' || x === null || !TYPES.has(x.type)) return false
  if (x.type === 'download') return Array.isArray(x.items) && x.items.length <= 1000 && x.items.every(isRequest) && (x.origin === 'popup' || x.origin === 'overlay')
  if (x.type === 'scan') return typeof x.minSize === 'number'
  return true
}

export async function getSettings(): Promise<Settings> {
  const { settings } = await chrome.storage.sync.get('settings')
  return { ...DEFAULT_SETTINGS, ...(settings as Partial<Settings> | undefined) }
}
