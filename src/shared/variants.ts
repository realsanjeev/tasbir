import { IMAGE_EXT, VIDEO_EXT } from './url'

interface ImageVariantInfo {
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

/** Named size tiers used by Twitter/X (?name=...) and explicit variant query params (?size=...). */
const QUERY_NAMED_TIERS: Record<string, number> = {
  thumbnail: -3, thumb: -3,
  small: -2,
  medium: -1, med: -1, preview: -1, scaled: -1,
  large: 1,
  full: 3, orig: 3, original: 3,
}

/** Narrower set for filename suffixes to avoid merging distinct assets like shirt_small/shirt_large or ui_sm/ui_lg. */
const SUFFIX_NAMED_TIERS: Record<string, number> = {
  thumbnail: -3, thumb: -3,
  preview: -1, scaled: -1,
  large: 1,
  full: 3, orig: 3, original: 3,
}

const TIER_EST_DIM: Record<number, number> = {
  [-3]: 160,
  [-2]: 320,
  [-1]: 600,
  1: 1200,
}

const WIDTH_PARAMS = new Set(['w', 'width', 'maxwidth', 'max-w', 'mw', 'imwidth', 'wid', 'sw', 'dw', 'tw'])
const HEIGHT_PARAMS = new Set(['h', 'height', 'maxheight', 'max-h', 'mh', 'imheight', 'hei', 'sh', 'dh', 'th'])
const SIZE_PARAMS = new Set(['resize', 'size', 'sz'])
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

/** Only pure resize/format/quality Cloudinary tokens; exclude effects (e_*), overlays (l_*), explicit crops (c_crop, x_*, y_*). */
const CLOUDINARY_SAFE_TOKEN = /^(?:(?:w|h|q|f|dpr|ar|g|fl)_[^,/]+|c_(?:fill|fit|limit|mfit|lfill|scale|thumb|pad|lpad|mpad))$/i
const CLOUDINARY_SIZE_TOKEN = /^(w|h|c|q|f|dpr)_/i
const IMAGEKIT_SAFE_TOKEN = /^(w|h|dpr|q|f|c|fo|pr|lo)-[^,/]+$/i

const parseNum = (v: string) => {
  const m = /^(\d+(?:\.\d+)?)(?:px|[whx])?$/i.exec(v.trim())
  return m ? Number(m[1]) : 0
}

/**
 * Compute a canonical key and quality hints for an image URL without mutating the download URL.
 * Two URLs with the same key represent different resolutions/formats of the same underlying asset.
 * Rules are intentionally conservative: unknown parameters and content-altering transforms stay in the key.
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

  // 1. Unwrap recognized image optimization proxies.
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
        u = /^https?:\/\//i.test(target) ? new URL(`${target}${u.search}`) : new URL(`/${target}${u.search}`, u.origin)
      } catch {
        /* keep original u */
      }
    } else if (/^i\d\.wp\.com$/i.test(u.hostname)) {
      const wp = /^\/([^/]+\.[^/]+)(\/.*)$/.exec(u.pathname)
      if (wp) {
        isOriginal = false
        try {
          u = new URL(`https://${wp[1]}${wp[2]}${u.search}`)
        } catch {
          /* keep original u */
        }
      }
    }
  }

  const origPathname = u.pathname
  const host = u.hostname.toLowerCase()

  // 2. Normalize Wikimedia thumbnail paths: .../thumb/a/ab/Cat.jpg/320px-Cat.jpg -> .../a/ab/Cat.jpg
  let pathname = u.pathname
  const wiki = /^(.*)\/thumb\/(.+?)\/(\d{2,5})px-[^/]+$/i.exec(pathname)
  if (wiki) {
    noteW(Number(wiki[3]))
    isOriginal = false
    pathname = `${wiki[1]}/${wiki[2]}`
  }

  // 3. Strip safe CDN transform path segments (scoped to Cloudinary / ImageKit URLs).
  const isCloudinaryHost = host.includes('cloudinary') || /\/(?:image|video)\/(?:upload|fetch)\//i.test(pathname)
  const segs = pathname.split('/')
  const keptSegs: string[] = []
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!
    const isLast = i === segs.length - 1
    if (!isLast && seg) {
      if (isCloudinaryHost && seg.includes('_')) {
        const parts = seg.split(',')
        if (parts.every((p) => CLOUDINARY_SAFE_TOKEN.test(p)) && parts.some((p) => CLOUDINARY_SIZE_TOKEN.test(p))) {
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
        const parts = seg.slice(3).split(',')
        if (parts.length > 0 && parts.every((p) => IMAGEKIT_SAFE_TOKEN.test(p))) {
          isOriginal = false
          for (const p of parts) {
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
    }
    keptSegs.push(seg)
  }

  // 4. Normalize filename: strip Google =w400-h300 / =s0, raster extension, Amazon / @2x / WxH / width / conservative named suffixes.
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
    const amz = /^(.+)\._([A-Z0-9_,]+)_$/i.exec(stem)
    if (amz) {
      isOriginal = false
      for (const m of amz[2]!.matchAll(/(?:SL|SX|SY|UX|UY|SR|SS|CR|US)(\d{2,5})/gi)) noteW(Number(m[1]))
      stem = amz[1]!
      continue
    }
    const dens = /^(.+)@([1-4](?:\.\d+)?)x$/i.exec(stem)
    if (dens) {
      noteDpr(Number(dens[2]))
      stem = dens[1]!
      continue
    }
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
    const named = /^(.+)[-_](thumbnail|thumb|preview|scaled|large|original|orig|full)$/i.exec(stem)
    if (named) {
      noteTier(SUFFIX_NAMED_TIERS[named[2]!.toLowerCase()]!)
      stem = named[1]!
      continue
    }
    break
  }
  keptSegs.push(stem + keptExt)

  // 5. Strip well-understood resize/format/quality query parameters while preserving identity parameters.
  const isTwimg = /(?:^|\.)twimg\.com$/i.test(host)
  const isGravatarOrGoogle = /(?:^|\.)(?:gravatar\.com|googleusercontent\.com)$/i.test(host)
  let strippedTransform = false
  const keptParams: [string, string][] = []
  // Firefox content scripts can't iterate a URLSearchParams, only forEach it.
  const params: [string, string][] = []
  u.searchParams.forEach((v, k) => params.push([k, v]))
  for (const [rawK, rawV] of params) {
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
    if (SIZE_PARAMS.has(k) || (k === 's' && (isGravatarOrGoogle || /^\d{2,5}[,x]\d{2,5}$/i.test(v)))) {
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
      if (vl in QUERY_NAMED_TIERS) {
        noteTier(QUERY_NAMED_TIERS[vl]!)
        strippedTransform = true
        continue
      }
    }
    if (k === 'name' && isTwimg) {
      const pair = /^(\d{2,5})x(\d{2,5})$/i.exec(v)
      if (pair) {
        noteW(Number(pair[1]))
        noteH(Number(pair[2]))
        isOriginal = false
        strippedTransform = true
        continue
      }
      if (vl in QUERY_NAMED_TIERS) {
        noteTier(QUERY_NAMED_TIERS[vl]!)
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

/** Deterministic rank tuple so quality comparison is strictly transitive and DOM-order independent. */
function qualityRank(c: QualityCandidate): [number, number, number, number, number, number] {
  const v = c.variant
  const w = c.actualWidth ?? 0
  const h = c.actualHeight ?? 0
  const isOrig = v.isOriginal && v.dimHint === 0 && v.namedTier >= 0
  const tier = isOrig ? 1 : 0

  let effArea = 0
  if (v.areaHint > 0) effArea = v.areaHint * v.dpr * v.dpr
  else if ((c.srcsetWidth ?? 0) > 0) effArea = c.srcsetWidth! * c.srcsetWidth!
  else if (v.namedTier !== 0 && v.namedTier in TIER_EST_DIM) {
    const est = TIER_EST_DIM[v.namedTier]!
    effArea = est * est
  } else if (w > 0 && h > 0) effArea = w * h
  else if (w > 0 || h > 0) {
    const m = Math.max(w, h)
    effArea = m * m
  }

  return [
    tier,
    tier === 1 ? v.dpr : effArea,
    tier === 1 ? effArea : v.dpr,
    v.namedTier,
    v.qualityHint || 85,
    c.url.startsWith('https://') ? 1 : 0,
  ]
}

/**
 * Compare two variants of the same image. Returns > 0 if `a` is higher quality than `b`,
 * < 0 if `b` is higher quality, and 0 if tied.
 */
export function compareImageQuality(a: QualityCandidate, b: QualityCandidate): number {
  const ra = qualityRank(a)
  const rb = qualityRank(b)
  for (let i = 0; i < ra.length; i++) {
    const diff = ra[i]! - rb[i]!
    if (diff !== 0) return diff
  }
  return 0
}
