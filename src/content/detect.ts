import { MAX_RESOURCES, MAX_SCAN_DATA_BYTES, type Resource, type ScanResult } from '../shared/types'
import { DOC_EXT, DOC_IN_URL, IMAGE_EXT, VIDEO_EXT, filenameFromUrl, normalizeUrl, parseSrcset, policyError, sanitizeFilename } from '../shared/url'
import { compareImageQuality, parseImageVariant, type QualityCandidate } from '../shared/variants'

/** Explicit high-resolution hints, best first. */
const HIRES_ATTRS = ['data-zoom-image', 'data-full', 'data-large', 'data-hi-res-src', 'data-original']
const LAZY_SRC_ATTRS = ['data-src', 'data-lazy-src', 'data-lazy', 'data-echo']
const LAZY_SRCSET_ATTRS = ['data-srcset', 'data-lazy-srcset']
/** Attributes used by lazy-background libraries in place of a computed background-image. */
const BACKGROUND_ATTRS = ['data-bg', 'data-background', 'data-background-image', 'data-bg-src']
/** shortcut: computed-style scan capped; raise if real pages miss backgrounds. */
const MAX_BG_ELEMENTS = 5000
/** Pseudo-element styles are checked for the first N elements only, to keep scan time bounded. */
const MAX_PSEUDO_ELEMENTS = 2000
const SVG_NS = 'http://www.w3.org/2000/svg'
const SVG_XLINK_NS = 'http://www.w3.org/1999/xlink'
const svgHref = (el: Element): string | null => el.getAttribute('href') ?? el.getAttributeNS(SVG_XLINK_NS, 'href')

interface Candidate extends Omit<Resource, 'filename'> {
  actualWidth?: number
  actualHeight?: number
  srcsetWidth?: number
  /** Name shown on the page, when the URL doesn't contain it. */
  filename?: string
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
  /** True when the URL was declared as a full-size source rather than the rendered thumbnail. */
  upgraded?: boolean
  /** An explicit replacement for the rendered src (hi-res or lazy attribute); considered before the responsive set. */
  force?: boolean
  /** Tie-breaker when two candidates have equal quality. */
  priority?: number
}

interface RankedMatch extends ImageMatch {
  quality: QualityCandidate
}

/** Higher wins when quality ties. Explicit full-size attributes outrank the responsive set, which outranks src. */
const IMAGE_PRIORITY = { data: 0, src: 10, currentSrc: 12, link: 15, srcset: 20, lazy: 30, hires: 40 } as const

const isDataUrl = (url: string) => url.startsWith('data:')

interface ImageCandidates {
  /** URLs the <img>/<picture> itself declares. */
  own: ImageMatch[]
  /** A linked image, kept separate so a link to a different asset cannot masquerade as the hovered image. */
  link: ImageMatch | null
}

/** Every URL declared for an <img>, with hi-res/lazy attributes marked as explicit replacements for src. */
function imageCandidates(img: HTMLImageElement): ImageCandidates {
  const linkUrl = normalizeUrl(img.closest('a')?.getAttribute('href'), img.baseURI)
  const link: ImageMatch | null =
    linkUrl && IMAGE_EXT.test(pathOf(linkUrl))
      ? { url: linkUrl, upgraded: true, priority: IMAGE_PRIORITY.link }
      : null

  const own: ImageMatch[] = []
  for (const url of attrs(img, HIRES_ATTRS)) {
    own.push({ url, upgraded: true, force: true, priority: IMAGE_PRIORITY.hires })
  }
  for (const url of attrs(img, LAZY_SRC_ATTRS)) {
    own.push({ url, upgraded: true, force: true, priority: IMAGE_PRIORITY.lazy })
  }

  const picture = img.parentElement?.tagName === 'PICTURE' ? [...img.parentElement.querySelectorAll('source')] : []
  const baseWidth = img.naturalWidth || Number(img.getAttribute('width')) || 800
  const sets: [string, boolean][] = []
  for (const el of [img, ...picture]) {
    for (const value of attrs(el, ['srcset'])) sets.push([value, false])
    for (const value of attrs(el, LAZY_SRCSET_ATTRS)) sets.push([value, true])
  }
  for (const [set, lazySet] of sets) {
    for (const entry of parseSrcset(set)) {
      // x descriptors are converted to an estimated width so quality ranking can compare them with w descriptors.
      const width = entry.unit === 'w' ? entry.score : Math.round(entry.score * baseWidth)
      own.push({
        url: entry.url,
        ...(width >= 16 ? { srcsetWidth: width } : {}),
        priority: lazySet ? IMAGE_PRIORITY.lazy : IMAGE_PRIORITY.srcset,
        ...(lazySet ? { force: true, upgraded: true } : {}),
      })
    }
  }

  const attrSrc = img.getAttribute('src') || ''
  if (img.currentSrc) own.push({ url: img.currentSrc, priority: IMAGE_PRIORITY.currentSrc })
  if (attrSrc && attrSrc !== img.currentSrc) own.push({ url: attrSrc, priority: IMAGE_PRIORITY.src })

  // data: placeholders are only a last resort; never let one beat a real URL or force an upgrade.
  for (const m of own) {
    if (isDataUrl(m.url)) {
      m.priority = IMAGE_PRIORITY.data
      m.force = false
      m.upgraded = false
    }
  }
  return { own, link }
}

/** The element's own best URL and its linked image's, each ranked on its own. */
function ownAndLink(img: HTMLImageElement): { ownBest?: RankedMatch; linkBest?: RankedMatch } {
  const { own, link } = imageCandidates(img)
  return { ownBest: rankMatches(own, img.baseURI, img)[0], linkBest: link ? rankMatches([link], img.baseURI, img)[0] : undefined }
}

/** Normalize, dedupe and rank candidates: explicit replacements first, then quality, then source priority. */
function rankMatches(matches: ImageMatch[], base: string, img: HTMLImageElement | null): RankedMatch[] {
  const currentUrl = img ? normalizeUrl(img.currentSrc, base) : null
  const attrUrl = img ? normalizeUrl(img.getAttribute('src'), base) : null
  const merged = new Map<string, ImageMatch & { url: string }>()
  for (const match of matches) {
    const url = normalizeUrl(match.url, base)
    if (!url) continue
    const prev = merged.get(url)
    if (!prev) {
      merged.set(url, { ...match, url })
      continue
    }
    prev.srcsetWidth = Math.max(prev.srcsetWidth ?? 0, match.srcsetWidth ?? 0)
    prev.priority = Math.max(prev.priority ?? 0, match.priority ?? 0)
    prev.force = prev.force || match.force
    prev.upgraded = prev.upgraded || match.upgraded
  }
  return [...merged.values()]
    .map((match) => {
      const isCurrent = match.url === currentUrl || match.url === attrUrl
      return {
        ...match,
        quality: toQuality(
          match.url,
          isCurrent && img ? img.naturalWidth : 0,
          isCurrent && img ? img.naturalHeight : 0,
          match.srcsetWidth ?? 0,
        ),
      }
    })
    .sort((a, b) =>
      Number(b.force ?? false) - Number(a.force ?? false)
      || compareImageQuality(b.quality, a.quality)
      || (b.priority ?? 0) - (a.priority ?? 0)
      || (b.url.startsWith('https://') ? 1 : 0) - (a.url.startsWith('https://') ? 1 : 0),
    )
}

/** Tags that never carry meaningful CSS background images; skip before calling getComputedStyle(). */
const SKIP_BG_TAGS = new Set([
  'IMG', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK', 'BR', 'WBR',
  'OPTION', 'OPTGROUP', 'HR', 'PATH', 'G', 'DEFS', 'USE', 'RECT', 'CIRCLE', 'LINE',
  'POLYGON', 'POLYLINE', 'ELLIPSE', 'STOP', 'LINEARGRADIENT', 'RADIALGRADIENT', 'CLIPPATH', 'MASK',
])

interface BackgroundCandidate {
  url: string
  /** image-set descriptor, e.g. 2x / 2dppx; 0 when the URL has no descriptor. */
  dpr: number
}

/** Every url() in a computed background value, with its optional image-set DPR descriptor. */
function backgroundCandidates(value: string): BackgroundCandidate[] {
  const out: BackgroundCandidate[] = []
  const re = /url\(\s*(['"]?)(.*?)\1\s*\)(?:\s*(\d+(?:\.\d+)?)(?:x|dppx))?/gi
  for (const match of value.matchAll(re)) {
    const url = match[2]
    if (url) out.push({ url, dpr: Number(match[3] ?? 0) || 0 })
  }
  return out
}

const bestBackground = (candidates: BackgroundCandidate[]): BackgroundCandidate | null =>
  candidates.reduce<BackgroundCandidate | null>((best, candidate) => (!best || candidate.dpr > best.dpr ? candidate : best), null)

/** Computed background of an element or one of its pseudo-elements. */
function styleBackground(el: Element, pseudo?: '::before' | '::after'): BackgroundCandidate[] {
  const bg = getComputedStyle(el, pseudo).backgroundImage
  if (!bg || bg === 'none' || !bg.includes('url(')) return []
  return backgroundCandidates(bg)
}

/** Lazy-background attributes such as data-bg / data-background-image. */
function attrBackground(el: Element): BackgroundCandidate[] {
  const out: BackgroundCandidate[] = []
  for (const attr of BACKGROUND_ATTRS) {
    const raw = el.getAttribute(attr)
    if (!raw) continue
    out.push(...backgroundCandidates(raw.includes('url(') ? raw : `url(${JSON.stringify(raw)})`))
  }
  return out
}

/** Best background image for an element (computed, then pseudo, then lazy attributes), or null. */
function bestBackgroundUrl(el: Element): string | null {
  if (el === el.ownerDocument.documentElement || el === el.ownerDocument.body) return null
  const own = styleBackground(el)
  if (own.length) return bestBackground(own)?.url ?? null
  for (const pseudo of ['::before', '::after'] as const) {
    const pseudoCandidates = styleBackground(el, pseudo)
    if (pseudoCandidates.length) return bestBackground(pseudoCandidates)?.url ?? null
  }
  return bestBackground(attrBackground(el))?.url ?? null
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

/**
 * Best downloadable URL for one element. A linked image only replaces the element's own best URL when it
 * is the same asset (same variant key); otherwise a thumbnail linking to a different image keeps its own URL.
 */
function bestImageMatch(el: Element): RankedMatch | null {
  if (el instanceof HTMLImageElement) {
    const { ownBest, linkBest } = ownAndLink(el)
    if (ownBest && !isDataUrl(ownBest.url)) {
      if (linkBest && linkBest.quality.variant.key === ownBest.quality.variant.key && compareImageQuality(linkBest.quality, ownBest.quality) > 0) {
        return linkBest
      }
      return ownBest
    }
    return linkBest ?? ownBest ?? null
  }
  if (el instanceof HTMLInputElement && el.type.toLowerCase() === 'image') {
    const url = normalizeUrl(el.getAttribute('src'), el.baseURI)
    return url ? { url, quality: toQuality(url) } : null
  }
  if (el instanceof SVGElement && el.namespaceURI === SVG_NS && el.tagName.toLowerCase() === 'image') {
    const url = normalizeUrl(svgHref(el), el.baseURI)
    return url ? { url, quality: toQuality(url) } : null
  }
  if (el instanceof HTMLVideoElement) {
    // Looping/silent videos are the GIF replacement itself; other videos at least expose a poster image.
    const url = isGifVideo(el) ? videoUrls(el)[0] : null
    const fallback = url ?? normalizeUrl(el.getAttribute('poster'), el.baseURI)
    return fallback ? { url: fallback, quality: toQuality(fallback) } : null
  }
  const url = normalizeUrl(bestBackgroundUrl(el), el.baseURI)
  return url ? { url, quality: toQuality(url) } : null
}

/** Best downloadable image URL for an element (<img>, looping GIF <video>, or CSS background), or null. Shared with the overlay. */
export function bestImageUrl(el: Element): string | null {
  return bestImageMatch(el)?.url ?? null
}

function toQuality(url: string, actualWidth = 0, actualHeight = 0, srcsetWidth = 0): QualityCandidate {
  return { url, variant: parseImageVariant(url), actualWidth, actualHeight, srcsetWidth }
}

/** Build a scan Candidate, preserving real pixel dimensions only when this URL is the rendered source. */
function toCandidate(img: HTMLImageElement, match: RankedMatch, width: number, height: number): Candidate {
  const current = normalizeUrl(img.currentSrc || img.getAttribute('src'), img.baseURI)
  const sameAsSrc = !!current && current === match.url
  const cand: Candidate = { url: match.url, kind: 'image' }
  if (sameAsSrc) {
    if (width) cand.width = width
    if (height) cand.height = height
    if (img.naturalWidth) cand.actualWidth = img.naturalWidth
    if (img.naturalHeight) cand.actualHeight = img.naturalHeight
  }
  if (match.srcsetWidth) cand.srcsetWidth = match.srcsetWidth
  return cand
}

function imageCandidatesFromRoots(roots: ParentNode[], minSize: number): Candidate[] {
  const out: Candidate[] = []
  for (const root of roots) {
    for (const img of root.querySelectorAll('img')) {
      const { ownBest, linkBest } = ownAndLink(img)
      const width = img.naturalWidth || Number(img.getAttribute('width')) || 0
      const height = img.naturalHeight || Number(img.getAttribute('height')) || 0
      const linkAccepted = !!linkBest && (linkBest.upgraded || !tooSmall(width, height, minSize))
      // Never surface a data: placeholder when a real linked image is available.
      const ownUsable = !!ownBest && (ownBest.upgraded || !tooSmall(width, height, minSize)) && !(isDataUrl(ownBest.url) && linkAccepted)

      if (ownBest && ownUsable && linkBest && linkAccepted) {
        if (ownBest.quality.variant.key !== linkBest.quality.variant.key) {
          // Two genuinely different assets: a thumbnail plus the image it links to. Both are resources.
          out.push(toCandidate(img, ownBest, width, height), toCandidate(img, linkBest, width, height))
          continue
        }
        // Same asset: keep only the higher-quality representation.
        const chosen = compareImageQuality(linkBest.quality, ownBest.quality) > 0 ? linkBest : ownBest
        out.push(toCandidate(img, chosen, width, height))
        continue
      }
      if (ownBest && ownUsable) out.push(toCandidate(img, ownBest, width, height))
      else if (linkBest && linkAccepted) out.push(toCandidate(img, linkBest, width, height))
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
  for (const c of imageCandidatesFromRoots(ctx.roots, 0)) {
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

const images: Detector = (ctx, minSize) => imageCandidatesFromRoots(ctx.roots, minSize)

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
  for (let i = 0; i < ctx.elements.length; i++) {
    const el = ctx.elements[i]!
    if (SKIP_BG_TAGS.has(el.tagName) || el === ctx.doc.documentElement || el === ctx.doc.body) continue
    const r = el.getBoundingClientRect()
    if (tooSmall(r.width, r.height, minSize)) continue
    const add = (candidates: BackgroundCandidate[]) => {
      const best = bestBackground(candidates)
      const url = best && normalizeUrl(best.url, base)
      if (url) out.push({ url, kind: 'image' })
    }
    add(styleBackground(el))
    if (i < MAX_PSEUDO_ELEMENTS) {
      add(styleBackground(el, '::before'))
      add(styleBackground(el, '::after'))
    }
    add(attrBackground(el))
  }
  return out
}

/** <input type=image>, SVG <image> and video posters; bestImageMatch knows each element type. */
const elementImages: Detector = ({ roots }) => {
  const out: Candidate[] = []
  for (const root of roots) {
    for (const el of root.querySelectorAll('input[type=image i][src], image, video[poster]')) {
      if (el instanceof HTMLVideoElement && isGifVideo(el)) continue // the videos detector owns these
      const url = bestImageMatch(el)?.url
      if (url) out.push({ url, kind: 'image' })
    }
  }
  return out
}

const SOCIAL_IMAGE_META: [string, string][] = [
  ['property', 'og:image'],
  ['property', 'og:image:secure_url'],
  ['name', 'twitter:image'],
  ['name', 'twitter:image:src'],
  ['itemprop', 'image'],
]

const socialImages: Detector = ({ doc }) => {
  const out: Candidate[] = []
  for (const [attr, value] of SOCIAL_IMAGE_META) {
    for (const meta of doc.querySelectorAll(`meta[${attr}="${value}"]`)) {
      const url = normalizeUrl(meta.getAttribute('content'), doc.baseURI)
      if (url) out.push({ url, kind: 'image' })
    }
  }
  for (const link of doc.querySelectorAll('link[rel~="image_src"]')) {
    const url = normalizeUrl(link.getAttribute('href'), doc.baseURI)
    if (url) out.push({ url, kind: 'image' })
  }
  return out
}

const preloadImages: Detector = ({ doc }) => {
  const out: Candidate[] = []
  for (const link of doc.querySelectorAll('link[rel~="preload"]')) {
    if ((link.getAttribute('as') ?? '').toLowerCase() !== 'image') continue
    const srcset = parseSrcset(link.getAttribute('imagesrcset') ?? '').sort((a, b) => b.score - a.score)
    const sources = srcset.length ? [srcset[0]!.url] : [link.getAttribute('href') ?? '']
    for (const raw of sources) {
      const url = normalizeUrl(raw, doc.baseURI)
      if (url) out.push({ url, kind: 'image' })
    }
  }
  return out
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

/** Common document MIME types used by links, embeds and alternate links. */
const DOC_MIME = /^(?:application\/(?:pdf|x-pdf|msword|rtf|epub\+zip|vnd\.ms-(?:word|excel|powerpoint)|vnd\.openxmlformats-officedocument\.(?:wordprocessingml\.document|spreadsheetml\.sheet|presentationml\.presentation)|vnd\.oasis\.opendocument\.[a-z]+)|text\/(?:plain|csv|rtf))(?:;|$)/i

const isDocMime = (type: string | null) => !!type && DOC_MIME.test(type.trim())

const documents: Detector = (ctx) => {
  const { doc, roots } = ctx
  const out: Candidate[] = []
  const add = (raw: string | null, forced = false, allowQueryDoc = false) => {
    const abs = normalizeUrl(raw, doc.baseURI)
    const url = abs && normalizeUrl(unwrapViewer(abs), doc.baseURI)
    if (!url || url.startsWith('data:')) return
    if (DOC_EXT.test(pathOf(url)) || forced || (allowQueryDoc && DOC_IN_URL.test(url))) out.push({ url, kind: 'document' })
  }
  for (const root of roots) {
    for (const el of root.querySelectorAll('embed[src], object[data], iframe[src]')) {
      const raw = el.getAttribute('src') ?? el.getAttribute('data')
      add(raw, isDocMime(el.getAttribute('type')))
    }
    for (const a of root.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href')!
      const abs = normalizeUrl(href, doc.baseURI)
      if (!abs) continue
      if (IMAGE_EXT.test(pathOf(abs))) {
        if (!a.querySelector('img')) out.push({ url: abs, kind: 'image' })
      } else add(href, DOC_EXT.test(a.getAttribute('download') ?? '') || isDocMime(a.getAttribute('type')), true) // a bare `download` can be any file (.exe, .zip): not enough
    }
  }
  // Standard publication metadata (arXiv, journal platforms, Digital Commons, etc.).
  for (const meta of doc.querySelectorAll('meta[name]')) {
    const name = meta.getAttribute('name')?.toLowerCase()
    if (name === 'citation_pdf_url' || name === 'bepress_citation_pdf_url') add(meta.getAttribute('content'), true)
  }
  for (const link of doc.querySelectorAll('link[href]')) {
    const rel = (link.getAttribute('rel') ?? '').toLowerCase().split(/\s+/)
    if (rel.includes('alternate') && isDocMime(link.getAttribute('type'))) add(link.getAttribute('href'), true)
  }
  return out
}

/** A Drive grid-view thumbnail, e.g. /u/0/drive-usercontent/<file id>=w200-h190-p-k */
const DRIVE_THUMB = /^https:\/\/drive\.google\.com\/.*\/drive-usercontent\/([\w-]+)/

/** Drive's own download link; files whose owner disabled downloads are refused there. */
function driveFileUrl(id: string, pageUrl: string): string {
  const account = /\/u\/(\d+)\//.exec(pageUrl)?.[1] // set when several Google accounts are signed in
  return `https://drive.google.com/uc?export=download&id=${id}${account ? `&authuser=${account}` : ''}`
}

/**
 * Files in a Google Drive folder. List view has no images or links at all, and grid view only small thumbnails
 * without names, but in both every file has a label carrying its id and name.
 * ponytail: goes by the extension in the name; files without one are only found by their grid thumbnail.
 */
const driveFiles: Detector = ({ doc }) => {
  if (!doc.URL.startsWith('https://drive.google.com/')) return []
  const out: Candidate[] = []
  for (const el of doc.querySelectorAll<HTMLElement>('[data-id][data-tooltip]')) {
    const id = el.dataset.id!
    const filename = el.textContent.trim()
    const kind = IMAGE_EXT.test(filename) ? 'image' : DOC_EXT.test(filename) ? 'document' : null
    // Drive can keep the previous folder in the page, hidden.
    if (!kind || !/^[\w-]+$/.test(id) || el.checkVisibility?.() === false) continue
    const cand: Candidate = { url: driveFileUrl(id, doc.URL), kind, filename }
    if (kind === 'image') cand.poster = `https://drive.google.com/thumbnail?id=${id}&sz=w200`
    out.push(cand)
  }
  return out
}

// driveFiles first: scan() then skips the thumbnails of files it already lists.
const DETECTORS: Detector[] = [driveFiles, images, elementImages, videos, backgrounds, socialImages, preloadImages, documents]

export function scan(doc: Document, minSize: number, maxDataBytes = MAX_SCAN_DATA_BYTES): ScanResult {
  const page = { url: doc.URL, title: doc.title }
  const ctx = buildContext(doc)
  const byKey = new Map<string, { cand: Candidate; quality?: QualityCandidate }>()
  for (const detect of DETECTORS) {
    for (const c of detect(ctx, minSize)) {
      const thumbOf = DRIVE_THUMB.exec(c.url)?.[1]
      if (thumbOf && byKey.has(`file:${driveFileUrl(thumbOf, doc.URL)}`)) continue
      if (c.filename) {
        if (byKey.size < MAX_RESOURCES) byKey.set(`file:${c.url}`, { cand: c })
      } else if (c.kind === 'image') {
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
  let dataBytes = 0
  let skippedData = false
  for (const { cand: c } of byKey.values()) {
    const fallback = `${stem}-${++idx}`
    const name = c.filename ? sanitizeFilename(c.filename) || fallback : filenameFromUrl(c.url, fallback)
    if (c.url.startsWith('data:')) {
      if (dataBytes + c.url.length > maxDataBytes) {
        skippedData = true
        continue
      }
      dataBytes += c.url.length
    }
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
  return { page, resources, ...(skippedData ? { skippedData: true } : {}) }
}
