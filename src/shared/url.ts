import type { DownloadError, Kind } from './types'

export const IMAGE_EXT = /\.(jpe?g|png|gif|webp|avif|svg|bmp|ico|tiff?|jxl|heic)$/i
export const VIDEO_EXT = /\.(mp4|webm|m4v|mov|ogv)$/i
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

export interface ImageVariantInfo {
  /** Canonical asset key shared by resized/re-encoded variants of the same image. */
  key: string
  /** True when the URL has no explicit downscale/proxy markers. */
  isOriginal: boolean
  /** Explicit pixel density multiplier (e.g. @2x or dpr=2). */
  dpr: number
  /** Largest pixel dimension declared in the URL, or 0 if none. */
  dimHint: number
  /** Estimated pixel area from URL hints (w*h when both exist, else dimHint^2), or 0. */
  areaHint: number
  /** Named size tier (thumb=-3 .. full/orig=3), or 0 if none. */
  namedTier: number
  /** Explicit quality parameter (1–100), or 0 if unspecified. */
  qualityHint: number
}

const NAMED_TIERS: Record<string, number> = {
  thumbnail: -3, thumb: -3,
  xs: -2, small: -2, sm: -2,
  medium: -1, med: -1, md: -1, preview: -1, scaled: -1,
  large: 1, lg: 1,
  xl: 2, xxl: 2, big: 2,
  full: 3, orig: 3, original: 3,
}

const WIDTH_PARAMS = new Set(['w', 'width', 'maxwidth', 'max-w', 'mw', 'imwidth', 'wid', 'sw', 'dw', 'tw'])
const HEIGHT_PARAMS = new Set(['h', 'height', 'maxheight', 'max-h', 'mh', 'imheight', 'hei', 'sh', 'dh', 'th'])
const SIZE_PARAMS = new Set(['resize', 'size', 'sz', 's'])
const FORMAT_VAL = /^(auto|jpe?g|pjpg|png|webp|avif|gif|heic|jxl)$/i
const AUTO_VAL = /^(format|compress|enhance|redeye|webp|avif)(,(format|compress|enhance|redeye|webp|avif))*$/i
const FIT_CROP_VAL = /^(cover|contain|crop|clip|fill|scale|max|min|inside|outside|bounds|pad|thumb|faces|entropy|edges|focalpoint|center|top|bottom|left|right|,|\d)+$/i
const FLAG_PARAMS = new Set(['lossless', 'webp', 'avif', 'strip', 'progressive', 'cs', 'fl', 'ssl'])
const FLAG_VAL = /^(0|1|true|false|srgb|strip|progressive|lossy|all)$/i
const SIG_PARAMS = new Set([
  'x-amz-signature', 'x-amz-expires', 'x-amz-credential', 'x-amz-date',
  'x-amz-signedheaders', 'x-amz-security-token', 'x-amz-algorithm',
  'x-goog-signature', 'x-goog-expires', 'sig', 'signature', 'expires', 'exp',
])

const parseNum = (v: string) => {
  const m = /^(\d+(?:\.\d+)?)(?:px|[whx])?$/i.exec(v.trim())
  return m ? Number(m[1]) : 0
}

/**
 * Compute a canonical key and quality hints for an image URL without mutating the download URL.
 * Two URLs with the same key represent different resolutions/formats of the same underlying asset.
 */
export function parseImageVariant(rawUrl: string): ImageVariantInfo {
  const fallback: ImageVariantInfo = { key: rawUrl, isOriginal: true, dpr: 1, dimHint: 0, areaHint: 0, namedTier: 0, qualityHint: 0 }
  let u: URL
  try {
    u = new URL(rawUrl)
  } catch {
    return fallback
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return fallback

  let isOriginal = true
  let dpr = 1
  let wHint = 0
  let hHint = 0
  let namedTier = 0
  let qualityHint = 0

  const noteW = (n: number) => { if (n > 0) wHint = Math.max(wHint, n) }
  const noteH = (n: number) => { if (n > 0) hHint = Math.max(hHint, n) }
  const noteQ = (n: number) => { if (n > 0 && n <= 100) qualityHint = Math.max(qualityHint, n) }
  const noteDpr = (n: number) => { if (n > 0 && n <= 8) dpr = Math.max(dpr, n) }
  const noteTier = (t: number) => {
    namedTier = t
    if (t < 3) isOriginal = false
  }

  // 1. Unwrap common image optimization proxies.
  if (/(?:^|\/)_next\/image$/i.test(u.pathname) && u.searchParams.has('url')) {
    noteW(parseNum(u.searchParams.get('w') ?? ''))
    noteQ(parseNum(u.searchParams.get('q') ?? ''))
    isOriginal = false
    try {
      u = new URL(u.searchParams.get('url')!, u.origin)
    } catch {
      /* keep proxy URL if inner is malformed */
    }
  } else {
    const cf = /^\/cdn-cgi\/image\/([^/]+)\/(.+)$/i.exec(u.pathname)
    if (cf) {
      isOriginal = false
      for (const pair of cf[1]!.split(',')) {
        const [pk, pv = ''] = pair.split('=')
        const k = pk?.trim().toLowerCase()
        if (k === 'w' || k === 'width') noteW(parseNum(pv))
        else if (k === 'h' || k === 'height') noteH(parseNum(pv))
        else if (k === 'dpr') noteDpr(parseNum(pv))
        else if (k === 'q' || k === 'quality') noteQ(parseNum(pv))
      }
      const target = cf[2]!
      try {
        u = /^https?:\/\//i.test(target) ? new URL(target) : new URL(`/${target}${u.search}`, u.origin)
      } catch {
        /* keep original u */
      }
    } else if (/^i\d\.wp\.com$/i.test(u.hostname)) {
      const wp = /^\/([^/]+\.[^/]+)(\/.*)$/.exec(u.pathname)
      if (wp) {
        try {
          u = new URL(`https://${wp[1]}${wp[2]}${u.search}`)
        } catch {
          /* keep original u */
        }
      }
    }
  }

  const origPathname = u.pathname

  // 2. Normalize Wikimedia thumbnail paths: .../thumb/a/ab/Cat.jpg/320px-Cat.jpg -> .../a/ab/Cat.jpg
  let pathname = u.pathname
  const wiki = /^(.*)\/thumb\/(.+?)\/(\d{2,5})px-[^/]+$/i.exec(pathname)
  if (wiki) {
    noteW(Number(wiki[3]))
    isOriginal = false
    pathname = `${wiki[1]}/${wiki[2]}`
  }

  // 3. Strip CDN transform path segments (Cloudinary w_400,c_fill / ImageKit tr:w-400).
  const segs = pathname.split('/')
  const keptSegs: string[] = []
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!
    const isLast = i === segs.length - 1
    if (!isLast && seg) {
      if (seg.includes('_')) {
        const parts = seg.split(',')
        const isCloudinary =
          parts.every((p) => /^[a-z]{1,3}_[^,/]+$/i.test(p)) &&
          parts.some((p) => /^(w|h|c|q|f|dpr|ar|g|t|fl)_/i.test(p))
        if (isCloudinary) {
          isOriginal = false
          for (const p of parts) {
            const m = /^([a-z]{1,3})_(.+)$/i.exec(p)
            if (!m) continue
            const tk = m[1]!.toLowerCase()
            if (tk === 'w') noteW(parseNum(m[2]!))
            else if (tk === 'h') noteH(parseNum(m[2]!))
            else if (tk === 'dpr') noteDpr(parseNum(m[2]!))
            else if (tk === 'q') noteQ(parseNum(m[2]!))
          }
          continue
        }
      }
      if (seg.startsWith('tr:')) {
        isOriginal = false
        for (const p of seg.slice(3).split(',')) {
          const m = /^([a-z]+)-(.+)$/i.exec(p)
          if (!m) continue
          const tk = m[1]!.toLowerCase()
          if (tk === 'w') noteW(parseNum(m[2]!))
          else if (tk === 'h') noteH(parseNum(m[2]!))
          else if (tk === 'dpr') noteDpr(parseNum(m[2]!))
          else if (tk === 'q') noteQ(parseNum(m[2]!))
        }
        continue
      }
    }
    keptSegs.push(seg)
  }

  // 4. Normalize filename: strip Google =w400-h300 / =s0, raster extension, Amazon / @2x / WxH / width / named suffixes.
  let last = keptSegs.pop() ?? ''
  const gcdn = /^(.+?)=([whs]\d+(?:-[a-z0-9]+)*)$/i.exec(last)
  if (gcdn) {
    last = gcdn[1]!
    const spec = gcdn[2]!
    if (/^s0(?:$|-[a-z])/i.test(spec)) {
      namedTier = 3
    } else {
      isOriginal = false
      const gw = /(?:^|-)w(\d+)/i.exec(spec)
      const gh = /(?:^|-)h(\d+)/i.exec(spec)
      const gs = /(?:^|-)s(\d+)/i.exec(spec)
      if (gw) noteW(Number(gw[1]))
      if (gh) noteH(Number(gh[1]))
      if (gs) noteW(Number(gs[1]))
    }
  }

  let stem = last
  let keptExt = ''
  const raster = /^(.*)\.(jpe?g|png|webp|avif|jxl|heic)$/i.exec(last)
  if (raster) {
    stem = raster[1]!
  } else {
    const other = /^(.*)\.(svg|gif|bmp|ico|tiff?|mp4|webm|m4v|mov|ogv)$/i.exec(last)
    if (other) {
      stem = other[1]!
      keptExt = `.${other[2]!.toLowerCase()}`
    }
  }

  for (let pass = 0; pass < 3; pass++) {
    if (stem.includes('._')) {
      const amz = /^(.+)\._([A-Z0-9_,]+)_$/i.exec(stem)
      if (amz) {
        isOriginal = false
        for (const m of amz[2]!.matchAll(/(?:SL|SX|SY|UX|UY|SR|SS|CR|US)(\d{2,5})/gi)) noteW(Number(m[1]))
        stem = amz[1]!
        continue
      }
    }
    if (stem.includes('@')) {
      const dens = /^(.+)@([1-4](?:\.\d+)?)x$/i.exec(stem)
      if (dens) {
        noteDpr(Number(dens[2]))
        stem = dens[1]!
        continue
      }
    }
    if (!stem.includes('-') && !stem.includes('_')) break
    const wxh = /^(.+)[-_](\d{2,5})x(\d{2,5})$/i.exec(stem)
    if (wxh) {
      isOriginal = false
      noteW(Number(wxh[2]))
      noteH(Number(wxh[3]))
      stem = wxh[1]!
      continue
    }
    const ww = /^(.+)[-_](\d{2,5})w$/i.exec(stem)
    if (ww) {
      isOriginal = false
      noteW(Number(ww[2]))
      stem = ww[1]!
      continue
    }
    const named = /^(.+)[-_](thumbnail|thumb|small|sm|medium|med|md|preview|scaled|large|lg|xxl|xl|big|original|orig|full)$/i.exec(stem)
    if (named) {
      noteTier(NAMED_TIERS[named[2]!.toLowerCase()]!)
      stem = named[1]!
      continue
    }
    break
  }
  keptSegs.push(stem + keptExt)

  // 5. Strip resize/format/quality query parameters while preserving identity parameters.
  let strippedTransform = false
  const keptParams: [string, string][] = []
  for (const [rawK, rawV] of u.searchParams.entries()) {
    const k = rawK.toLowerCase()
    const v = rawV.trim()
    const vl = v.toLowerCase()
    if (WIDTH_PARAMS.has(k) && (parseNum(v) > 0 || vl === 'auto')) {
      noteW(parseNum(v))
      isOriginal = false
      strippedTransform = true
      continue
    }
    if (HEIGHT_PARAMS.has(k) && (parseNum(v) > 0 || vl === 'auto')) {
      noteH(parseNum(v))
      isOriginal = false
      strippedTransform = true
      continue
    }
    if (SIZE_PARAMS.has(k)) {
      const pair = /^(\d{2,5})[,x](\d{2,5})$/i.exec(v)
      if (pair) {
        noteW(Number(pair[1]))
        noteH(Number(pair[2]))
        isOriginal = false
        strippedTransform = true
        continue
      }
      if (/^\d{2,5}$/.test(v)) {
        noteW(Number(v))
        isOriginal = false
        strippedTransform = true
        continue
      }
      if (vl in NAMED_TIERS) {
        noteTier(NAMED_TIERS[vl]!)
        strippedTransform = true
        continue
      }
    }
    if (k === 'name') {
      const pair = /^(\d{2,5})x(\d{2,5})$/i.exec(v)
      if (pair) {
        noteW(Number(pair[1]))
        noteH(Number(pair[2]))
        isOriginal = false
        strippedTransform = true
        continue
      }
      if (vl in NAMED_TIERS) {
        noteTier(NAMED_TIERS[vl]!)
        strippedTransform = true
        continue
      }
    }
    if ((k === 'dpr' || k === 'scale' || k === 'zoom') && parseNum(v) > 0) {
      noteDpr(parseNum(v))
      strippedTransform = true
      continue
    }
    if ((k === 'q' || k === 'quality' || k === 'qlty') && (parseNum(v) > 0 || vl === 'auto')) {
      noteQ(parseNum(v))
      strippedTransform = true
      continue
    }
    if ((k === 'fm' || k === 'fmt' || k === 'format' || k === 'f') && FORMAT_VAL.test(v)) {
      strippedTransform = true
      continue
    }
    if (k === 'auto' && AUTO_VAL.test(v)) {
      strippedTransform = true
      continue
    }
    if ((k === 'fit' || k === 'crop') && FIT_CROP_VAL.test(v)) {
      strippedTransform = true
      continue
    }
    if (FLAG_PARAMS.has(k) && FLAG_VAL.test(v)) {
      strippedTransform = true
      continue
    }
    keptParams.push([k, rawV])
  }

  const finalParams = (strippedTransform || IMAGE_EXT.test(origPathname) || VIDEO_EXT.test(origPathname))
    ? keptParams.filter(([k]) => !SIG_PARAMS.has(k))
    : keptParams
  finalParams.sort(([ka, va], [kb, vb]) => (ka < kb ? -1 : ka > kb ? 1 : va < vb ? -1 : va > vb ? 1 : 0))
  const qs = finalParams.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')
  const key = `${u.host}${keptSegs.join('/')}${qs ? `?${qs}` : ''}`

  const dimHint = Math.max(wHint, hHint)
  const areaHint = wHint > 0 && hHint > 0 ? wHint * hHint : dimHint > 0 ? dimHint * dimHint : 0
  return { key, isOriginal, dpr, dimHint, areaHint, namedTier, qualityHint }
}

export function imageAssetKey(url: string): string {
  return parseImageVariant(url).key
}

export interface QualityCandidate {
  url: string
  variant: ImageVariantInfo
  /** True pixel width of `url` itself (e.g. img.naturalWidth when url === currentSrc), or 0 if unknown. */
  actualWidth?: number
  /** True pixel height of `url` itself, or 0 if unknown. */
  actualHeight?: number
  /** Explicit srcset `w` descriptor width, or 0 if none. */
  srcsetWidth?: number
}

/**
 * Compare two variants of the same image. Returns > 0 if `a` is higher quality than `b`,
 * < 0 if `b` is higher quality, and 0 if tied.
 */
export function compareImageQuality(a: QualityCandidate, b: QualityCandidate): number {
  const aw = a.actualWidth ?? 0
  const ah = a.actualHeight ?? 0
  const bw = b.actualWidth ?? 0
  const bh = b.actualHeight ?? 0

  const effDim = (c: QualityCandidate, w: number, h: number) => {
    if (c.variant.dimHint > 0) return c.variant.dimHint * c.variant.dpr
    if ((c.srcsetWidth ?? 0) > 0) return c.srcsetWidth!
    if (w > 0 || h > 0) return Math.max(w, h)
    return 0
  }
  const effArea = (c: QualityCandidate, w: number, h: number) => {
    if (c.variant.areaHint > 0) return c.variant.areaHint * c.variant.dpr * c.variant.dpr
    if (w > 0 && h > 0) return w * h
    const d = effDim(c, w, h)
    return d > 0 ? d * d : 0
  }

  const aDim = effDim(a, aw, ah)
  const bDim = effDim(b, bw, bh)

  // Unresized original (e.g. /photo.jpg or ?name=orig) beats a downscaled/proxied variant,
  // unless the original's actual loaded size is known to be smaller than the variant's size.
  const aOrig = a.variant.isOriginal && a.variant.dimHint === 0 && a.variant.namedTier >= 0
  const bOrig = b.variant.isOriginal && b.variant.dimHint === 0 && b.variant.namedTier >= 0
  if (aOrig !== bOrig) {
    if (aOrig) return aw > 0 && bDim > 0 && Math.max(aw, ah) < bDim ? -1 : 1
    return bw > 0 && aDim > 0 && Math.max(bw, bh) < aDim ? 1 : -1
  }

  // When neither URL gives pixel dimensions, prefer explicit named size tiers (orig > large > medium > small > thumb)
  // unless we know actual loaded dimensions for both.
  const bothLoaded = aw > 0 && ah > 0 && bw > 0 && bh > 0
  if (!bothLoaded && a.variant.dimHint === 0 && b.variant.dimHint === 0 && a.variant.namedTier !== b.variant.namedTier) {
    return a.variant.namedTier - b.variant.namedTier
  }
  // A positive named tier (large/xl/big) with no pixel hint beats a small numeric thumbnail (e.g. ?name=large vs ?name=360x360).
  if (aDim === 0 && a.variant.namedTier > 0 && b.variant.namedTier <= 0 && bDim < 800 + a.variant.namedTier * 400) return 1
  if (bDim === 0 && b.variant.namedTier > 0 && a.variant.namedTier <= 0 && aDim < 800 + b.variant.namedTier * 400) return -1

  const aArea = effArea(a, aw, ah)
  const bArea = effArea(b, bw, bh)
  if (aArea !== bArea) {
    // If one has higher dpr and neither has pixel dimensions, let dpr decide below; otherwise larger area wins.
    if (aArea > 0 && bArea > 0) return aArea - bArea
    if (a.variant.dpr !== b.variant.dpr) return a.variant.dpr - b.variant.dpr
    return aArea - bArea
  }

  if (a.variant.dpr !== b.variant.dpr) return a.variant.dpr - b.variant.dpr
  if (a.variant.namedTier !== b.variant.namedTier) return a.variant.namedTier - b.variant.namedTier

  const aQ = a.variant.qualityHint || 85
  const bQ = b.variant.qualityHint || 85
  if (aQ !== bQ) return aQ - bQ

  // Prefer HTTPS over HTTP on an exact tie.
  const aHttps = a.url.startsWith('https://') ? 1 : 0
  const bHttps = b.url.startsWith('https://') ? 1 : 0
  return aHttps - bHttps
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
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/ogg': 'ogv', 'video/quicktime': 'mov',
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

/** HTML instead of a file (login wall, error page) is the common failure; images must also be image/* or video/* (for looping GIFs). */
export function mimeMatches(kind: Kind, mime: string | undefined): boolean {
  if (!mime) return true
  const m = mime.toLowerCase()
  if (m.startsWith('text/html') || m.startsWith('application/xhtml')) return false
  return kind === 'document' || m.startsWith('image/') || m.startsWith('video/') || m.startsWith('application/octet-stream') || m.startsWith('binary/')
}

/** ponytail: heuristic param list for signed/expiring URLs; extend as cases appear. */
export function isSignedUrl(url: string): boolean {
  return /[?&](x-amz-expires|x-amz-signature|x-goog-expires|x-goog-signature|expires|exp|sig|signature|token|se|oh|oe)=/i.test(url)
}

/** Policy check the service worker runs on every request, whatever the sender claims. */
export function policyError(url: string): DownloadError | null {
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
