import { MAX_ZIP_FILES, type Post, type Resource } from '../shared/types'
import { normalizeUrl } from '../shared/url'
import { bestImageUrl } from './detect'

/** Smaller images in a post are avatars and the like. */
const MIN_PHOTO_PX = 100

interface Photo {
  url: string
  /** The largest version of a photo is kept; the first one when they're equal. */
  size: number
}

interface Site {
  name: string
  host: RegExp
  /** The post an image is a photo of; undefined for avatars, thumbnails of other posts, etc. */
  postOf(img: HTMLImageElement): string | undefined
  /** The post on screen. */
  current(doc: Document): string | undefined
  /** Photos the page itself lists, in order, and how many the post has (NaN when the page doesn't tell). */
  known(doc: Document, post: string): { photos: Photo[]; total: number }
  /** Compares versions of the same photo; 0 when `bestImageUrl` always finds the largest. */
  size(img: HTMLImageElement): number
  /** Asks the site for every photo of the post at full size, including ones the page doesn't show. */
  fetchAll?(doc: Document, post: string): Promise<{ photos: Photo[]; complete: boolean }>
}

/** The element nearest the middle of the screen; undefined when none is on screen. */
function nearest(els: Iterable<Element>): Element | undefined {
  const middle = innerHeight / 2
  let best: Element | undefined
  let distance = middle // nothing further away is on screen
  for (const el of els) {
    const r = el.getBoundingClientRect()
    const d = Math.max(r.top - middle, middle - r.bottom, 0)
    if (r.width < MIN_PHOTO_PX || d >= distance) continue
    best = el
    distance = d
  }
  return best
}

// Instagram: a post opened directly comes with data listing all its photos. Otherwise there are only the 2-3 slides
// next to the current one.

const codeIn = (url: string | null | undefined) => /\/p\/([\w-]+)/.exec(url ?? '')?.[1]

/** The post an element belongs to: the one its feed entry links to, else the one the page is about. */
function postCode(el: Element | undefined, doc: Document): string | undefined {
  const permalink = el?.closest('article')?.querySelector('a[href*="/p/"] time')?.closest('a')
  return codeIn(permalink?.getAttribute('href')) ?? codeIn(doc.URL)
}

interface Media {
  media_type?: unknown
  image_versions2?: { candidates?: { url?: unknown }[] }
}
const VIDEO = 2

const instagram: Site = {
  name: 'instagram',
  host: /(?:^|\.)instagram\.com$/,
  postOf(img) {
    const slide = img.closest('ul > li')
    if (!slide || slide.querySelector('video') || img.closest('a')) return undefined // linked images are thumbnails of other posts
    return postCode(img, img.ownerDocument)
  },
  current: (doc) => codeIn(doc.URL) ?? postCode(nearest(doc.querySelectorAll('article')), doc),
  known(doc, code) {
    for (const { textContent: json } of doc.querySelectorAll('script[type="application/json"]')) {
      if (!json?.includes('carousel_media') || !json.includes(code)) continue
      try {
        let slides: Media[] = []
        JSON.parse(json, (_, v) => {
          if (v?.code === code && Array.isArray(v.carousel_media)) slides = v.carousel_media
          return v
        })
        const photos = slides
          .filter((m) => m?.media_type !== VIDEO)
          .map((m) => normalizeUrl(String(m?.image_versions2?.candidates?.[0]?.url ?? ''), doc.baseURI)) // largest first
          .filter((url) => url !== null)
          .map((url) => ({ url, size: 0 }))
        if (photos.length) return { photos, total: photos.length }
      } catch {
        /* not the format we know: the photos seen while swiping still work */
      }
    }
    return { photos: [], total: NaN }
  },
  size: () => 0,
}

// Facebook: a post shows up to five tiles, the last one saying "+N"; the others only load in the photo viewer. Links to
// the photos and the viewer's address both name the post ("pcb.<id>"). Tiles are small and
// can be cropped. sourceUrl() gets the full size when the address gives it (`cstp`); fetchAll() gets the whole photo.

const PHOTO_SET = 'a[href*="pcb."]'
const photoSetIn = (url: string | null | undefined) => /\bpcb\.(\d+)/.exec(url ?? '')?.[1]

const facebook: Site = {
  name: 'facebook',
  host: /(?:^|\.)facebook\.com$/,
  postOf(img) {
    const inViewer = img.dataset.visualcompletion === 'media-vc-image'
    return photoSetIn(inViewer ? img.ownerDocument.URL : img.closest(PHOTO_SET)?.getAttribute('href'))
  },
  current: (doc) => photoSetIn(doc.URL) ?? photoSetIn(nearest(doc.querySelectorAll(PHOTO_SET))?.getAttribute('href')),
  known(doc, post) {
    const tiles = [...doc.querySelectorAll<HTMLImageElement>(`${PHOTO_SET} img`)].filter((img) => isPhoto(img) && facebook.postOf(img) === post)
    const photos = tiles.map((img) => photoOf(facebook, img)).filter((p) => p !== null)
    if (!photos.length) return { photos, total: NaN }
    const more = /^\+\s*(.+)$/.exec(tiles.at(-1)!.closest('a')!.textContent.trim())?.[1]
    // "+2" covers the last tile itself. Digits of other scripts aren't read: that gives NaN.
    return { photos, total: more ? photos.length - 1 + Number(more) : photos.length }
  },
  size(img) {
    const shown = img.naturalWidth * img.naturalHeight
    const [, w, h] = /[?&]cstp=mx(\d+)x(\d+)/.exec(img.currentSrc || img.src) ?? []
    return (w ? Number(w) * Number(h) : shown) + shown / 1e9 // same full size: the one shown larger, for when original size is off in Settings
  },
  async fetchAll(doc, post) {
    const tiles = [...doc.querySelectorAll<HTMLAnchorElement>(PHOTO_SET)].filter((a) => photoSetIn(a.href) === post).map((a) => a.href)
    const ids = new Set((tiles.length ? tiles : [doc.URL]).map((url) => /[?&]fbid=(\d+)/.exec(url)?.[1]).filter((id) => id !== undefined))
    const pages = await Promise.all([...ids].map((id) => photoPage(doc, post, id)))
    // The photos not shown follow the last tile, one page naming the next; the last photo leads back to the first.
    let next = pages.at(-1)?.next
    while (next && !ids.has(next) && ids.size < MAX_ZIP_FILES) {
      ids.add(next)
      const page = await photoPage(doc, post, next)
      pages.push(page)
      next = page?.next
    }
    return { photos: pages.flatMap((p) => p?.photo ?? []), complete: !!next && ids.has(next) && pages.every(Boolean) }
  },
}

const photoOf = (site: Site, img: HTMLImageElement): Photo | null => {
  const url = bestImageUrl(img)
  return url === null ? null : { url, size: site.size(img) }
}

interface FacebookMedia {
  __typename?: unknown
  id?: unknown
  image?: { uri?: unknown }
}

/** Read a photo's own page, which has the full, uncropped photo and the id of the next one. Null when it can't be read. */
async function photoPage(doc: Document, post: string, id: string): Promise<{ photo?: Photo; next?: string } | null> {
  try {
    const res = await fetch(new URL(`/photo/?fbid=${id}&set=pcb.${post}`, doc.URL), { signal: AbortSignal.timeout(20_000) })
    if (!res.ok) return null
    let media: FacebookMedia | undefined
    let next: FacebookMedia | undefined
    for (const [, json] of (await res.text()).matchAll(/<script type="application\/json"[^>]*>(.*?)<\/script>/gs)) {
      if (!/"(?:currMedia|nextMediaAfterNodeId)"/.test(json!)) continue
      JSON.parse(json!, (k, v) => {
        if (k === 'currMedia' && v?.id === id) media = v
        else if (k === 'nextMediaAfterNodeId' && v?.id) next = v
        return v
      })
    }
    if (!media) return null
    const url = media.__typename === 'Photo' ? normalizeUrl(String(media.image?.uri ?? ''), doc.baseURI) : null // else a video's cover
    return { photo: url ? { url, size: Infinity } : undefined, next: next && String(next.id) }
  } catch {
    return null // offline, refused, or not the format we know: the photos in the page still work
  }
}

const isPhoto = (img: HTMLImageElement) => img.getBoundingClientRect().width >= MIN_PHOTO_PX

export const postSite = (host: string): Site | undefined => [instagram, facebook].find((s) => s.host.test(host))

const add = (photos: Map<string, Photo>, photo: Photo | null) => {
  const name = photo?.url.startsWith('http') ? new URL(photo.url).pathname.split('/').pop()! : ''
  if (!name || name.endsWith('.gif')) return // GIFs are comments
  if (photo!.size > (photos.get(name)?.size ?? -1)) photos.set(name, photo!) // a replaced photo keeps its place
}

/** One resource per photo, from its largest version. */
const toResources = (site: Site, post: string, versions: Photo[]) => {
  const photos = new Map<string, Photo>()
  for (const photo of versions) add(photos, photo)
  return [...photos.values()].map(({ url }, i): Resource => ({ url, kind: 'image', filename: `${site.name}-${post}-${i + 1}` })) // extension comes from the server
}

/** The post on screen with every photo at full size; photos the site doesn't return stay as `known`, from trackPosts, has them. */
export async function fetchPost(doc: Document, site: Site, known: Post): Promise<Post> {
  const post = site.current(doc)
  if (!post || !site.fetchAll) return known
  const all = await site.fetchAll(doc, post)
  const photos = toResources(site, post, [...all.photos, ...known.photos.map(({ url }) => ({ url, size: 0 }))])
  return { photos, complete: all.complete || (known.complete && photos.length === known.photos.length) }
}

/**
 * Both sites keep only part of a multi-photo post in the page, so remember each photo as it loads.
 * Returns a function giving the photos of the post on screen, or undefined when it isn't a multi-photo post.
 */
export function trackPosts(doc: Document, site: Site): () => Post | undefined {
  /** Post → file name (the rest of the address can change) → photo. */
  const seen = new Map<string, Map<string, Photo>>()

  const remember = (img: unknown) => {
    if (!(img instanceof HTMLImageElement)) return
    const post = site.postOf(img)
    if (!post || !isPhoto(img)) return
    if (!seen.has(post)) seen.set(post, new Map())
    add(seen.get(post)!, photoOf(site, img))
  }
  for (const img of doc.images) if (img.naturalWidth) remember(img) // loaded already; 0 while loading or when broken
  doc.addEventListener('load', (e) => remember(e.target), true) // load doesn't bubble

  return () => {
    const post = site.current(doc)
    if (!post) return undefined
    const known = site.known(doc, post)
    const photos = toResources(site, post, [...known.photos, ...(seen.get(post)?.values() ?? [])])
    if (photos.length < 2) return undefined
    return { photos, complete: photos.length >= known.total, ...(site.fetchAll ? { fetchable: true } : {}) }
  }
}
