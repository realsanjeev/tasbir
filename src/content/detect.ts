import { MAX_RESOURCES, type Resource, type ScanResult } from '../shared/types'
import { DOC_EXT, IMAGE_EXT, VIDEO_EXT, filenameFromUrl, normalizeUrl, parseSrcset, policyError } from '../shared/url'
import { compareImageQuality, parseImageVariant, type QualityCandidate } from '../shared/variants'

/** Explicit high-resolution hints, best first. */
const HIRES_ATTRS = ['data-zoom-image', 'data-full', 'data-large', 'data-hi-res-src', 'data-original']
const LAZY_SRC_ATTRS = ['data-src', 'data-lazy-src']
const LAZY_SRCSET_ATTRS = ['data-srcset', 'data-lazy-srcset']
/** shortcut: computed-style scan capped; raise if real pages miss backgrounds. */
const MAX_BG_ELEMENTS = 5000

interface Candidate extends Omit<Resource, 'filename'> {
  actualWidth?: number
  actualHeight?: number
  srcsetWidth?: number
}

interface ScanContext {
  doc: Document
  roots: ParentNode[]
  elements: Element[]
}

type Detector = (ctx: ScanContext, minSize: number) => Candidate[]

const attrs = (el: Element, names: string[]) =>
  names.map((n) => el.getAttribute(n)).filter((v): v is string => !!v)

const pathOf = (url: string) => {
  try {
    return new URL(url).pathname
  } catch {
    return ''
  }
}

/** Collect document + open shadow roots and (optionally) a bounded element list in a single pass. */
function buildContext(doc: Document, collectElements = true): ScanContext {
  const roots: ParentNode[] = [doc]
  const elements: Element[] = []
  const visit = (root: ParentNode) => {
    for (const el of root.querySelectorAll('*')) {
      if (collectElements && elements.length < MAX_BG_ELEMENTS) elements.push(el)
      if (el.shadowRoot) {
        roots.push(el.shadowRoot)
        visit(el.shadowRoot)
      }
    }
  }
  if (doc.body) visit(doc.body)
  return { doc, roots, elements }
}

/** Known size below the threshold? Unknown (0) sizes pass: lazy images often have none yet. */
export function tooSmall(w: number, h: number, minSize: number): boolean {
  return (w > 0 && w < minSize) || (h > 0 && h < minSize)
}

interface ImageMatch {
  url: string
  srcsetWidth?: number
  /** True when the URL came from an explicit full-size link or hi-res attribute rather than the thumbnail itself. */
  upgraded?: boolean
}

/** Candidate URLs for an <img>, best publicly declared resolution first (comparing across all <picture> sources). */
function imageMatches(img: HTMLImageElement): ImageMatch[] {
  const link = normalizeUrl(img.closest('a')?.getAttribute('href'), img.baseURI)
  const picture = img.parentElement?.tagName === 'PICTURE' ? [...img.parentElement.querySelectorAll('source')] : []
  const sets = [img, ...picture].flatMap((el) => attrs(el, ['srcset', ...LAZY_SRCSET_ATTRS]))
  const baseWidth = img.naturalWidth || Number(img.getAttribute('width')) || 800
  const srcsetSorted = sets
    .flatMap((s) => parseSrcset(s))
    .sort((a, b) => {
      const aw = a.unit === 'w' ? a.score : a.score * baseWidth
      const bw = b.unit === 'w' ? b.score : b.score * baseWidth
      return bw - aw
    })
    .map((e): ImageMatch => ({ url: e.url, ...(e.unit === 'w' && e.score >= 16 ? { srcsetWidth: e.score } : {}) }))
  const attrSrc = img.getAttribute('src') || ''
  const src = img.currentSrc || attrSrc
  const placeholder = !src || src.startsWith('data:')
  const lazy = attrs(img, LAZY_SRC_ATTRS).map((url) => ({ url }))
  const srcMatch = src ? [{ url: src }] : []
  // If the declared src is a higher-quality variant of the winning srcset entry (e.g. unresized original), prefer it.
  const normAttrSrc = attrSrc && !attrSrc.startsWith('data:') ? normalizeUrl(attrSrc, img.baseURI) : null
  if (normAttrSrc && srcsetSorted.length) {
    const top = srcsetSorted[0]!
    const normTop = normalizeUrl(top.url, img.baseURI)
    if (normTop && normTop !== normAttrSrc) {
      const sameAsCurrent = normAttrSrc === normalizeUrl(img.currentSrc, img.baseURI)
      const qSrc = toQuality(normAttrSrc, sameAsCurrent ? img.naturalWidth : 0, sameAsCurrent ? img.naturalHeight : 0)
      const qTop = toQuality(normTop, 0, 0, top.srcsetWidth ?? 0)
      if (qSrc.variant.key === qTop.variant.key && compareImageQuality(qSrc, qTop) > 0) {
        srcsetSorted.unshift({ url: attrSrc })
      }
    }
  }
  return [
    ...(link && IMAGE_EXT.test(pathOf(link)) ? [{ url: link, upgraded: true }] : []),
    ...attrs(img, HIRES_ATTRS).map((url) => ({ url, upgraded: true })),
    ...srcsetSorted,
    ...(placeholder ? [...lazy, ...srcMatch] : [...srcMatch, ...lazy]),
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
function isGifVideo(v: HTMLVideoElement): boolean {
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
      const url = normalizeUrl(m.url, el.baseURI)
      if (url) return { ...m, url }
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

/** Best downloadable image URL for an element (<img>, looping GIF <video>, or CSS background), or null. Shared with the overlay. */
export function bestImageUrl(el: Element): string | null {
  return bestImageMatch(el)?.url ?? null
}

function toQuality(url: string, actualWidth = 0, actualHeight = 0, srcsetWidth = 0): QualityCandidate {
  return { url, variant: parseImageVariant(url), actualWidth, actualHeight, srcsetWidth }
}

function imageCandidatesFromRoots(roots: ParentNode[], doc: Document, minSize: number): Candidate[] {
  const base = doc.baseURI
  const out: Candidate[] = []
  for (const root of roots) {
    for (const img of root.querySelectorAll('img')) {
      const match = bestImageMatch(img)
      if (!match) continue
      const w = img.naturalWidth || Number(img.getAttribute('width')) || 0
      const h = img.naturalHeight || Number(img.getAttribute('height')) || 0
      if (!match.upgraded && tooSmall(w, h, minSize)) continue
      const current = normalizeUrl(img.currentSrc || img.getAttribute('src'), base)
      const sameAsSrc = !!current && current === match.url
      const cand: Candidate = { url: match.url, kind: 'image' }
      if (sameAsSrc) {
        if (w) cand.width = w
        if (h) cand.height = h
        if (img.naturalWidth) cand.actualWidth = img.naturalWidth
        if (img.naturalHeight) cand.actualHeight = img.naturalHeight
      }
      if (match.srcsetWidth) cand.srcsetWidth = match.srcsetWidth
      out.push(cand)
    }
  }
  return out
}

/**
 * Resolve the highest-quality variant of `el`'s image across the whole page (e.g. upgrading a hovered
 * thumbnail when the full-size image appears elsewhere in the DOM, open Shadow DOM, a link, or og:image).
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

  const ctx = buildContext(doc, false)
  for (const c of imageCandidatesFromRoots(ctx.roots, doc, 0)) {
    consider(c.url, c.actualWidth ?? 0, c.actualHeight ?? 0, c.srcsetWidth ?? 0)
  }
  consider(normalizeUrl(doc.querySelector('meta[property="og:image"]')?.getAttribute('content'), doc.baseURI))
  for (const root of ctx.roots) {
    for (const a of root.querySelectorAll('a[href]')) {
      const abs = normalizeUrl(a.getAttribute('href'), doc.baseURI)
      if (abs && IMAGE_EXT.test(pathOf(abs))) consider(abs)
    }
  }
  return best.url
}

const images: Detector = (ctx, minSize) => imageCandidatesFromRoots(ctx.roots, ctx.doc, minSize)

const videos: Detector = (ctx, minSize) => {
  const out: Candidate[] = []
  for (const root of ctx.roots) {
    for (const v of root.querySelectorAll('video')) {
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
  }
  return out
}

const backgrounds: Detector = (ctx, minSize) => {
  const base = ctx.doc.baseURI
  const out: Candidate[] = []
  for (const el of ctx.elements) {
    if (SKIP_BG_TAGS.has(el.tagName)) continue
    const url = normalizeUrl(backgroundUrl(el), base)
    if (!url) continue
    const r = el.getBoundingClientRect()
    if (!tooSmall(r.width, r.height, minSize)) out.push({ url, kind: 'image' })
  }
  return out
}

const ogImage: Detector = ({ doc }) => {
  const url = normalizeUrl(doc.querySelector('meta[property="og:image"]')?.getAttribute('content'), doc.baseURI)
  return url ? [{ url, kind: 'image' }] : []
}

const VIEWER_HOST = /(?:^|\.)(?:docs\.google\.com|drive\.google\.com|view\.officeapps\.live\.com|mozilla\.github\.io)$/i
const VIEWER_PATH = /(?:^|\/)(?:pdfjs|pdf\.js|viewer(?:\.html)?|gview|view\.aspx|embed)(?:\/|$)/i

/** pdf.js `?file=`, Google viewer `?url=`, Office Online `?src=`: unwrap only recognized viewers. */
export function unwrapViewer(url: string): string {
  try {
    const u = new URL(url)
    const isViewerHost = VIEWER_HOST.test(u.hostname)
    const isViewerPath = VIEWER_PATH.test(u.pathname)
    if (!isViewerHost && !isViewerPath) return url
    for (const p of ['file', 'url', 'src', 'doc']) {
      const inner = u.searchParams.get(p)
      if (!inner) continue
      const isAbsolute = /^https?:\/\//i.test(inner)
      if (!isAbsolute && !isViewerPath) continue
      const resolved = new URL(inner, u)
      if ((resolved.protocol === 'http:' || resolved.protocol === 'https:') && DOC_EXT.test(pathOf(resolved.href))) {
        return resolved.href
      }
    }
  } catch {
    /* not a URL */
  }
  return url
}

const documents: Detector = (ctx) => {
  const { doc, roots } = ctx
  const out: Candidate[] = []
  const add = (raw: string | null, forced = false) => {
    const abs = normalizeUrl(raw, doc.baseURI)
    const url = abs && normalizeUrl(unwrapViewer(abs), doc.baseURI)
    if (!url || url.startsWith('data:')) return
    const path = pathOf(url)
    if (DOC_EXT.test(path) || forced) out.push({ url, kind: 'document' })
  }
  for (const root of roots) {
    for (const el of root.querySelectorAll('embed[src], object[data], iframe[src]')) {
      const raw = el.getAttribute('src') ?? el.getAttribute('data')
      add(raw, /pdf/i.test(el.getAttribute('type') ?? ''))
    }
    for (const a of root.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href')!
      const abs = normalizeUrl(href, doc.baseURI)
      if (!abs) continue
      if (IMAGE_EXT.test(pathOf(abs))) {
        if (!a.querySelector('img')) out.push({ url: abs, kind: 'image' })
      } else add(href, a.hasAttribute('download'))
    }
  }
  return out
}

const DETECTORS: Detector[] = [images, videos, backgrounds, ogImage, documents]

export function scan(doc: Document, minSize: number): ScanResult {
  const page = { url: doc.URL, title: doc.title }
  const ctx = buildContext(doc)
  const byKey = new Map<string, { cand: Candidate; quality?: QualityCandidate }>()
  for (const detect of DETECTORS) {
    for (const c of detect(ctx, minSize)) {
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
