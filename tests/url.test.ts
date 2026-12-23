import { describe, expect, it } from 'vitest'
import { MAX_RESOURCES, MAX_URL_LENGTH, isMsg } from '../src/shared/types'
import {
  archiveFilename, sourceUrl, ensureExt, filenameFromUrl, googleOriginalUrl, isSignedUrl, mapHttpStatus, mapInterrupt, mimeMatches, normalizeUrl,
  parseContentDisposition, parseSrcset, pickFilename, policyError, sanitizeFilename, sanitizeFolder,
} from '../src/shared/url'
import { compareImageQuality, parseImageVariant } from '../src/shared/variants'

const base = 'https://example.com/dir/page.html'

describe('normalizeUrl', () => {
  it('resolves relative URLs, drops fragment and default port, lowercases host, keeps query', () => {
    expect(normalizeUrl('../a.jpg?x=1#frag', base)).toBe('https://example.com/a.jpg?x=1')
    expect(normalizeUrl('HTTPS://EXAMPLE.com:443/A.jpg', base)).toBe('https://example.com/A.jpg')
  })
  it('rejects non-http schemes except data:image', () => {
    expect(normalizeUrl('javascript:alert(1)', base)).toBeNull()
    expect(normalizeUrl('blob:https://example.com/1234', base)).toBeNull()
    expect(normalizeUrl('data:text/html,hi', base)).toBeNull()
    expect(normalizeUrl('data:image/png;base64,AAAA', base)).toMatch(/^data:image\/png/)
    expect(normalizeUrl('', base)).toBeNull()
    expect(normalizeUrl('http://[bad', base)).toBeNull()
  })
})

describe('srcset', () => {
  const best = (s: string) => parseSrcset(s).toSorted((a, b) => b.score - a.score)[0]?.url

  it('parses w and x descriptors and scores the largest highest', () => {
    expect(parseSrcset('a.jpg 480w, b.jpg 1080w,c.jpg 800w')).toEqual([
      { url: 'a.jpg', score: 480, unit: 'w' },
      { url: 'b.jpg', score: 1080, unit: 'w' },
      { url: 'c.jpg', score: 800, unit: 'w' },
    ])
    expect(parseSrcset('a.jpg, b.jpg 2x')).toEqual([
      { url: 'a.jpg', score: 1, unit: 'x' },
      { url: 'b.jpg', score: 2, unit: 'x' },
    ])
    expect(best('a.jpg, b.jpg 2x, c.jpg 1.5x')).toBe('b.jpg')
  })
  it('keeps commas inside URLs (CDN transforms)', () => {
    expect(best('https://cdn.x/w_200,h_100/a.jpg 200w, https://cdn.x/w_900,h_450/a.jpg 900w')).toBe('https://cdn.x/w_900,h_450/a.jpg')
  })
  it('tolerates malformed input', () => {
    expect(parseSrcset('  ,, ')).toEqual([])
    expect(best('only.jpg')).toBe('only.jpg')
    // Per the HTML spec a URL runs to whitespace, so this is ONE candidate.
    expect(best('a.jpg,b.jpg 2x')).toBe('a.jpg,b.jpg')
  })
})

describe('filenames', () => {
  it('takes the decoded last path segment', () => {
    expect(filenameFromUrl('https://x.com/a/My%20Photo.jpg?w=1')).toBe('My Photo.jpg')
  })
  it('falls back when the URL has no name', () => {
    expect(filenameFromUrl('https://x.com/', 'Page title-1')).toBe('Page title-1')
    expect(filenameFromUrl('data:image/png;base64,AA', 'img')).toBe('img')
    expect(filenameFromUrl('https://x.com/%E0%A4%A', 'fb')).toBe('fb')
  })
  it('sanitizes reserved characters, traversal and length', () => {
    expect(sanitizeFilename('../../etc/passwd')).toBe('_.._etc_passwd')
    expect(sanitizeFilename('a<b>:c"d|e?f*.png')).toBe('a_b__c_d_e_f_.png')
    expect(sanitizeFilename('...hidden. ')).toBe('hidden')
    expect(sanitizeFilename('x'.repeat(300))).toHaveLength(150)
    expect(sanitizeFilename(`${'a'.repeat(149)}.png`)).toBe('a'.repeat(149))
  })
  it('protects Windows device names and keeps paths within the download budget', () => {
    expect(sanitizeFilename('CON')).toBe('CON_')
    expect(sanitizeFilename('con.txt')).toBe('con_.txt')
    expect(sanitizeFilename('LPT9.pdf')).toBe('LPT9_.pdf')
    expect(sanitizeFilename('aux')).toBe('aux_')
    expect(sanitizeFilename('COM0.txt')).toBe('COM0.txt')
    expect(sanitizeFolder('CON/PRN/ok')).toBe('CON_/PRN_/ok')
    // Cutting to the length cap must not leave a trailing dot/space or half an emoji.
    const a150 = 'a'.repeat(150)
    expect(sanitizeFolder(`${a150}/bbbbbbb. cc`)).toBe(`${a150}/bbbbbbb`)
    expect(sanitizeFolder(`${a150}/bbbbbbbb😀x`)).toBe(`${a150}/bbbbbbbb`)
    expect(sanitizeFilename(`${'a'.repeat(149)}😀`)).toBe('a'.repeat(149))

    const longName = `${'a'.repeat(300)}.jpg`
    const out = pickFilename(longName, 'fallback', 'image/jpeg', 'A/'.repeat(40))
    expect(out.length).toBeLessThanOrEqual(200)
    expect(out.endsWith('.jpg')).toBe(true)
    expect(pickFilename('CON', 'fallback', 'text/plain')).toBe('CON_.txt')
  })
  it('adds an extension from MIME only when missing', () => {
    expect(ensureExt('photo', 'image/jpeg')).toBe('photo.jpg')
    expect(ensureExt('photo', 'image/svg+xml; charset=utf-8')).toBe('photo.svg')
    expect(ensureExt('photo.png', 'image/jpeg')).toBe('photo.png')
    expect(ensureExt('Report 2026.01', 'application/pdf')).toBe('Report 2026.01.pdf')
    expect(ensureExt('photo.2026', 'image/jpeg')).toBe('photo.2026.jpg')
    expect(ensureExt('report', 'application/pdf')).toBe('report.pdf')
    expect(ensureExt('clip', 'video/mp4')).toBe('clip.mp4')
    expect(ensureExt('clip', 'video/webm')).toBe('clip.webm')
    expect(ensureExt('blob', undefined)).toBe('blob')
  })
})

describe('MIME validation', () => {
  it('rejects HTML for any kind and non-images for images', () => {
    expect(mimeMatches('image', 'text/html; charset=utf-8')).toBe(false)
    expect(mimeMatches('document', 'text/html')).toBe(false)
    expect(mimeMatches('image', 'application/pdf')).toBe(false)
    expect(mimeMatches('image', 'image/webp')).toBe(true)
    expect(mimeMatches('image', 'video/mp4')).toBe(true)
    expect(mimeMatches('image', 'video/webm')).toBe(true)
    expect(mimeMatches('image', 'application/octet-stream')).toBe(true)
    expect(mimeMatches('document', 'application/pdf')).toBe(true)
    expect(mimeMatches('image', undefined)).toBe(true)
    expect(mimeMatches('image', 'application/xml', 'logo.svg')).toBe(true)
    expect(mimeMatches('image', 'text/xml; charset=utf-8', 'https://a.com/icon.svg?v=1')).toBe(true)
    expect(mimeMatches('image', 'application/xml', 'photo.jpg')).toBe(false)
  })
})

describe('policy and errors', () => {
  it('maps interrupt reasons, treating signed URLs as expired', () => {
    expect(mapInterrupt('NETWORK_FAILED', 'https://a/x')).toBe('network')
    expect(mapInterrupt('NETWORK_TIMEOUT', 'https://a/x')).toBe('timeout')
    expect(mapInterrupt('SERVER_FORBIDDEN', 'https://a/x')).toBe('forbidden')
    expect(mapInterrupt('SERVER_FORBIDDEN', 'https://a/x?X-Amz-Expires=60&X-Amz-Signature=ab')).toBe('expired')
    expect(mapInterrupt('SERVER_BAD_CONTENT', 'https://a/x')).toBe('not-found')
    expect(mapInterrupt('SERVER_FAILED', 'https://a/x')).toBe('server')
    expect(mapInterrupt('SERVER_FAILED', 'https://a/x?token=1')).toBe('expired')
    expect(mapInterrupt('FILE_NO_SPACE', 'https://a/x')).toBe('disk')
    expect(mapInterrupt('USER_CANCELED', 'https://a/x')).toBe('cancelled')
    expect(mapInterrupt(undefined, 'https://a/x')).toBe('unknown')
    expect(isSignedUrl('https://a/x?width=10')).toBe(false)
    expect(mapHttpStatus(403, 'https://a/x')).toBe('forbidden')
    expect(mapHttpStatus(403, 'https://a/x?sig=1')).toBe('expired')
    expect(mapHttpStatus(404, 'https://a/x')).toBe('not-found')
    expect(mapHttpStatus(410, 'https://a/x')).toBe('not-found')
    expect(mapHttpStatus(502, 'https://a/x')).toBe('server')
    expect(mapHttpStatus(429, 'https://a/x')).toBe('rate-limited')
    expect(parseContentDisposition('attachment; filename="Quarterly Export.pdf"')).toBe('Quarterly Export.pdf')
    expect(parseContentDisposition("attachment; filename*=UTF-8''My%20Report.pdf")).toBe('My Report.pdf')
    expect(archiveFilename('My Gallery: 2026', 'https://example.com/')).toBe('My Gallery_ 2026.zip')
    expect(archiveFilename('', 'https://www.reddit.com/r/pics')).toBe('www.reddit.com.zip')
  })
})

describe('isMsg', () => {
  it('accepts valid messages and rejects malformed ones', () => {
    expect(isMsg({ type: 'clearHistory' })).toBe(true)
    const item = { url: 'https://a/x.jpg', kind: 'image' as const, filename: 'x', pageUrl: 'https://a' }
    expect(isMsg({ type: 'download', origin: 'popup', items: [item] })).toBe(true)
    expect(isMsg({ type: 'download', origin: 'popup', items: Array.from({ length: MAX_RESOURCES }, () => item) })).toBe(true)
    expect(isMsg({ type: 'download', origin: 'popup', items: Array.from({ length: MAX_RESOURCES + 1 }, () => item) })).toBe(false)
    const midData = `data:image/png;base64,${'A'.repeat(120_000)}`
    expect(normalizeUrl(midData, base)).toBe(midData)
    expect(policyError(midData)).toBeNull()
    expect(isMsg({ type: 'download', origin: 'popup', items: [{ ...item, url: midData }] })).toBe(true)
    const hugeData = `data:image/png;base64,${'A'.repeat(MAX_URL_LENGTH)}`
    expect(normalizeUrl(hugeData, base)).toBeNull()
    expect(policyError(hugeData)).toBe('unsupported-url')
    expect(isMsg({ type: 'download', origin: 'popup', items: [{ ...item, url: hugeData }] })).toBe(false)
    expect(isMsg({ type: 'download', origin: 'popup', items: [{ url: 1, kind: 'image' }] })).toBe(false)
    expect(isMsg({ type: 'download', origin: 'evil', items: [] })).toBe(false)
    expect(isMsg({ type: 'nope' })).toBe(false)
    expect(isMsg(null)).toBe(false)
  })
})

describe('image variant canonicalization and quality ranking', () => {
  const imageAssetKey = (url: string) => parseImageVariant(url).key
  const rank = (url: string, extra: { actualWidth?: number; actualHeight?: number; srcsetWidth?: number } = {}) => ({
    url,
    variant: parseImageVariant(url),
    ...extra,
  })

  it('produces the same canonical key for resized/re-encoded variants of the same image', () => {
    // Query resizers (Unsplash, Shopify, Imgix, Twitter)
    expect(imageAssetKey('https://cdn.example.com/photo.jpg?w=300&q=70&fm=webp')).toBe(
      imageAssetKey('https://cdn.example.com/photo.jpg?w=1600&q=95&fm=jpg'),
    )
    expect(imageAssetKey('https://shop.example.com/p.jpg?v=123&width=300')).toBe(
      imageAssetKey('https://shop.example.com/p.jpg?v=123&width=1600'),
    )
    expect(imageAssetKey('https://pbs.twimg.com/media/Abc123?format=webp&name=small')).toBe(
      imageAssetKey('https://pbs.twimg.com/media/Abc123?format=jpg&name=orig'),
    )

    // Next.js / Cloudflare / WordPress Photon proxies
    expect(imageAssetKey('https://site.com/_next/image?url=%2Fhero.jpg&w=384&q=75')).toBe(
      imageAssetKey('https://site.com/hero.jpg'),
    )
    expect(imageAssetKey('https://site.com/cdn-cgi/image/width=400,quality=80/img/hero.jpg')).toBe(
      imageAssetKey('https://site.com/img/hero.jpg'),
    )
    expect(imageAssetKey('https://i0.wp.com/site.com/wp-content/hero.jpg?resize=300,200')).toBe(
      imageAssetKey('https://site.com/wp-content/hero.jpg'),
    )

    // Path transforms (Cloudinary, ImageKit, Wikimedia, Google CDN)
    expect(imageAssetKey('https://res.cloudinary.com/demo/image/upload/c_fill,w_400,q_auto/v1/cat.jpg')).toBe(
      imageAssetKey('https://res.cloudinary.com/demo/image/upload/v1/cat.jpg'),
    )
    expect(imageAssetKey('https://ik.imagekit.io/demo/tr:w-400,h-300/cat.jpg')).toBe(
      imageAssetKey('https://ik.imagekit.io/demo/tr:w-1600/cat.jpg'),
    )
    expect(imageAssetKey('https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Cat.jpg/320px-Cat.jpg')).toBe(
      imageAssetKey('https://upload.wikimedia.org/wikipedia/commons/a/ab/Cat.jpg'),
    )
    expect(imageAssetKey('https://lh3.googleusercontent.com/abc123=w400-h300')).toBe(
      imageAssetKey('https://lh3.googleusercontent.com/abc123=s0'),
    )

    // Filename suffixes (WordPress WxH, width, named size, retina @2x, Amazon)
    expect(imageAssetKey('https://example.com/photo-300x200.jpg')).toBe(imageAssetKey('https://example.com/photo.jpg'))
    expect(imageAssetKey('https://example.com/banner-800w.webp')).toBe(imageAssetKey('https://example.com/banner-1600w.jpg'))
    expect(imageAssetKey('https://example.com/shot_thumb.jpg')).toBe(imageAssetKey('https://example.com/shot_large.jpg'))
    expect(imageAssetKey('https://example.com/icon.png')).toBe(imageAssetKey('https://example.com/icon@2x.png'))
    expect(imageAssetKey('https://m.media-amazon.com/images/I/61abc._SX300_.jpg')).toBe(
      imageAssetKey('https://m.media-amazon.com/images/I/61abc._AC_SL1500_.jpg'),
    )
  })

  it('keeps genuinely different images distinct', () => {
    expect(imageAssetKey('https://example.com/img.php?id=1')).not.toBe(imageAssetKey('https://example.com/img.php?id=2'))
    expect(imageAssetKey('https://example.com/img.php?name=cat.jpg')).not.toBe(imageAssetKey('https://example.com/img.php?name=dog.jpg'))
    expect(imageAssetKey('https://example.com/file?token=aaa')).not.toBe(imageAssetKey('https://example.com/file?token=bbb'))
    expect(imageAssetKey('https://example.com/page-1.jpg')).not.toBe(imageAssetKey('https://example.com/page-2.jpg'))
    expect(imageAssetKey('https://example.com/1.jpeg')).not.toBe(imageAssetKey('https://example.com/2.jpeg'))
    expect(imageAssetKey('https://example.com/thumb.jpg')).not.toBe(imageAssetKey('https://example.com/large.jpg'))
    expect(imageAssetKey('https://example.com/logo.svg')).not.toBe(imageAssetKey('https://example.com/logo.png'))
    expect(imageAssetKey('https://example.com/anim.gif')).not.toBe(imageAssetKey('https://example.com/anim.jpg'))
    expect(imageAssetKey('https://example.com/anim.mp4')).not.toBe(imageAssetKey('https://example.com/anim.jpg'))
    expect(imageAssetKey('https://example.com/anim.mp4')).not.toBe(imageAssetKey('https://example.com/anim.gif'))
    expect(imageAssetKey('https://example.com/clip-300x200.mp4')).toBe(imageAssetKey('https://example.com/clip.mp4'))
    // Conservative canonicalization: avoid false merges on generic params, non-Cloudinary paths, content transforms, and size-label assets.
    expect(imageAssetKey('https://example.com/img.php?s=101')).not.toBe(imageAssetKey('https://example.com/img.php?s=102'))
    expect(imageAssetKey('https://example.com/icon.php?name=small')).not.toBe(imageAssetKey('https://example.com/icon.php?name=large'))
    expect(imageAssetKey('https://example.com/v1/c_123/photo.jpg')).not.toBe(imageAssetKey('https://example.com/v1/c_456/photo.jpg'))
    expect(imageAssetKey('https://res.cloudinary.com/demo/image/upload/e_grayscale,w_400/v1/cat.jpg')).not.toBe(
      imageAssetKey('https://res.cloudinary.com/demo/image/upload/v1/cat.jpg'),
    )
    expect(imageAssetKey('https://res.cloudinary.com/demo/image/upload/c_crop,w_400,h_400/v1/cat.jpg')).not.toBe(
      imageAssetKey('https://res.cloudinary.com/demo/image/upload/v1/cat.jpg'),
    )
    expect(imageAssetKey('https://example.com/shirt_small.jpg')).not.toBe(imageAssetKey('https://example.com/shirt_large.jpg'))
    expect(imageAssetKey('https://example.com/ui_sm.png')).not.toBe(imageAssetKey('https://example.com/ui_lg.png'))
    expect(imageAssetKey('https://site.com/cdn-cgi/image/w=400/https://other.com/img.php?id=1')).not.toBe(
      imageAssetKey('https://site.com/cdn-cgi/image/w=400/https://other.com/img.php?id=2'),
    )
  })

  it('ranks higher-quality variants above lower-quality ones', () => {
    // Higher explicit width beats loaded thumbnail
    expect(
      compareImageQuality(
        rank('https://cdn.example.com/photo.jpg?w=1600'),
        rank('https://cdn.example.com/photo.jpg?w=300', { actualWidth: 300, actualHeight: 200 }),
      ),
    ).toBeGreaterThan(0)

    // Unresized original beats downscaled variant even when only the thumbnail is loaded
    expect(
      compareImageQuality(
        rank('https://example.com/photo.jpg'),
        rank('https://example.com/photo-300x200.jpg', { actualWidth: 300, actualHeight: 200 }),
      ),
    ).toBeGreaterThan(0)
    expect(
      compareImageQuality(
        rank('https://site.com/hero.jpg'),
        rank('https://site.com/_next/image?url=%2Fhero.jpg&w=1920&q=75'),
      ),
    ).toBeGreaterThan(0)

    // Density @2x beats loaded @1x
    expect(
      compareImageQuality(
        rank('https://example.com/icon@2x.png'),
        rank('https://example.com/icon.png', { actualWidth: 100, actualHeight: 100 }),
      ),
    ).toBeGreaterThan(0)

    // Named size tiers: orig > large > small > thumb
    expect(
      compareImageQuality(
        rank('https://pbs.twimg.com/media/Abc?format=jpg&name=orig'),
        rank('https://pbs.twimg.com/media/Abc?format=jpg&name=large'),
      ),
    ).toBeGreaterThan(0)
    expect(
      compareImageQuality(
        rank('https://example.com/shot_large.jpg'),
        rank('https://example.com/shot_thumb.jpg', { actualWidth: 150, actualHeight: 150 }),
      ),
    ).toBeGreaterThan(0)
    expect(
      compareImageQuality(
        rank('https://pbs.twimg.com/media/Abc?format=jpg&name=large'),
        rank('https://pbs.twimg.com/media/Abc?format=jpg&name=360x360'),
      ),
    ).toBeGreaterThan(0)
    expect(
      compareImageQuality(
        rank('https://example.com/shot-2400x1600.jpg'),
        rank('https://example.com/shot_large.jpg'),
      ),
    ).toBeGreaterThan(0)

    // Higher quality param breaks width ties
    expect(
      compareImageQuality(
        rank('https://cdn.example.com/photo.jpg?w=1200&q=95'),
        rank('https://cdn.example.com/photo.jpg?w=1200&q=60'),
      ),
    ).toBeGreaterThan(0)

    // Loaded original still beats an upscaling proxy and WordPress Photon wrapper
    expect(
      compareImageQuality(
        rank('https://site.com/hero.jpg', { actualWidth: 400, actualHeight: 300 }),
        rank('https://site.com/_next/image?url=%2Fhero.jpg&w=1920&q=75'),
      ),
    ).toBeGreaterThan(0)
    expect(
      compareImageQuality(
        rank('https://site.com/wp-content/hero.jpg'),
        rank('https://i0.wp.com/site.com/wp-content/hero.jpg'),
      ),
    ).toBeGreaterThan(0)

    // Transitivity: no order-dependent cycles between original, numeric resize, and named tier
    const orig = rank('https://example.com/photo.jpg', { actualWidth: 900, actualHeight: 600 })
    const large = rank('https://example.com/photo_large.jpg')
    const w1000 = rank('https://example.com/photo-1000w.jpg')
    expect(compareImageQuality(orig, large)).toBeGreaterThan(0)
    expect(compareImageQuality(large, w1000)).toBeGreaterThan(0)
    expect(compareImageQuality(orig, w1000)).toBeGreaterThan(0)
  })
})

describe('sourceUrl', () => {
  it('asks Dropbox for the file instead of its preview page, and leaves other links alone', () => {
    expect(sourceUrl('https://www.dropbox.com/scl/fo/a/b/My%20Data.xlsx?rlkey=k&dl=0', false))
      .toBe('https://www.dropbox.com/scl/fo/a/b/My%20Data.xlsx?rlkey=k&dl=1')
    expect(sourceUrl('https://www.dropbox.com/s/abc/a.jpg', false)).toBe('https://www.dropbox.com/s/abc/a.jpg?dl=1')
    for (const url of ['https://www.dropbox.com/static/logo.png', 'https://notdropbox.com/s/a.jpg', 'https://lh3.googleusercontent.com/a=s96']) {
      expect(sourceUrl(url, false)).toBe(url)
    }
    expect(sourceUrl('https://lh3.googleusercontent.com/a=s96', true)).toBe('https://lh3.googleusercontent.com/a=s0')
  })

  it('asks Facebook for the full size, leaving the rest of the signed address as it is', () => {
    const tile = 'https://scontent-a.xx.fbcdn.net/v/t39/1_n.jpg?stp=dst-jpg_tt6&cstp=mx2048x1152&ctp=s590x590&_nc_gid=A%2Dz&oh=00_x&oe=1'
    expect(sourceUrl(tile, true)).toBe(tile.replace('&ctp=s590x590', ''))
    expect(sourceUrl(tile, false)).toBe(tile)
    for (const url of [tile.replace('fbcdn.net', 'example.com'), tile.replace('cstp=mx2048x1152&', '')]) expect(sourceUrl(url, true)).toBe(url)
  })
})

describe('googleOriginalUrl', () => {
  it('asks Google image servers for the original size', () => {
    expect(googleOriginalUrl('https://drive.google.com/u/0/drive-usercontent/FILEID=w200-h190-p-k-rw-v1-nu-iv3?auditContext=thumbnail'))
      .toBe('https://drive.google.com/u/0/drive-usercontent/FILEID=s0')
    expect(googleOriginalUrl('https://lh3.googleusercontent.com/a/abc123=s96-c')).toBe('https://lh3.googleusercontent.com/a/abc123=s0')
    expect(googleOriginalUrl('https://blogger.googleusercontent.com/img/b/xyz=w640-h400?authuser=1'))
      .toBe('https://blogger.googleusercontent.com/img/b/xyz=s0?authuser=1')
    expect(googleOriginalUrl('https://yt3.ggpht.com/abc=s88-c-k-c0x00ffffff-no-rj')).toBe('https://yt3.ggpht.com/abc=s0')
  })

  it('leaves other URLs alone', () => {
    for (const url of [
      'https://lh3.googleusercontent.com/abc123=s0', // already original
      'https://lh3.googleusercontent.com/abc123', // no size spec
      'https://drive.google.com/file/d/abc/view=w200', // not a drive-usercontent image
      'https://example.com/photo=w200-h100', // not Google
      'not a url',
    ]) expect(googleOriginalUrl(url)).toBe(url)
  })
})
