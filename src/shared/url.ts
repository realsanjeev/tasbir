import { MAX_URL_LENGTH, type DownloadError, type Kind } from './types'

export const IMAGE_EXT = /\.(jpe?g|png|gif|webp|avif|svg|bmp|ico|tiff?|jxl|heic)$/i
export const VIDEO_EXT = /\.(mp4|webm|m4v|mov|ogv)$/i
export const DOC_EXT = /\.(pdf|docx?|xlsx?|pptx?|od[tsp]|rtf|txt|csv|epub)$/i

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

export interface SrcsetEntry {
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

export function sanitizeFilename(name: string): string {
  return name
    // oxlint-disable-next-line no-control-regex -- control chars are exactly what must be stripped
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 150)
    .replace(/[.\s]+$/g, '')
}

export function sanitizeFolder(folder: string): string {
  return folder.split(/[/\\]/).map(sanitizeFilename).filter(Boolean).join('/')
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
  if (!mime) return true
  const m = mime.split(';')[0]!.trim().toLowerCase()
  if (m === 'text/html' || m.startsWith('application/xhtml')) return false
  if (kind === 'document') return true
  if (m.startsWith('image/') || m.startsWith('video/') || m === 'application/octet-stream' || m.startsWith('binary/')) return true
  // Some servers send SVGs as application/xml or text/xml.
  if ((m === 'application/xml' || m === 'text/xml') && nameOrUrl && /\.svg(?:$|[?#])/i.test(nameOrUrl)) return true
  return false
}

/** shortcut: heuristic param list for signed/expiring URLs; extend as cases appear. */
export function isSignedUrl(url: string): boolean {
  return /[?&](x-amz-expires|x-amz-signature|x-goog-expires|x-goog-signature|expires|exp|sig|signature|token|se|oh|oe)=/i.test(url)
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

/** Server's own name, or a bare page number: use our fallback name. */
const GENERIC_NAME = /^(\d+|(download|image|file|index|unnamed|untitled)?)(\.\w+)?$/i

/** Choose a clean filename (with extension from MIME and optional Downloads subfolder). */
export function pickFilename(serverName: string, fallbackName: string, mime: string | undefined, folder = ''): string {
  const base = serverName.split(/[/\\]/).pop() ?? ''
  const name = ensureExt(sanitizeFilename(GENERIC_NAME.test(base) ? fallbackName : base) || 'download', mime)
  const dir = sanitizeFolder(folder)
  return dir ? `${dir}/${name}` : name
}

/** Clean `.zip` archive filename derived from the page title or host. */
export function archiveFilename(pageTitle: string, pageUrl: string): string {
  let host = ''
  try {
    host = new URL(pageUrl).hostname
  } catch {
    /* ignore */
  }
  const stem = sanitizeFilename(pageTitle).slice(0, 100).replace(/[.\s]+$/g, '') || sanitizeFilename(host) || 'downloads'
  return stem.toLowerCase().endsWith('.zip') ? stem : `${stem}.zip`
}
