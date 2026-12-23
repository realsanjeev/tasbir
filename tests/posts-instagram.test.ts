// @vitest-environment jsdom
// @vitest-environment-options { "url": "https://www.instagram.com/" }
import { beforeEach, describe, expect, it } from 'vitest'
import { postSite, trackPosts } from '../src/content/posts'

const CDN = 'https://scontent.cdninstagram.com/v'
const rect = (width: number, top = 0, height = 500) => () => ({ width, height, top, bottom: top + height, left: 0, right: width, x: 0, y: top, toJSON: () => ({}) }) as DOMRect

/** Add an image to `parent` and let it load, as Instagram does for the slides around the current one. */
function load(parent: Element, name: string, width = 480) {
  const img = document.createElement('img')
  img.src = `${CDN}/${name}?sig=${Math.random()}`
  img.getBoundingClientRect = rect(width)
  parent.append(img)
  img.dispatchEvent(new Event('load'))
  return img
}
const slides = (parent: Element) => {
  parent.insertAdjacentHTML('beforeend', '<div role="presentation"><ul><li></li><li></li></ul></div>')
  return [...parent.querySelectorAll('li')] as [HTMLLIElement, HTMLLIElement]
}
const names = (post: ReturnType<ReturnType<typeof trackPosts>>) => post?.photos.map((p) => new URL(p.url).pathname.split('/').pop())

beforeEach(() => {
  document.body.innerHTML = '<main></main>'
  history.pushState(null, '', '/')
})

describe('Instagram posts', () => {
  it('remembers photos swiped out of the page, once each, and nothing but the photos', () => {
    history.pushState(null, '', '/natgeo/p/Abc-1/')
    const main = document.querySelector('main')!
    const [a, b] = slides(main)
    // Already in the page when the script starts: one loaded, one broken.
    Object.defineProperty(load(a, '0.jpg'), 'naturalWidth', { value: 1080 })
    load(b, 'broken.jpg')
    const post = trackPosts(document, postSite('www.instagram.com')!)
    expect(post()).toBeUndefined() // a single photo is not a multi-photo post
    load(a, '1.jpg')
    load(b, '2.jpg')
    a.replaceChildren()
    b.replaceChildren()
    load(a, '3.jpg')
    load(b, '2.jpg') // swiped back, signed anew
    load(a, 'avatar.jpg', 32)
    load(b, 'comment.gif')
    main.insertAdjacentHTML('beforeend', '<a href="/natgeo/p/Other/"></a>')
    load(main.querySelector('a')!, 'thumbnail.jpg')
    a.append(document.createElement('video'))
    load(a, 'video-cover.jpg')

    history.pushState(null, '', '/natgeo/p/Abc-1/?img_index=3')
    expect(names(post())).toEqual(['0.jpg', '1.jpg', '2.jpg', '3.jpg'])
    expect(post()!.complete).toBe(false)
    expect(post()!.photos[0]).toMatchObject({ kind: 'image', filename: 'instagram-Abc-1-1' })
    history.pushState(null, '', '/natgeo/p/Next/')
    expect(post()).toBeUndefined()
  })

  it('takes every photo in order from the data embedded in the page, without videos', () => {
    history.pushState(null, '', '/p/Abc/')
    const media = (n: number, media_type = 1) => ({ media_type, image_versions2: { candidates: [{ url: `${CDN}/${n}.jpg` }, { url: `${CDN}/${n}-small.jpg` }] } })
    const script = document.createElement('script')
    script.type = 'application/json'
    script.textContent = JSON.stringify({ a: [{ code: 'Other', carousel_media: [media(8), media(9)] }, { b: { code: 'Abc', carousel_media: [media(1), media(2, 2), media(3)] } }] })
    document.body.append(script)
    const post = trackPosts(document, postSite('www.instagram.com')!)
    expect(names(post())).toEqual(['1.jpg', '3.jpg'])
    expect(post()!.complete).toBe(true)
  })

  it('picks the post in the middle of the feed, and falls back to seen photos when the embedded data is unreadable', () => {
    document.body.insertAdjacentHTML('beforeend', '<script type="application/json">{"carousel_media": Two</script>')
    const post = trackPosts(document, postSite('www.instagram.com')!)
    const [one, two] = ['One', 'Two'].map((code, i) => {
      const article = document.createElement('article')
      article.innerHTML = `<a href="/someone/p/${code}/"><time>1h</time></a>`
      article.getBoundingClientRect = rect(480, i * 600 - 500)
      document.querySelector('main')!.append(article)
      const [a, b] = slides(article)
      load(a, `${code}-a.jpg`)
      load(b, `${code}-b.jpg`)
      return article
    })
    expect(names(post())).toEqual(['Two-a.jpg', 'Two-b.jpg'])
    two!.remove()
    one!.getBoundingClientRect = rect(480, 100)
    expect(names(post())).toEqual(['One-a.jpg', 'One-b.jpg'])
  })
})
