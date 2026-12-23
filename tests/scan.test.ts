import { describe, expect, it } from 'vitest'
import { mergeScans } from '../src/popup/scan'
import { MAX_RESOURCES, type Resource, type ScanResult } from '../src/shared/types'

const resource = (url: string, kind: Resource['kind'] = 'image'): Resource => ({
  url,
  kind,
  filename: url.split('/').pop() || 'file',
})

const top: ScanResult = {
  page: { url: 'https://example.com/', title: 'Top' },
  resources: [resource('https://example.com/top.jpg')],
}

const child: ScanResult = {
  page: { url: 'https://example.com/frame', title: 'Child' },
  resources: [
    resource('https://example.com/top.jpg'),
    resource('https://example.com/doc.pdf', 'document'),
    resource('https://example.com/frame.jpg'),
  ],
}

describe('mergeScans', () => {
  it('merges frames in frame order, uses the top page and dedupes by kind+url', () => {
    const merged = mergeScans([
      { frameId: 1, result: child },
      { frameId: 0, result: top },
    ])
    expect(merged).toEqual({
      page: top.page,
      resources: [top.resources[0], child.resources[1], child.resources[2]],
    })
  })

  it('keeps the post of the top frame', () => {
    const post = { photos: [resource('https://example.com/1.jpg'), resource('https://example.com/2.jpg')], complete: true }
    expect(mergeScans([{ frameId: 1, result: child }, { frameId: 0, result: { ...top, post } }])?.post).toEqual(post)
    expect(mergeScans([{ frameId: 0, result: top }])).not.toHaveProperty('post')
  })

  it('ignores results without a scan and returns null when nothing is usable', () => {
    expect(mergeScans([])).toBeNull()
    expect(mergeScans([{ frameId: 0, result: null }, { frameId: 1, result: {} }])).toBeNull()
  })

  it('uses the first available frame page when the top frame has no scan', () => {
    expect(mergeScans([{ frameId: 4, result: child }])?.page).toEqual(child.page)
  })

  it('caps the merged list at MAX_RESOURCES', () => {
    const big = (prefix: string): ScanResult => ({
      page: { url: 'https://example.com/', title: prefix },
      resources: Array.from({ length: MAX_RESOURCES + 1 }, (_, i) => resource(`https://example.com/${prefix}-${i}.jpg`)),
    })
    expect(mergeScans([{ frameId: 0, result: big('a') }, { frameId: 1, result: big('b') }])?.resources).toHaveLength(MAX_RESOURCES)
  })

  it('propagates the inline-data skip flag from any frame', () => {
    const withSkip: ScanResult = { ...top, skippedData: true }
    expect(mergeScans([{ frameId: 0, result: top }, { frameId: 1, result: withSkip }])?.skippedData).toBe(true)
    expect(mergeScans([{ frameId: 0, result: top }])?.skippedData).toBeUndefined()
  })

  it('keeps the same URL when it is both an image and a document', () => {
    const both: ScanResult = {
      page: { url: 'https://example.com/', title: 'Both' },
      resources: [resource('https://example.com/x', 'image'), resource('https://example.com/x', 'document')],
    }
    expect(mergeScans([{ frameId: 0, result: both }])?.resources).toHaveLength(2)
  })
})
