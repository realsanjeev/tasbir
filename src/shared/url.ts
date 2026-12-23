import { MAX_URL_LENGTH, type DownloadError, type Kind } from './types'

const IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'svg', 'bmp', 'ico', 'tif', 'tiff', 'jxl', 'heic']
const DOC_EXTS = ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'rtf', 'txt', 'csv', 'epub']
/** Every extension the "download linked resource" menu can handle. */
export const LINK_EXTS = [...IMAGE_EXTS, ...DOC_EXTS]
const extRe = (exts: string[], tail: string) => new RegExp(`\\.(?:${exts.join('|')})${tail}`, 'i')

export const IMAGE_EXT = extRe(IMAGE_EXTS, '$')
export const VIDEO_EXT = /\.(mp4|webm|m4v|mov|ogv)$/i
export const DOC_EXT = extRe(DOC_EXTS, '$')
/** Same extensions anywhere in the URL, including viewer/download query parameters. */
export const IMAGE_IN_URL = extRe(IMAGE_EXTS, '(?:[?#&]|$)')
export const DOC_IN_URL = extRe(DOC_EXTS, '(?:[?#&]|$)')

/** Cut to `n` UTF-16 units without leaving half of a surrogate pair (emoji) at the end. */
const cut = (s: string, n: number) => s.slice(0, n).replace(/[\uD800-\uDBFF]$/, '')

/** Resolve against base, drop the fragment; keep the query (signed URLs need it). URL() already lowercases host and drops default ports. */
export function normalizeUrl(raw: string | null | undefined, base: string): string | null {
  if (!raw) return null
  try {
    const u = new URL(raw.trim(), base)
    if (u.protocol === 'data:') return u.href.length <= MAX_URL_LENGTH && /^data:image\//i.test(u.href) ? u.href : null
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    u.hash = ''
    return u.href.length <= MAX_URL_LENGTH ? u.href : null
  } catch {
    return null
  }
}

interface SrcsetEntry {
  url: string
  score: number
  unit: 'w' | 'x'
}

/** Parse a srcset into candidates; score = w or x descriptor value (default 1x). */
export function parseSrcset(s: string): SrcsetEntry[] {
  const out: SrcsetEntry[] = []
  let i = 0
  while (i < s.length) {
    while (i < s.length && /[\s,]/.test(s[i]!)) i++
    let j = i
    while (j < s.length && !/\s/.test(s[j]!)) j++
    let url = s.slice(i, j)
    let desc = ''
    if (url.endsWith(',')) url = url.replace(/,+$/, '')
    else {
      const k = s.indexOf(',', j)
      const end = k < 0 ? s.length : k
      desc = s.slice(j, end).trim()
      j = end
    }
    i = j
    const m = /^(\d+(?:\.\d+)?)([wx])$/.exec(desc)
    if (url) out.push({ url, score: m ? Number(m[1]) : 1, unit: m?.[2] === 'w' ? 'w' : 'x' })
  }
  return out
}

/** Windows device names that cannot be used as a file or folder name, even with an extension. */
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|conin\$|conout\$)$/i
/** Conservative budget for the whole relative path under Downloads (Windows MAX_PATH headroom). */
const MAX_DOWNLOAD_PATH = 200
const MAX_FOLDER_PATH = 160

function protectReserved(name: string): string {
  const dot = name.indexOf('.')
  const base = dot > 0 ? name.slice(0, dot) : name
  if (!WINDOWS_RESERVED.test(base)) return name
  return dot > 0 ? `${base}_${name.slice(dot)}` : `${name}_`
}

export function sanitizeFilename(name: string): string {
  const clean = name
    // oxlint-disable-next-line no-control-regex -- control chars are exactly what must be stripped
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
  return protectReserved(cut(clean, 150).replace(/[.\s]+$/g, ''))
}

const cleanPath = (path: string) => path.split(/[/\\]/).map(sanitizeFilename).filter(Boolean).join('/')

/** Cleaned twice: cutting to length can leave a last segment ending in a dot/space or a reserved name. */
export function sanitizeFolder(folder: string): string {
  return cleanPath(cut(cleanPath(folder), MAX_FOLDER_PATH))
}

/** Last path segment of the URL (decoded, sanitized), else the sanitized fallback. */
export function filenameFromUrl(url: string, fallback = 'download'): string {
  let name = ''
  try {
    const u = new URL(url)
    if (u.protocol !== 'data:') name = decodeURIComponent(u.pathname.split('/').pop() ?? '')
  } catch {
    /* malformed URL or escape: use fallback */
  }
  return sanitizeFilename(name) || sanitizeFilename(fallback) || 'download'
}

const MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif',
  'image/svg+xml': 'svg', 'image/bmp': 'bmp', 'image/x-icon': 'ico', 'image/vnd.microsoft.icon': 'ico', 'image/tiff': 'tif',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/ogg': 'ogv', 'video/quicktime': 'mov',
  'application/pdf': 'pdf', 'application/msword': 'doc', 'text/plain': 'txt', 'text/csv': 'csv', 'application/rtf': 'rtf',
  'application/epub+zip': 'epub', 'application/vnd.ms-excel': 'xls', 'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
}

/** Append an extension from the MIME type when the name has none. */
export function ensureExt(name: string, mime: string | undefined): string {
  if (/\.(?=[a-z0-9]{2,5}$)[a-z0-9]*[a-z][a-z0-9]*$/i.test(name)) return name
  const ext = mime && MIME_EXT[mime.split(';')[0]!.trim().toLowerCase()]
  return ext ? `${name}.${ext}` : name
}

/** HTML instead of a file (login wall, error page) is the common failure; images must also be image/* or video/* (for looping GIFs). */
export function mimeMatches(kind: Kind, mime: string | undefined, nameOrUrl?: string): boolean {
  // Decision: a missing Content-Type is accepted. Many image CDNs omit it, and rejecting those would
  // break valid downloads; the filename extension and the wrong-type check on completion are the safety net.
  if (!mime) return true
  const m = mime.split(';')[0]!.trim().toLowerCase()
  if (m === 'text/html' || m.startsWith('application/xhtml')) return false
  if (kind === 'document') return true
  if (m.startsWith('image/') || m.startsWith('video/') || m === 'application/octet-stream' || m === 'application/binary' || m.startsWith('binary/')) return true
  // Some servers send SVGs as application/xml or text/xml.
  if ((m === 'application/xml' || m === 'text/xml') && nameOrUrl && /\.svg(?:$|[?#])/i.test(nameOrUrl)) return true
  return false
}

/** shortcut: heuristic param list for signed/expiring URLs; extend as cases appear. */
export function isSignedUrl(url: string): boolean {
  return /[?&](x-amz-expires|x-amz-signature|x-goog-expires|x-goog-signature|expires|exp|sig|signature|token|se|oh|oe)=/i.test(url)
}

const GOOGLE_IMAGE_HOST = /(?:^|\.)(?:googleusercontent\.com|ggpht\.com)$/i
/** Google's size spec after `=` in the last path segment, e.g. `=w200-h190-p-k-rw` or `=s96-c`. */
const GOOGLE_SIZE_SPEC = /=[whs]\d+(?:-[a-z0-9]+)*$/i

/**
 * Google image servers (Photos, Blogger, Drive thumbnails) resize by a path suffix; `=s0` asks for the
 * original size and format (no crop, no WebP). Other URLs, and Google URLs without a size spec, are returned as-is.
 */
export function googleOriginalUrl(url: string): string {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return url
  }
  const google = GOOGLE_IMAGE_HOST.test(u.hostname) || (u.hostname === 'drive.google.com' && u.pathname.includes('/drive-usercontent/'))
  if (!google || !GOOGLE_SIZE_SPEC.test(u.pathname)) return url
  u.pathname = u.pathname.replace(GOOGLE_SIZE_SPEC, '=s0')
  u.searchParams.delete('auditContext') // `auditContext=thumbnail`
  return u.href
}

/** Facebook's image server scales down to `ctp`, which its signature doesn't cover; without it comes the size in `cstp`. */
const facebookOriginalUrl = (url: string): string =>
  /^https:\/\/[^/?#]+\.fbcdn\.net\/[^#]*[?&]cstp=/i.test(url) ? url.replace(/&ctp=[^&]*/, '') : url

/** The URL to actually download for a link the page shows. */
export function sourceUrl(url: string, googleOriginal: boolean): string {
  // Dropbox share links open a preview page; dl=1 asks for the file itself.
  if (/^https:\/\/(?:www\.)?dropbox\.com\/(?:s|sh|scl)\//i.test(url) && URL.canParse(url)) {
    const u = new URL(url)
    u.searchParams.set('dl', '1')
    return u.href
  }
  return googleOriginal ? facebookOriginalUrl(googleOriginalUrl(url)) : url
}

/** Policy check the service worker runs on every request, whatever the sender claims. */
export function policyError(url: string): DownloadError | null {
  if (url.length > MAX_URL_LENGTH) return 'unsupported-url'
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return 'unsupported-url'
  }
  if (u.protocol === 'data:') return /^data:image\//i.test(url) ? null : 'unsupported-url'
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'unsupported-url'
  return null
}

/** Map chrome.downloads interrupt reasons onto our taxonomy. */
export function mapInterrupt(reason: string | undefined, url: string): DownloadError {
  if (!reason) return 'unknown'
  if (reason === 'NETWORK_TIMEOUT') return 'timeout'
  if (reason.startsWith('NETWORK_')) return 'network'
  if (reason === 'USER_CANCELED' || reason === 'USER_SHUTDOWN') return 'cancelled'
  if (reason.startsWith('FILE_')) return 'disk'
  const signed = isSignedUrl(url)
  if (reason === 'SERVER_FORBIDDEN' || reason === 'SERVER_UNAUTHORIZED') return signed ? 'expired' : 'forbidden'
  if (reason === 'SERVER_BAD_CONTENT') return signed ? 'expired' : 'not-found'
  if (reason.startsWith('SERVER_')) return signed ? 'expired' : 'server'
  return 'unknown'
}

/** Map an HTTP failure status from fetch() onto the same error taxonomy. */
export function mapHttpStatus(status: number, url: string): DownloadError {
  const signed = isSignedUrl(url)
  if (status === 401 || status === 403) return signed ? 'expired' : 'forbidden'
  if (status === 404 || status === 410) return signed ? 'expired' : 'not-found'
  if (status === 429) return 'rate-limited'
  if (status === 408 || status === 504) return 'timeout'
  if (status >= 500) return signed ? 'expired' : 'server'
  return 'unknown'
}

/** Extract a filename from a Content-Disposition header (supports RFC 5987 filename* and plain filename). */
export function parseContentDisposition(header: string | null): string | null {
  if (!header) return null
  const ext = /filename\*\s*=\s*UTF-8''([^;\r\n]+)/i.exec(header)
  if (ext?.[1]) {
    try {
      return decodeURIComponent(ext[1].trim().replace(/^"|"$/g, ''))
    } catch {
      /* malformed percent-encoding: fall back to plain filename= */
    }
  }
  const plain = /filename\s*=\s*(?:"([^"]+)"|([^;\r\n]+))/i.exec(header)
  return (plain?.[1] ?? plain?.[2])?.trim() || null
}

/** The name the server gives a fetched file: Content-Disposition, else the address it redirected to, else ''. */
export function serverFilename(res: Response, url: string): string {
  return parseContentDisposition(res.headers.get('content-disposition'))
    ?? (res.url.startsWith('http') && res.url !== url ? filenameFromUrl(res.url, '') : '')
}

/** Server's own name, or a bare page number: use our fallback name. */
const GENERIC_NAME = /^(\d+|(download|image|file|index|unnamed|untitled)?)(\.\w+)?$/i

/** Trim a filename to a byte/char budget while keeping its final extension. */
function fitName(name: string, budget: number): string {
  if (name.length <= budget) return name
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 ? name.slice(dot) : ''
  const stem = dot > 0 ? name.slice(0, dot) : name
  return `${cut(stem, Math.max(1, budget - ext.length))}${ext}`
}

/** Choose a clean filename (with extension from MIME and optional Downloads subfolder). */
export function pickFilename(serverName: string, fallbackName: string, mime: string | undefined, folder = ''): string {
  const base = serverName.split(/[/\\]/).pop() ?? ''
  const name = ensureExt(sanitizeFilename(GENERIC_NAME.test(base) ? fallbackName : base) || 'download', mime)
  const dir = sanitizeFolder(folder)
  const budget = Math.max(20, MAX_DOWNLOAD_PATH - dir.length - 1)
  const fitted = fitName(name, budget)
  return dir ? `${dir}/${fitted}` : fitted
}

/** Clean `.zip` archive filename derived from the page title or host. */
export function archiveFilename(pageTitle: string, pageUrl: string): string {
  let host = ''
  try {
    host = new URL(pageUrl).hostname
  } catch {
    /* ignore */
  }
  const stem = cut(sanitizeFilename(pageTitle), 100).replace(/[.\s]+$/g, '') || sanitizeFilename(host) || 'downloads'
  return stem.toLowerCase().endsWith('.zip') ? stem : `${stem}.zip`
}
