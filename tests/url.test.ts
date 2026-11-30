import { describe, expect, it } from 'vitest'
import { isMsg } from '../src/shared/types'
import {
  ensureExt, filenameFromUrl, isSignedUrl, mapInterrupt, mimeMatches, normalizeUrl, parseSrcset, pickLargest, sanitizeFilename,
} from '../src/shared/url'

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
  it('parses w and x descriptors and picks the largest', () => {
    expect(parseSrcset('a.jpg 480w, b.jpg 1080w,c.jpg 800w')).toEqual([
      { url: 'a.jpg', score: 480 }, { url: 'b.jpg', score: 1080 }, { url: 'c.jpg', score: 800 },
    ])
    expect(pickLargest('a.jpg, b.jpg 2x, c.jpg 1.5x')).toBe('b.jpg')
  })
  it('keeps commas inside URLs (CDN transforms)', () => {
    expect(pickLargest('https://cdn.x/w_200,h_100/a.jpg 200w, https://cdn.x/w_900,h_450/a.jpg 900w')).toBe('https://cdn.x/w_900,h_450/a.jpg')
  })
  it('tolerates malformed input', () => {
    expect(parseSrcset('  ,, ')).toEqual([])
    expect(pickLargest('only.jpg')).toBe('only.jpg')
    // Per the HTML spec a URL runs to whitespace, so this is ONE candidate.
    expect(pickLargest('a.jpg,b.jpg 2x')).toBe('a.jpg,b.jpg')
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
  })
  it('adds an extension from MIME only when missing', () => {
    expect(ensureExt('photo', 'image/jpeg')).toBe('photo.jpg')
    expect(ensureExt('photo', 'image/svg+xml; charset=utf-8')).toBe('photo.svg')
    expect(ensureExt('photo.png', 'image/jpeg')).toBe('photo.png')
    expect(ensureExt('report', 'application/pdf')).toBe('report.pdf')
    expect(ensureExt('blob', undefined)).toBe('blob')
  })
})

describe('MIME validation', () => {
  it('rejects HTML for any kind and non-images for images', () => {
    expect(mimeMatches('image', 'text/html; charset=utf-8')).toBe(false)
    expect(mimeMatches('document', 'text/html')).toBe(false)
    expect(mimeMatches('image', 'application/pdf')).toBe(false)
    expect(mimeMatches('image', 'image/webp')).toBe(true)
    expect(mimeMatches('image', 'application/octet-stream')).toBe(true)
    expect(mimeMatches('document', 'application/pdf')).toBe(true)
    expect(mimeMatches('image', undefined)).toBe(true)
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
  })
})

describe('isMsg', () => {
  it('accepts valid messages and rejects malformed ones', () => {
    expect(isMsg({ type: 'scan', minSize: 10 })).toBe(true)
    expect(isMsg({ type: 'download', origin: 'popup', items: [{ url: 'https://a/x.jpg', kind: 'image', filename: 'x', pageUrl: 'https://a' }] })).toBe(true)
    expect(isMsg({ type: 'download', origin: 'popup', items: [{ url: 1, kind: 'image' }] })).toBe(false)
    expect(isMsg({ type: 'download', origin: 'evil', items: [] })).toBe(false)
    expect(isMsg({ type: 'nope' })).toBe(false)
    expect(isMsg(null)).toBe(false)
  })
})
