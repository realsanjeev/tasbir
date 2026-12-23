// @vitest-environment jsdom
// @vitest-environment-options { "url": "https://www.facebook.com/" }
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchPost, postSite, trackPosts } from '../src/content/posts'

const CDN = 'https://scontent.xx.fbcdn.net/v'
const place = (el: Element, top: number, width = 280) => {
  el.getBoundingClientRect = () => ({ width, height: 150, top, bottom: top + 150, left: 0, right: width, x: 0, y: top, toJSON: () => ({}) }) as DOMRect
}
function image(parent: Element, name: string, width = 280) {
  const img = document.createElement('img')
  img.src = `${CDN}/${name}.jpg?ctp=s590x590`
  place(img, 0, width)
  parent.append(img)
  img.dispatchEvent(new Event('load'))
  return img
}
/** A feed post with one tile per name; `more` is the "+N" on the last one. */
function post(id: string, names: string[], top: number, more = '') {
  const div = document.createElement('div')
  document.body.append(div)
  names.forEach((name, i) => {
    const a = document.createElement('a')
    a.href = `https://www.facebook.com/photo/?fbid=${i}&set=pcb.${id}&__tn__=x`
    place(a, top)
    div.append(a)
    image(a, name)
    if (more && i === names.length - 1) a.append(more)
  })
  return div
}
const start = () => trackPosts(document, postSite('www.facebook.com')!)
const names = (p: ReturnType<ReturnType<typeof trackPosts>>) => p?.photos.map((r) => /(\w+)\.jpg/.exec(r.url)![1])

beforeEach(() => {
  document.body.innerHTML = ''
  history.pushState(null, '', '/')
})

describe('Facebook posts', () => {
  it('lists the tiles of the post nearest the middle of the screen, and nothing when none is on screen', () => {
    const get = start()
    image(document.body, 'advert')
    const first = post('1', ['a', 'b'], -400)
    const second = post('2', ['c', 'd', 'e'], 300)
    expect(names(get())).toEqual(['c', 'd', 'e'])
    expect(get()).toMatchObject({ complete: true, photos: [{ filename: 'facebook-2-1', kind: 'image' }, {}, {}] })
    second.remove()
    expect(get()).toBeUndefined()
    first.querySelectorAll('a').forEach((a) => place(a, 100))
    expect(names(get())).toEqual(['a', 'b'])
  })

  it('adds photos seen in the viewer until the "+N" is reached', () => {
    const get = start()
    post('7', ['a', 'b', 'c'], 300, '+3')
    expect(get()!.complete).toBe(false)

    history.pushState(null, '', '/photo/?fbid=9&set=pcb.7')
    const viewer = image(document.body, 'b', 920)
    viewer.dataset.visualcompletion = 'media-vc-image'
    for (const name of ['b', 'd', 'e']) {
      viewer.src = `${CDN}/${name}.jpg`
      viewer.dispatchEvent(new Event('load'))
    }
    expect(names(get())).toEqual(['a', 'b', 'c', 'd', 'e'])
    expect(get()!.complete).toBe(true)
  })

  it('replaces a tile with the larger version from the viewer, in the same place, and never with a smaller one', () => {
    const get = start()
    const show = (img: HTMLImageElement, src: string, naturalWidth: number, naturalHeight = naturalWidth / 2) => {
      Object.defineProperty(img, 'naturalWidth', { value: naturalWidth, configurable: true })
      Object.defineProperty(img, 'naturalHeight', { value: naturalHeight, configurable: true })
      img.src = `${CDN}/${src}`
      img.dispatchEvent(new Event('load'))
    }
    const [a, b, c] = post('5', ['a', 'b', 'c'], 300).querySelectorAll('img')
    show(a!, 'a.jpg?v=tile', 590)
    show(b!, 'b.jpg?cstp=mx2048x1152&ctp=s590x590', 590) // the full size is in the address
    show(c!, 'c.jpg?cstp=mx1086x1086&ctp=s590x590', 590, 590) // cropped to a square

    history.pushState(null, '', '/photo/?fbid=9&set=pcb.5')
    const viewer = image(document.body, 'a', 920)
    viewer.dataset.visualcompletion = 'media-vc-image'
    show(viewer, 'a.jpg?v=viewer', 1500)
    show(viewer, 'a.jpg?v=preview', 200)
    show(viewer, 'b.jpg?v=viewer', 1500)
    expect(get()!.photos.map((p) => p.url.split('/').pop())).toEqual(['a.jpg?v=viewer', 'b.jpg?cstp=mx2048x1152&ctp=s590x590', 'c.jpg?cstp=mx1086x1086&ctp=s590x590'])
    show(viewer, 'c.jpg?cstp=mx1086x1448', 1086, 1448)
    expect(get()!.photos[2]!.url).toContain('mx1086x1448')
    show(viewer, 'b.jpg?cstp=mx2048x1152&ctp=p960x960', 960)
    expect(get()!.photos[1]!.url).toContain('ctp=p960x960')
  })

  it('gets the whole post at full size from the photo pages, and keeps the tiles when those can’t be read', async () => {
    const site = postSite('www.facebook.com')!
    const get = start()
    post('6', ['a', 'b'], 300, '+4') // photo ids 0 and 1; 2 to 4 are hidden, 3 is a video
    const pages = ['a', 'b', 'c', 'd', 'e'].map((name, i) => ({
      currMedia: { __typename: i === 3 ? 'Video' : 'Photo', id: `${i}`, image: { uri: `${CDN}/${name}.jpg?full` } },
      nextMediaAfterNodeId: { id: `${(i + 1) % 5}` },
    }))
    const other = { currMedia: { __typename: 'Photo', id: '99', image: { uri: `${CDN}/other.jpg` } } }
    const broken = new Set<string>()
    const fetched: string[] = []
    vi.stubGlobal('fetch', async (url: URL) => {
      const id = url.searchParams.get('fbid')!
      fetched.push(`${url.pathname}${url.search}`)
      return new Response(broken.has(id) ? 'Log in' : [other, { data: pages[Number(id)] }].map((d) => `<script type="application/json" data-sjs>${JSON.stringify(d)}</script>`).join('\n'))
    })
    const urls = async () => {
      const { photos, complete } = await fetchPost(document, site, get()!)
      return [complete, ...photos.map((p) => p.url.split('/').pop())]
    }
    expect(get()).toMatchObject({ complete: false, fetchable: true })
    expect(await urls()).toEqual([true, 'a.jpg?full', 'b.jpg?full', 'c.jpg?full', 'e.jpg?full'])
    expect(fetched).toEqual([0, 1, 2, 3, 4].map((id) => `/photo/?fbid=${id}&set=pcb.6`))
    broken.add('0')
    expect(await urls()).toEqual([false, 'b.jpg?full', 'c.jpg?full', 'e.jpg?full', 'a.jpg?ctp=s590x590'])
    for (const id of ['1', '2']) broken.add(id)
    expect(await urls()).toEqual([false, 'a.jpg?ctp=s590x590', 'b.jpg?ctp=s590x590'])
    vi.unstubAllGlobals()
  })

  it('works in a viewer opened directly, and treats an unreadable "+N" as an unknown total', () => {
    history.pushState(null, '', '/photo/?fbid=9&set=pcb.8')
    const get = start()
    const viewer = image(document.body, 'x', 920)
    viewer.dataset.visualcompletion = 'media-vc-image'
    viewer.dispatchEvent(new Event('load'))
    expect(get()).toBeUndefined()
    viewer.src = `${CDN}/y.jpg`
    viewer.dispatchEvent(new Event('load'))
    expect(names(get())).toEqual(['x', 'y'])
    expect(get()!.complete).toBe(false)

    history.pushState(null, '', '/')
    post('9', ['a', 'b'], 300, '+२')
    expect(get()!.complete).toBe(false)
  })
})
