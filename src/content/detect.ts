import type { Resource, ScanResult } from '../shared/types'
import {
  DOC_EXT, IMAGE_EXT, VIDEO_EXT, compareImageQuality, filenameFromUrl, normalizeUrl, parseImageVariant, parseSrcset, policyError,
  type QualityCandidate,
} from '../shared/url'

/** Explicit high-resolution hints, best first. */
const HIRES_ATTRS = ['data-zoom-image', 'data-full', 'data-large', 'data-hi-res-src', 'data-original']
const LAZY_SRC_ATTRS = ['data-src', 'data-lazy-src']
const LAZY_SRCSET_ATTRS = ['data-srcset', 'data-lazy-srcset']
const MAX_RESOURCES = 2000
/** ponytail: computed-style scan capped; raise if real pages miss backgrounds. */
const MAX_BG_ELEMENTS = 5000

interface Candidate extends Omit<Resource, 'filename'> {
  actualWidth?: number
  actualHeight?: number
  srcsetWidth?: number
}
type Detector = (doc: Document, minSize: number) => Candidate[]

const attrs = (el: Element, names: string[]) =>
  names.map((n) => el.getAttribute(n)).filter((v): v is string => !!v)

const pathOf = (url: string) => {
  try {
    return new URL(url).pathname
  } catch {
    return ''
  }
}

/** Known size below the threshold? Unknown (0) sizes pass: lazy images often have none yet. */
export function tooSmall(w: number, h: number, minSize: number): boolean {
  return (w > 0 && w < minSize) || (h > 0 && h < minSize)
}

interface ImageMatch {
  url: string
  srcsetWidth?: number
}

/** Candidate URLs for an <img>, best publicly declared resolution first (comparing across all <picture> sources). */
function imageMatches(img: HTMLImageElement): ImageMatch[] {
  const link = normalizeUrl(img.closest('a')?.getAttribute('href'), img.baseURI)
  const picture = img.parentElement?.tagName === 'PICTURE' ? [...img.parentElement.querySelectorAll('source')] : []
  const sets = [img, ...picture].flatMap((el) => attrs(el, ['srcset', ...LAZY_SRCSET_ATTRS]))
  const srcsetSorted = sets
    .flatMap((s) => parseSrcset(s))
    .sort((a, b) => b.score - a.score)
    .map((e): ImageMatch => ({ url: e.url, ...(e.score >= 16 ? { srcsetWidth: e.score } : {}) }))
  const src = img.currentSrc || img.getAttribute('src') || ''
  const placeholder = !src || src.startsWith('data:')
  const wrap = (u: string): ImageMatch => ({ url: u })
  return [
    ...(link && IMAGE_EXT.test(pathOf(link)) ? [wrap(link)] : []),
    ...attrs(img, HIRES_ATTRS).map(wrap),
    ...srcsetSorted,
    ...(placeholder ? attrs(img, LAZY_SRC_ATTRS).map(wrap) : []),
    ...(src ? [wrap(src)] : []),
    ...attrs(img, LAZY_SRC_ATTRS).map(wrap),
  ]
}

/** Tags that never carry meaningful CSS background images; skip before calling getComputedStyle(). */
const SKIP_BG_TAGS = new Set([
  'IMG', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK', 'BR', 'WBR',
  'OPTION', 'OPTGROUP', 'HR', 'PATH', 'G', 'DEFS', 'USE', 'RECT', 'CIRCLE', 'LINE',
  'POLYGON', 'POLYLINE', 'ELLIPSE', 'STOP', 'LINEARGRADIENT', 'RADIALGRADIENT', 'CLIPPATH', 'MASK',
])

const BG_URL_RE = /url\(\s*(['"]?)(.*?)\1\s*\)/

function backgroundUrl(el: Element): string | null {
  if (el === el.ownerDocument.documentElement || el === el.ownerDocument.body) return null
  const bg = getComputedStyle(el).backgroundImage
  if (!bg || bg === 'none' || !bg.includes('url(')) return null
  return BG_URL_RE.exec(bg)?.[2] || null
}

const STREAM_MIME = /mpegurl|dash\+xml/i
const STREAM_EXT = /\.(m3u8|mpd)$/i

/** Looping or silent autoplaying <video> (used instead of .gif by X, Reddit, Tenor, Giphy, Imgur, etc.). */
export function isGifVideo(v: HTMLVideoElement): boolean {
  const loop = v.loop || v.hasAttribute('loop')
  const muted = v.muted || v.defaultMuted || v.hasAttribute('muted')
  const autoplay = v.autoplay || v.hasAttribute('autoplay')
  const controls = v.controls || v.hasAttribute('controls')
  return (loop && (muted || !controls)) || (autoplay && muted && !controls)
}

function videoUrls(v: HTMLVideoElement): string[] {
  const link = normalizeUrl(v.closest('a')?.getAttribute('href'), v.baseURI)
  const linked = link && !link.startsWith('data:') && VIDEO_EXT.test(pathOf(link)) ? link : null
  const mp4s: string[] = []
  const others: string[] = []
  const push = (raw: string | null | undefined, mime = '') => {
    if (!raw || STREAM_MIME.test(mime)) return
    const url = normalizeUrl(raw, v.baseURI)
    if (!url || url.startsWith('data:') || STREAM_EXT.test(pathOf(url))) return
    if (/video\/mp4/i.test(mime) || /\.mp4$/i.test(pathOf(url))) mp4s.push(url)
    else others.push(url)
  }
  const current = normalizeUrl(v.currentSrc, v.baseURI)
  const validCurrent = current && !current.startsWith('data:') && !STREAM_EXT.test(pathOf(current)) ? current : null
  if (validCurrent && /\.mp4$/i.test(pathOf(validCurrent))) mp4s.push(validCurrent)
  else if (validCurrent) others.push(validCurrent)
  for (const s of v.querySelectorAll('source')) {
    const mime = s.getAttribute('type') ?? ''
    push(s.getAttribute('src'), mime)
    for (const u of attrs(s, LAZY_SRC_ATTRS)) push(u, mime)
  }
  push(v.getAttribute('src'))
  for (const u of attrs(v, LAZY_SRC_ATTRS)) push(u)
  return [...(linked ? [linked] : []), ...mp4s, ...others]
}

function bestImageMatch(el: Element): ImageMatch | null {
  if (el instanceof HTMLImageElement) {
    for (const m of imageMatches(el)) {
      const n = normalizeUrl(m.url, el.baseURI)
      if (n) return { url: n, ...(m.srcsetWidth ? { srcsetWidth: m.srcsetWidth } : {}) }
    }
    return null
  }
  if (el instanceof HTMLVideoElement) {
    if (!isGifVideo(el)) return null
    const url = videoUrls(el)[0]
    return url ? { url } : null
  }
  const url = normalizeUrl(backgroundUrl(el), el.baseURI)
  return url ? { url } : null
}

/** Best downloadable image URL for an element (<img> or CSS background), or null. Shared with the overlay. */
export function bestImageUrl(el: Element): string | null {
  return bestImageMatch(el)?.url ?? null
}

function toQuality(url: string, actualWidth = 0, actualHeight = 0, srcsetWidth = 0): QualityCandidate {
  return { url, variant: parseImageVariant(url), actualWidth, actualHeight, srcsetWidth }
}

/**
 * Resolve the highest-quality variant of `el`'s image across the whole page (e.g. upgrading a hovered
 * thumbnail when the full-size image appears elsewhere in the DOM, in a link, or in og:image).
 */
export function bestPageImageUrl(el: Element): string | null {
  const match = bestImageMatch(el)
  if (!match) return null
  if (el instanceof HTMLVideoElement) return match.url
  const doc = el.ownerDocument
  const current = el instanceof HTMLImageElement ? normalizeUrl(el.currentSrc || el.getAttribute('src'), el.baseURI) : null
  const sameAsSrc = !!current && current === match.url
  let best = toQuality(
    match.url,
    sameAsSrc && el instanceof HTMLImageElement ? el.naturalWidth : 0,
    sameAsSrc && el instanceof HTMLImageElement ? el.naturalHeight : 0,
    match.srcsetWidth ?? 0,
  )
  const targetKey = best.variant.key

  const consider = (url: string | null, aw = 0, ah = 0, sw = 0) => {
    if (!url || url === best.url || policyError(url)) return
    const q = toQuality(url, aw, ah, sw)
    if (q.variant.key === targetKey && compareImageQuality(q, best) > 0) best = q
  }

  for (const img of doc.images) {
    const m = bestImageMatch(img)
    if (!m) continue
    const cur = normalizeUrl(img.currentSrc || img.getAttribute('src'), img.baseURI)
    const same = !!cur && cur === m.url
    consider(m.url, same ? img.naturalWidth : 0, same ? img.naturalHeight : 0, m.srcsetWidth ?? 0)
  }
  consider(normalizeUrl(doc.querySelector('meta[property="og:image"]')?.getAttribute('content'), doc.baseURI))
  for (const a of doc.querySelectorAll('a[href]')) {
    const abs = normalizeUrl(a.getAttribute('href'), doc.baseURI)
    if (abs && IMAGE_EXT.test(pathOf(abs))) consider(abs)
  }
  return best.url
}

const images: Detector = (doc, minSize) => {
  const base = doc.baseURI
  const out: Candidate[] = []
  for (const img of doc.images) {
    const match = bestImageMatch(img)
    const w = img.naturalWidth || Number(img.getAttribute('width')) || 0
    const h = img.naturalHeight || Number(img.getAttribute('height')) || 0
    if (!match || tooSmall(w, h, minSize)) continue
    const current = normalizeUrl(img.currentSrc || img.getAttribute('src'), base)
    const sameAsSrc = !!current && current === match.url
    const cand: Candidate = { url: match.url, kind: 'image' }
    if (w) cand.width = w
    if (h) cand.height = h
    if (sameAsSrc && img.naturalWidth) cand.actualWidth = img.naturalWidth
    if (sameAsSrc && img.naturalHeight) cand.actualHeight = img.naturalHeight
    if (match.srcsetWidth) cand.srcsetWidth = match.srcsetWidth
    out.push(cand)
  }
  return out
}

const videos: Detector = (doc, minSize) => {
  const out: Candidate[] = []
  for (const v of doc.querySelectorAll('video')) {
    if (!isGifVideo(v)) continue
    const url = videoUrls(v)[0]
    if (!url) continue
    const w = v.videoWidth || Number(v.getAttribute('width')) || 0
    const h = v.videoHeight || Number(v.getAttribute('height')) || 0
    const r = w && h ? null : v.getBoundingClientRect()
    if (tooSmall(w || Math.round(r?.width ?? 0), h || Math.round(r?.height ?? 0), minSize)) continue
    const poster = normalizeUrl(v.getAttribute('poster'), v.baseURI)
    const cand: Candidate = { url, kind: 'image' }
    if (w) cand.width = w
    if (h) cand.height = h
    if (v.videoWidth && url === normalizeUrl(v.currentSrc, v.baseURI)) {
      cand.actualWidth = v.videoWidth
      cand.actualHeight = v.videoHeight
    }
    if (poster) cand.poster = poster
    out.push(cand)
  }
  return out
}

const backgrounds: Detector = (doc, minSize) => {
  const base = doc.baseURI
  const nodes = doc.querySelectorAll('body *')
  const limit = Math.min(nodes.length, MAX_BG_ELEMENTS)
  const out: Candidate[] = []
  for (let i = 0; i < limit; i++) {
    const el = nodes[i]!
    if (SKIP_BG_TAGS.has(el.tagName)) continue
    const url = normalizeUrl(backgroundUrl(el), base)
    if (!url) continue
    const r = el.getBoundingClientRect()
    if (!tooSmall(r.width, r.height, minSize)) out.push({ url, kind: 'image' })
  }
  return out
}

const ogImage: Detector = (doc) => {
  const url = normalizeUrl(doc.querySelector('meta[property="og:image"]')?.getAttribute('content'), doc.baseURI)
  return url ? [{ url, kind: 'image' }] : []
}

/** pdf.js `?file=`, Google viewer `?url=`, Office Online `?src=`, etc.: unwrap a param that points at a document. */
export function unwrapViewer(url: string): string {
  try {
    const u = new URL(url)
    for (const p of ['file', 'url', 'src', 'doc']) {
      const inner = u.searchParams.get(p)
      if (inner && DOC_EXT.test(pathOf(new URL(inner, u).href))) return new URL(inner, u).href
    }
  } catch {
    /* not a URL */
  }
  return url
}

const documents: Detector = (doc) => {
  const out: Candidate[] = []
  const add = (raw: string | null, forced = false) => {
    const abs = normalizeUrl(raw, doc.baseURI)
    const url = abs && normalizeUrl(unwrapViewer(abs), doc.baseURI)
    if (!url || url.startsWith('data:')) return
    const path = pathOf(url)
    if (DOC_EXT.test(path) || forced) out.push({ url, kind: 'document' })
  }
  for (const el of doc.querySelectorAll('embed[src], object[data], iframe[src]')) {
    const raw = el.getAttribute('src') ?? el.getAttribute('data')
    add(raw, /pdf/i.test(el.getAttribute('type') ?? ''))
  }
  for (const a of doc.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href')!
    const abs = normalizeUrl(href, doc.baseURI)
    if (!abs) continue
    if (IMAGE_EXT.test(pathOf(abs))) {
      if (!a.querySelector('img')) out.push({ url: abs, kind: 'image' })
    } else add(href, a.hasAttribute('download'))
  }
  return out
}

const DETECTORS: Detector[] = [images, videos, backgrounds, ogImage, documents]

export function scan(doc: Document, minSize: number): ScanResult {
  const page = { url: doc.URL, title: doc.title }
  const byKey = new Map<string, { cand: Candidate; quality?: QualityCandidate }>()
  for (const detect of DETECTORS) {
    for (const c of detect(doc, minSize)) {
      if (c.kind === 'image') {
        const q = toQuality(c.url, c.actualWidth ?? 0, c.actualHeight ?? 0, c.srcsetWidth ?? 0)
        const key = `img:${q.variant.key}`
        const prev = byKey.get(key)
        if (!prev) {
          if (byKey.size >= MAX_RESOURCES) continue
          byKey.set(key, { cand: c, quality: q })
        } else if (prev.cand.url === c.url) {
          const merged: Candidate = {
            ...prev.cand,
            ...((c.width ?? 0) > (prev.cand.width ?? 0) ? { width: c.width } : {}),
            ...((c.height ?? 0) > (prev.cand.height ?? 0) ? { height: c.height } : {}),
            ...((c.actualWidth ?? 0) > (prev.cand.actualWidth ?? 0) ? { actualWidth: c.actualWidth } : {}),
            ...((c.actualHeight ?? 0) > (prev.cand.actualHeight ?? 0) ? { actualHeight: c.actualHeight } : {}),
            ...((c.srcsetWidth ?? 0) > (prev.cand.srcsetWidth ?? 0) ? { srcsetWidth: c.srcsetWidth } : {}),
            ...(!prev.cand.poster && c.poster ? { poster: c.poster } : {}),
          }
          byKey.set(key, {
            cand: merged,
            quality: toQuality(merged.url, merged.actualWidth ?? 0, merged.actualHeight ?? 0, merged.srcsetWidth ?? 0),
          })
        } else if (compareImageQuality(q, prev.quality!) > 0) {
          byKey.set(key, { cand: c, quality: q })
        }
      } else {
        const key = `doc:${c.url}`
        if (!byKey.has(key)) {
          if (byKey.size >= MAX_RESOURCES) continue
          byKey.set(key, { cand: c })
        }
      }
    }
  }
  const stem = doc.title.trim() || 'download'
  const resources: Resource[] = []
  let idx = 0
  for (const { cand: c } of byKey.values()) {
    const name = filenameFromUrl(c.url, `${stem}-${++idx}`)
    const r: Resource = {
      url: c.url,
      kind: c.kind,
      filename: name,
    }
    if (c.width) r.width = c.width
    if (c.height) r.height = c.height
    if (c.poster) r.poster = c.poster
    resources.push(r)
  }
  return { page, resources }
}
