import type { DownloadError, Kind } from './types'

export const IMAGE_EXT = /\.(jpe?g|png|gif|webp|avif|svg|bmp|ico|tiff?|jxl|heic)$/i
export const DOC_EXT = /\.(pdf|docx?|xlsx?|pptx?|od[tsp]|rtf|txt|csv|epub)$/i

/** Resolve against base, drop the fragment; keep the query (signed URLs need it). URL() already lowercases host and drops default ports. */
export function normalizeUrl(raw: string | null | undefined, base: string): string | null {
  if (!raw) return null
  try {
    const u = new URL(raw.trim(), base)
    if (u.protocol === 'data:') return /^data:image\//i.test(u.href) ? u.href : null
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    u.hash = ''
    return u.href
  } catch {
    return null
  }
}

/** Parse a srcset into candidates; score = w or x descriptor value (default 1).
 * ponytail: data: URIs with commas inside srcset aren't split correctly; they're rare in srcset. */
export function parseSrcset(s: string): { url: string; score: number }[] {
  const out: { url: string; score: number }[] = []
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
    const m = /^([\d.]+)[wxh]$/.exec(desc)
    if (url) out.push({ url, score: m ? Number(m[1]) : 1 })
  }
  return out
}

export function pickLargest(s: string): string | undefined {
  return parseSrcset(s).sort((a, b) => b.score - a.score)[0]?.url
}

export function sanitizeFilename(name: string): string {
  return name
    // oxlint-disable-next-line no-control-regex -- control chars are exactly what must be stripped
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 150)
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
  'application/pdf': 'pdf', 'application/msword': 'doc', 'text/plain': 'txt', 'text/csv': 'csv', 'application/rtf': 'rtf',
  'application/epub+zip': 'epub', 'application/vnd.ms-excel': 'xls', 'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
}

/** Append an extension from the MIME type when the name has none. */
export function ensureExt(name: string, mime: string | undefined): string {
  if (/\.[a-z0-9]{2,5}$/i.test(name)) return name
  const ext = mime && MIME_EXT[mime.split(';')[0]!.trim().toLowerCase()]
  return ext ? `${name}.${ext}` : name
}

/** HTML instead of a file (login wall, error page) is the common failure; images must also be image/*. */
export function mimeMatches(kind: Kind, mime: string | undefined): boolean {
  if (!mime) return true
  const m = mime.toLowerCase()
  if (m.startsWith('text/html') || m.startsWith('application/xhtml')) return false
  return kind === 'document' || m.startsWith('image/') || m.startsWith('application/octet-stream') || m.startsWith('binary/')
}

/** ponytail: heuristic param list for signed/expiring URLs; extend as cases appear. */
export function isSignedUrl(url: string): boolean {
  return /[?&](x-amz-expires|x-amz-signature|x-goog-expires|x-goog-signature|expires|exp|sig|signature|token|se|oh|oe)=/i.test(url)
}

/** Everand: paywalled books and audiobooks, so nothing there is publicly downloadable (docs/01). */
export function isRestrictedHost(host: string): boolean {
  return /(^|\.)everand\.com$/i.test(host)
}

/** Scribd's family of hosts: classified from public signals. Scribd itself serves public page images, which we do download. */
export function isScribdFamily(host: string): boolean {
  return /(^|\.)(scribd\.com|scribdassets\.com|everand\.com)$/i.test(host)
}

/** Policy check the service worker runs on every request, whatever the sender claims. */
export function policyError(url: string, pageUrl: string): DownloadError | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return 'unsupported-url'
  }
  if (u.protocol === 'data:') return /^data:image\//i.test(url) ? null : 'unsupported-url'
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'unsupported-url'
  let pageHost = ''
  try {
    pageHost = new URL(pageUrl).hostname
  } catch {
    /* unknown page: judge by URL alone */
  }
  return isRestrictedHost(u.hostname) || isRestrictedHost(pageHost) ? 'restricted' : null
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
