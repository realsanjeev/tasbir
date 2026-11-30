import type { Resource, ScanResult } from '../shared/types'
import { DOC_EXT, IMAGE_EXT, filenameFromUrl, normalizeUrl, pickLargest } from '../shared/url'
import { classifyScribd } from './scribd'

/** Explicit high-resolution hints, best first. */
const HIRES_ATTRS = ['data-zoom-image', 'data-full', 'data-large', 'data-hi-res-src', 'data-original']
const LAZY_SRC_ATTRS = ['data-src', 'data-lazy-src']
const LAZY_SRCSET_ATTRS = ['data-srcset', 'data-lazy-srcset']
const MAX_RESOURCES = 2000
/** ponytail: computed-style scan capped; raise if real pages miss backgrounds. */
const MAX_BG_ELEMENTS = 5000

type Candidate = Omit<Resource, 'filename'>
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

/** Candidate URLs for an <img>, best publicly declared resolution first. */
function imageUrls(img: HTMLImageElement): string[] {
  const link = normalizeUrl(img.closest('a')?.getAttribute('href'), img.baseURI)
  const picture = img.parentElement?.tagName === 'PICTURE' ? [...img.parentElement.querySelectorAll('source')] : []
  const sets = [img, ...picture].flatMap((el) => attrs(el, ['srcset', ...LAZY_SRCSET_ATTRS]))
  const largest = sets
    .map((s) => pickLargest(s))
    .filter((u): u is string => !!u)
  const src = img.currentSrc || img.getAttribute('src') || ''
  const placeholder = !src || src.startsWith('data:')
  return [
    ...(link && IMAGE_EXT.test(pathOf(link)) ? [link] : []),
    ...attrs(img, HIRES_ATTRS),
    // ponytail: first srcset's largest wins over other sources' largest; we can't compare widths across formats anyway.
    ...largest,
    ...(placeholder ? attrs(img, LAZY_SRC_ATTRS) : []),
    src,
    ...attrs(img, LAZY_SRC_ATTRS),
  ].filter(Boolean)
}

function backgroundUrl(el: Element): string | null {
  if (el === el.ownerDocument.documentElement || el === el.ownerDocument.body) return null
  const m = /url\(\s*(['"]?)(.*?)\1\s*\)/.exec(getComputedStyle(el).backgroundImage)
  return m?.[2] || null
}

/** Best downloadable image URL for an element (<img> or CSS background), or null. Shared with the overlay. */
export function bestImageUrl(el: Element): string | null {
  if (el instanceof HTMLImageElement) {
    for (const u of imageUrls(el)) {
      const n = normalizeUrl(u, el.baseURI)
      if (n) return n
    }
    return null
  }
  return normalizeUrl(backgroundUrl(el), el.baseURI)
}

const images: Detector = (doc, minSize) =>
  [...doc.images].flatMap((img) => {
    const url = bestImageUrl(img)
    const w = img.naturalWidth || Number(img.getAttribute('width')) || 0
    const h = img.naturalHeight || Number(img.getAttribute('height')) || 0
    if (!url || tooSmall(w, h, minSize)) return []
    return [{ url, kind: 'image' as const, ...(w ? { width: w } : {}), ...(h ? { height: h } : {}) }]
  })

const backgrounds: Detector = (doc, minSize) =>
  [...doc.querySelectorAll('body *')].slice(0, MAX_BG_ELEMENTS).flatMap((el) => {
    if (el instanceof HTMLImageElement) return []
    const url = normalizeUrl(backgroundUrl(el), el.baseURI)
    if (!url) return []
    const r = el.getBoundingClientRect()
    return tooSmall(r.width, r.height, minSize) ? [] : [{ url, kind: 'image' as const }]
  })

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

const DETECTORS: Detector[] = [images, backgrounds, ogImage, documents]

export function scan(doc: Document, minSize: number): ScanResult {
  const page = { url: doc.URL, title: doc.title }
  const classification = classifyScribd(doc, doc.URL)
  // Everand (and Scribd's paid book paths) publish nothing downloadable; Scribd document pages publish their page images.
  if (classification?.cls === 'payment') return { page, classification, resources: [] }

  const byUrl = new Map<string, Candidate>()
  for (const detect of DETECTORS) {
    for (const c of detect(doc, minSize)) {
      const prev = byUrl.get(c.url)
      if (!prev) byUrl.set(c.url, c)
      else if ((c.width ?? 0) > (prev.width ?? 0)) byUrl.set(c.url, { ...prev, ...c })
      if (byUrl.size >= MAX_RESOURCES) break
    }
  }
  const stem = classification?.title || doc.title.trim() || 'download'
  const resources = [...byUrl.values()].map((c, i) => {
    const name = filenameFromUrl(c.url, `${stem}-${i + 1}`)
    // Scribd's page images are named 1.jpeg, 2.jpeg …: prefix them with the title so they don't collide.
    return { ...c, filename: classification && /^\d+(\.\w+)?$/.test(name) ? `${stem}-${name}` : name }
  })
  return { page, classification, resources }
}
