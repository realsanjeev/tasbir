import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/popup/App'
import { fileType, formatBytes } from '../src/popup/format'
import { DEFAULT_SETTINGS, type ScanResult } from '../src/shared/types'
import { flush, installChrome, type ChromeMock } from './chrome'

let c: ChromeMock
let root: Root
let el: HTMLDivElement

async function renderWith(result: ScanResult, frames?: { frameId: number; result: ScanResult }[]) {
  c = installChrome()
  c.tabs.query.mockResolvedValue([{ id: 5 }] as never)
  const scans = frames ?? [{ frameId: 0, result }]
  c.scripting.executeScript.mockImplementation((async (opts: unknown) => ('func' in (opts as object) ? scans : [])) as never)
  vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('cors'))))
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
  await act(async () => {
    root.render(<App />)
    await flush()
  })
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
})

const page = { url: 'https://example.com/gallery', title: 'Gallery' }

describe('popup', () => {
  it('lists images with counts and metadata, and downloads selected items through the service worker', async () => {
    await renderWith({
      page,
      resources: [
        { url: 'https://example.com/a.jpg', kind: 'image', filename: 'a.jpg', width: 800, height: 600 },
        { url: 'https://example.com/b.png', kind: 'image', filename: 'b.png' },
        { url: 'https://example.com/r.pdf', kind: 'document', filename: 'r.pdf' },
      ],
    })
    expect(el.textContent).toContain('Images (2)')
    expect(el.textContent).toContain('Documents (1)')
    expect(el.textContent).toContain('JPG · 800×600')
    expect(c.scripting.executeScript).toHaveBeenCalledWith({ target: { tabId: 5, allFrames: true }, files: ['content.js'] })

    await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Download a.jpg"]')!.click())
    expect(c.runtime.sendMessage).toHaveBeenCalledWith({
      type: 'download', origin: 'popup',
      items: [{ url: 'https://example.com/a.jpg', kind: 'image', filename: 'a.jpg', pageUrl: page.url }],
    })
  })

  it('offers all photos of a post as one ZIP, and says when more may be missing', async () => {
    const photos = [1, 2, 3].map((n) => ({ url: `https://cdn.example/${n}.jpg`, kind: 'image' as const, filename: `instagram-Abc-${n}` }))
    const click = () => act(async () => [...el.querySelectorAll('button')].find((b) => b.textContent === 'Download post')!.click())
    await renderWith({ page, resources: [], post: { photos, complete: false } })
    expect(el.textContent).toMatch(/3 photos so far.*View the others to add them\./)
    expect([...el.querySelectorAll<HTMLImageElement>('.post-card img')].map((i) => i.src)).toEqual(photos.map((p) => p.url))
    await click()
    expect(c.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'downloadZip', items: photos.map((p) => ({ ...p, pageUrl: page.url })) }))
  })

  it('has the page fetch a Facebook post at full size before downloading it, unless original size is off', async () => {
    const photo = (name: string) => ({ url: `https://cdn.example/${name}.jpg`, kind: 'image' as const, filename: name })
    const button = () => [...el.querySelectorAll('button')].find((b) => b.textContent === 'Download post')!
    const small = { photos: [photo('a'), photo('b')], complete: false, fetchable: true }
    const full = { photos: [photo('a-full'), photo('b-full'), photo('c-full')], complete: true }
    await renderWith({ page, resources: [], post: small })
    expect(el.textContent).toContain('Downloading it gets the others too.')
    let finish!: (v: unknown) => void
    c.scripting.executeScript.mockImplementationOnce((() => new Promise((r) => (finish = r))) as never)
    await act(async () => button().click())
    expect(el.textContent).toContain('Keep this window open.')
    expect(button().disabled).toBe(true)
    await act(async () => { finish([{ result: full }]); await flush() })
    expect(c.runtime.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'downloadZip', items: full.photos.map((p) => ({ ...p, pageUrl: page.url })) }))
    expect(el.textContent).toContain('3 photos')
    expect(el.textContent).not.toContain('so far')

    act(() => root.unmount())
    el.remove()
    await renderWith({ page, resources: [], post: small })
    await act(async () => { await c.storage.sync.set({ settings: { googleOriginal: false } }); await flush() })
    await act(async () => { button().click(); await flush() })
    expect(c.runtime.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'downloadZip', items: small.photos.map((p) => ({ ...p, pageUrl: page.url })) }))
  })

  it('shows images as a grid and documents as a list, and remembers a switch to the list', async () => {
    await renderWith({
      page,
      resources: [
        { url: 'https://example.com/a.jpg', kind: 'image', filename: 'a.jpg', width: 800, height: 600 },
        { url: 'https://example.com/b.jpg', kind: 'image', filename: 'b.jpg' },
        { url: 'https://example.com/r.pdf', kind: 'document', filename: 'r.pdf' },
      ],
    })
    const isGrid = () => el.querySelector('.list')!.classList.contains('grid')
    expect(isGrid()).toBe(true)
    await act(async () => el.querySelector<HTMLImageElement>('.grid img.thumb')!.click())
    expect(el.textContent).toContain('Download selected (1)')
    await act(async () => { el.querySelector<HTMLButtonElement>('[aria-label="Show as list"]')!.click(); await flush() })
    expect(isGrid()).toBe(false)
    expect((await c.storage.local.get('layout')).layout).toBe('list')
    await act(async () => { el.querySelector<HTMLButtonElement>('[aria-label="Show as grid"]')!.click(); await flush() })
    expect(isGrid()).toBe(true)
    await act(async () => el.querySelector<HTMLButtonElement>('#tab-document')!.click())
    expect(isGrid()).toBe(false)
  })

  it('merges scans from iframes', async () => {
    await renderWith({ page, resources: [] }, [
      {
        frameId: 0,
        result: { page, resources: [{ url: 'https://example.com/top.jpg', kind: 'image', filename: 'top.jpg' }] },
      },
      {
        frameId: 1,
        result: {
          page: { url: 'https://example.com/frame', title: 'Frame' },
          resources: [
            { url: 'https://example.com/frame.jpg', kind: 'image', filename: 'frame.jpg' },
            { url: 'https://example.com/frame.pdf', kind: 'document', filename: 'frame.pdf' },
          ],
        },
      },
    ])
    expect(el.textContent).toContain('Images (2)')
    expect(el.textContent).toContain('Documents (1)')
    expect(el.textContent).toContain('frame.jpg')
    await act(async () => el.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1]!.click())
    expect(el.textContent).toContain('frame.pdf')
  })

  it('renders large image lists incrementally', async () => {
    const resources = Array.from({ length: 2000 }, (_, i) => ({
      url: `https://example.com/p${i}.jpg`, kind: 'image' as const, filename: `p${String(i).padStart(4, '0')}.jpg`,
      width: 400, height: 300,
    }))
    await renderWith({ page, resources })
    const rows = () => el.querySelectorAll('ul.list > li.row')
    expect(rows()).toHaveLength(100)
    const firstMore = [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('remaining'))!
    expect(firstMore.textContent).toContain('1900 remaining')

    await act(async () => firstMore.click())
    expect(rows()).toHaveLength(200)
    const secondMore = [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('remaining'))!
    expect(secondMore.textContent).toContain('1800 remaining')

    await act(async () => secondMore.click())
    expect(rows()).toHaveLength(300)
    expect(rows().length).toBeLessThan(2000)
  })

  it('warns when inline data images were skipped', async () => {
    await renderWith({ page, resources: [], skippedData: true })
    expect(el.textContent).toContain('Some inline data images were skipped')
  })

  it('filters images by text and sorts them by name', async () => {
    await renderWith({
      page,
      resources: [
        { url: 'https://example.com/b.png', kind: 'image', filename: 'b.png', width: 400, height: 300 },
        { url: 'https://example.com/a.jpg', kind: 'image', filename: 'a.jpg', width: 400, height: 300 },
        { url: 'https://example.com/c.png', kind: 'image', filename: 'c.png', width: 400, height: 300 },
      ],
    })
    const names = () => [...el.querySelectorAll('.list .row .name')].map((n) => n.textContent)
    expect(names()).toEqual(['b.png', 'a.jpg', 'c.png'])

    const sort = el.querySelector<HTMLSelectElement>('.sort-select')!
    await act(async () => {
      sort.value = 'name'
      sort.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(names()).toEqual(['a.jpg', 'b.png', 'c.png'])

    const search = el.querySelector<HTMLInputElement>('input[aria-label="Filter images"]')!
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(search, 'png')
      search.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(names()).toEqual(['b.png', 'c.png'])
    expect(el.textContent).toContain('(2 of 3)')
  })

  it('copies links and opens a resource in a new tab', async () => {
    await renderWith({
      page,
      resources: [{ url: 'https://example.com/a.jpg', kind: 'image', filename: 'a.jpg', width: 400, height: 300 }],
    })
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Copy link to a.jpg"]')!.click())
    expect(el.querySelector('[aria-label="Copy link to a.jpg"]')?.getAttribute('title')).toBe('Copied')
    expect(writeText).toHaveBeenCalledWith('https://example.com/a.jpg')
    await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Open a.jpg in a new tab"]')!.click())
    expect(c.tabs.create).toHaveBeenCalledWith({ url: 'https://example.com/a.jpg' })
    delete (navigator as { clipboard?: unknown }).clipboard
  })

  it('filters history by text and failed state', async () => {
    await renderWith({ page, resources: [] })
    const entry = (id: string, filename: string, state: 'done' | 'failed', error?: string) => ({
      id, url: `https://example.com/${filename}`, kind: 'document', filename,
      pageUrl: page.url, origin: 'popup', state, time: Date.now(), ...(error ? { error } : {}),
    })
    await act(async () => {
      await c.storage.local.set({
        history: [
          entry('h1', 'annual.pdf', 'done'),
          entry('h2', 'budget.xlsx', 'failed', 'network'),
          entry('h3', 'notes.txt', 'done'),
          entry('h4', 'broken.pdf', 'failed', 'forbidden'),
        ],
      })
      await flush()
    })
    await act(async () => el.querySelector<HTMLButtonElement>('#tab-history')!.click())
    const search = el.querySelector<HTMLInputElement>('input[aria-label="Filter history"]')!
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(search, 'annual')
      search.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(el.textContent).toContain('annual.pdf')
    expect(el.textContent).not.toContain('budget.xlsx')

    await act(async () => {
      setter.call(search, '')
      search.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const failedChip = [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Failed only')!
    await act(async () => failedChip.click())
    expect(failedChip.getAttribute('aria-pressed')).toBe('true')
    expect(el.textContent).toContain('budget.xlsx')
    expect(el.textContent).toContain('broken.pdf')
    expect(el.textContent).not.toContain('annual.pdf')
  })

  it('explains pages that cannot be scanned and clears stale results', async () => {
    await renderWith({
      page,
      resources: [{ url: 'https://example.com/a.jpg', kind: 'image', filename: 'a.jpg', width: 800, height: 600 }],
    })
    expect(el.textContent).toContain('a.jpg')
    c.scripting.executeScript.mockRejectedValue(new Error('Cannot access a chrome:// URL'))
    await act(async () => {
      el.querySelector<HTMLButtonElement>('header button')!.click()
      await flush()
    })
    expect(el.textContent).toContain('can’t be scanned')
    expect(el.textContent).not.toContain('a.jpg')
  })

  it('supports keyboard tab navigation and links tabs to tabpanel', async () => {
    await renderWith({ page, resources: [] })
    const tabs = [...el.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    expect(tabs[0]!.getAttribute('aria-controls')).toBe('panel-image')
    expect(el.querySelector('[role="tabpanel"]')?.getAttribute('aria-labelledby')).toBe('tab-image')

    await act(async () => {
      tabs[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    })
    expect(tabs[1]!.getAttribute('aria-selected')).toBe('true')
    expect(el.querySelector('[role="tabpanel"]')?.id).toBe('panel-document')

    await act(async () => {
      tabs[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    })
    expect(tabs[2]!.getAttribute('aria-selected')).toBe('true')
    expect(el.querySelector('[role="tabpanel"]')?.id).toBe('panel-history')
  })

  it('opens settings from the gear and returns to the same tab', async () => {
    await renderWith({ page, resources: [] })
    await act(async () => el.querySelector<HTMLButtonElement>('#tab-document')!.click())
    const gear = el.querySelector<HTMLButtonElement>('#settings-button')!
    await act(async () => gear.click())
    expect(gear.getAttribute('aria-pressed')).toBe('true')
    expect(el.querySelector('#panel-settings')).not.toBeNull()
    expect(el.querySelector('[role="tab"][aria-selected="true"]')).toBeNull()
    // The tabs stay reachable by keyboard while none of them is selected.
    expect(el.querySelector('[role="tab"][tabindex="0"]')?.id).toBe('tab-document')
    await act(async () => gear.click())
    expect(el.querySelector('[role="tabpanel"]')?.id).toBe('panel-document')
  })

  it('sets indeterminate on Select all for partial selection', async () => {
    await renderWith({
      page,
      resources: [
        { url: 'https://example.com/a.jpg', kind: 'image', filename: 'a.jpg' },
        { url: 'https://example.com/b.jpg', kind: 'image', filename: 'b.jpg' },
      ],
    })
    const selectAll = el.querySelector<HTMLInputElement>('.bulk input[type="checkbox"]')!
    const firstRow = el.querySelector<HTMLInputElement>('[aria-label="Select a.jpg"]')!
    expect(selectAll.indeterminate).toBe(false)
    await act(async () => firstRow.click())
    expect(selectAll.indeterminate).toBe(true)
    expect(selectAll.checked).toBe(false)
  })

  it('allows typing multi-digit minimum image size, validates out-of-range input, and saves subfolder on Enter', async () => {
    await renderWith({ page, resources: [] })
    await act(async () => el.querySelector<HTMLButtonElement>('#settings-button')!.click())

    const minInput = el.querySelector<HTMLInputElement>('input[type="number"]')!
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(minInput, '2')
      minInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(minInput.value).toBe('2')
    expect(minInput.getAttribute('aria-invalid')).toBe('true')
    expect(el.textContent).toContain('between 32 and 2000')

    await act(async () => {
      setter.call(minInput, '250')
      minInput.dispatchEvent(new Event('input', { bubbles: true }))
      await flush()
    })
    expect(minInput.getAttribute('aria-invalid')).toBe('false')
    expect(c.storage.sync.set).not.toHaveBeenCalled() // typing alone must not burn sync write quota
    await act(async () => {
      minInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
      await flush()
    })
    expect(c.storage.sync._data().settings).toMatchObject({ minSize: 250 })

    const folderInput = el.querySelector<HTMLInputElement>('input[type="text"]')!
    await act(async () => {
      setter.call(folderInput, 'MyPhotos')
      folderInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    // Enter during IME composition must not prematurely save the folder.
    await act(async () => {
      folderInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }))
      await flush()
    })
    expect(c.storage.sync._data().settings).not.toMatchObject({ folder: 'MyPhotos' })
    await act(async () => {
      folderInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      await flush()
    })
    expect(c.storage.sync._data().settings).toMatchObject({ folder: 'MyPhotos' })
  })

  it('requires confirmation to clear history and allows retrying failed downloads', async () => {
    await renderWith({ page, resources: [] })
    await act(async () => {
      await c.storage.local.set({
        history: [
          {
            id: 'h1',
            url: 'https://example.com/fail.jpg',
            kind: 'image',
            filename: 'fail.jpg',
            pageUrl: 'https://example.com/gallery',
            origin: 'popup',
            state: 'failed',
            error: 'network',
            time: Date.now(),
          },
        ],
      })
      await flush()
    })
    await act(async () => el.querySelector<HTMLButtonElement>('#tab-history')!.click())

    const retry = el.querySelector<HTMLButtonElement>('[aria-label="Retry downloading fail.jpg"]')!
    await act(async () => retry.click())
    expect(c.runtime.sendMessage).toHaveBeenCalledWith({
      type: 'download',
      origin: 'popup',
      items: [{ url: 'https://example.com/fail.jpg', kind: 'image', filename: 'fail.jpg', pageUrl: 'https://example.com/gallery' }],
    })

    const clearBtn = [...el.querySelectorAll('button')].find((b) => b.textContent === 'Clear history')!
    await act(async () => clearBtn.click())
    expect(el.textContent).toContain('Confirm clear')
    expect((c.storage.local._data().history as unknown[]).length).toBe(1)

    const confirmBtn = [...el.querySelectorAll('button')].find((b) => b.textContent === 'Confirm clear')!
    await act(async () => {
      confirmBtn.click()
      await flush()
    })
    expect(c.runtime.sendMessage).toHaveBeenCalledWith({ type: 'clearHistory' })
  })

  it('avoids nested labelable progress elements and avoids per-row live regions', async () => {
    await renderWith({
      page,
      resources: [{ url: 'https://example.com/a.jpg', kind: 'image', filename: 'a.jpg' }],
    })
    await act(async () => {
      await c.storage.session.set({
        jobs: [{
          id: 'j1',
          url: 'https://example.com/a.jpg',
          kind: 'image',
          filename: 'a.jpg',
          pageUrl: page.url,
          origin: 'popup',
          state: 'downloading',
          downloadId: 1,
          time: Date.now(),
        }],
      })
      c.downloads._items.set(1, { id: 1, bytesReceived: 50, totalBytes: 100 } as unknown as chrome.downloads.DownloadItem)
      await flush()
    })
    expect(el.querySelector('label progress')).toBeNull()
    expect(el.querySelectorAll('.status[role="status"]')).toHaveLength(0)
    expect(el.querySelector<HTMLButtonElement>('[aria-label="Downloading a.jpg"]')?.disabled).toBe(true)
    expect(el.querySelector('#tab-history .tab-badge')?.textContent).toBe('1')
  })

  it('shows active jobs in History, disables Retry while retrying, and moves focus on Clear history', async () => {
    await renderWith({ page, resources: [] })
    await act(async () => {
      await c.storage.session.set({
        jobs: [{
          id: 'active1',
          url: 'https://example.com/live.jpg',
          kind: 'image',
          filename: 'live.jpg',
          pageUrl: page.url,
          origin: 'popup',
          state: 'downloading',
          time: Date.now(),
        }],
      })
      await c.storage.local.set({
        history: [{
          id: 'h1',
          url: 'https://example.com/fail.jpg',
          kind: 'image',
          filename: 'fail.jpg',
          pageUrl: page.url,
          origin: 'popup',
          state: 'failed',
          error: 'network',
          time: Date.now(),
        }],
      })
      await flush()
    })
    await act(async () => el.querySelector<HTMLButtonElement>('#tab-history')!.click())
    expect(el.textContent).toContain('In progress (1)')
    expect(el.textContent).toContain('live.jpg')
    expect(el.textContent).toContain('1 recent download')
    expect(el.textContent).not.toContain('1 recent downloads')

    const retry = el.querySelector<HTMLButtonElement>('[aria-label="Retry downloading fail.jpg"]')!
    await act(async () => retry.click())
    expect(retry.disabled).toBe(true)
    expect(retry.textContent).toBe('Retrying…')

    const clearBtn = [...el.querySelectorAll('button')].find((b) => b.textContent === 'Clear history')!
    await act(async () => clearBtn.click())
    const cancelBtn = [...el.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'Cancel clearing history')!
    expect(document.activeElement).toBe(cancelBtn)
  })

  it('filters in-flight items out of a bulk ZIP', async () => {
    await renderWith({
      page,
      resources: [
        { url: 'https://example.com/a.jpg', kind: 'image', filename: 'a.jpg' },
        { url: 'https://example.com/b.jpg', kind: 'image', filename: 'b.jpg' },
        { url: 'https://example.com/c.jpg', kind: 'image', filename: 'c.jpg' },
      ],
    })
    await act(async () => {
      await c.storage.session.set({
        jobs: [{
          id: 'j1', url: 'https://example.com/a.jpg', kind: 'image', filename: 'a.jpg',
          pageUrl: page.url, origin: 'popup', state: 'downloading', time: Date.now(),
        }],
      })
      await flush()
    })
    c.runtime.sendMessage.mockClear()
    const zip = el.querySelector<HTMLButtonElement>('.bulk button.primary')!
    await act(async () => zip.click())
    expect(c.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'downloadZip',
      items: [
        expect.objectContaining({ url: 'https://example.com/b.jpg' }),
        expect.objectContaining({ url: 'https://example.com/c.jpg' }),
      ],
    }))
  })

  it('refuses a ZIP selection above the file cap', async () => {
    const resources = Array.from({ length: 501 }, (_, i) => ({
      url: `https://example.com/${i}.jpg`, kind: 'image' as const, filename: `${i}.jpg`,
    }))
    await renderWith({ page, resources })
    c.runtime.sendMessage.mockClear()
    const zip = el.querySelector<HTMLButtonElement>('.bulk button.primary')!
    await act(async () => zip.click())
    expect(c.runtime.sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'downloadZip' }))
    expect(el.textContent).toContain('Too many items for one ZIP (max 500)')
  })

  it('shows ZIP packing progress and cancels an in-progress job', async () => {
    await renderWith({ page, resources: [] })
    await act(async () => {
      await c.storage.session.set({
        jobs: [{
          id: 'zip1', url: 'zip:pack', kind: 'document', filename: 'Album.zip',
          pageUrl: page.url, origin: 'popup', state: 'downloading', time: Date.now(),
          zipProgress: { done: 2, total: 5 },
        }],
      })
      await flush()
    })
    await act(async () => el.querySelector<HTMLButtonElement>('#tab-history')!.click())
    expect(el.textContent).toContain('Packing ZIP… 2/5')
    const progress = el.querySelector<HTMLProgressElement>('progress[aria-label="ZIP packing progress"]')!
    expect(progress.value).toBe(2)
    expect(progress.max).toBe(5)

    c.runtime.sendMessage.mockClear()
    const cancel = el.querySelector<HTMLButtonElement>('[aria-label="Cancel Album.zip"]')!
    await act(async () => cancel.click())
    expect(c.runtime.sendMessage).toHaveBeenCalledWith({ type: 'cancel', id: 'zip1' })
  })

  it('retries all failed history entries in one message', async () => {
    await renderWith({ page, resources: [] })
    const failed = (id: string, filename: string) => ({
      id, url: `https://example.com/${filename}`, kind: 'image', filename,
      pageUrl: page.url, origin: 'popup', state: 'failed', error: 'network', time: Date.now(),
    })
    await act(async () => {
      await c.storage.local.set({
        history: [
          failed('f1', 'f1.jpg'),
          failed('f2', 'f2.jpg'),
          { ...failed('zip', 'Old.zip'), kind: 'document', url: '' },
        ],
      })
      await flush()
    })
    await act(async () => el.querySelector<HTMLButtonElement>('#tab-history')!.click())
    c.runtime.sendMessage.mockClear()
    const retryAll = [...el.querySelectorAll<HTMLButtonElement>('button')]
      .find((b) => b.textContent?.startsWith('Retry all failed'))!
    await act(async () => retryAll.click())
    expect(c.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'download',
      origin: 'popup',
      items: [
        { url: 'https://example.com/f1.jpg', kind: 'image', filename: 'f1.jpg', pageUrl: page.url },
        { url: 'https://example.com/f2.jpg', kind: 'image', filename: 'f2.jpg', pageUrl: page.url },
      ],
    }))
  })

  it('cancels all in-progress jobs in one message', async () => {
    await renderWith({ page, resources: [] })
    await act(async () => {
      await c.storage.session.set({
        jobs: [
          {
            id: 'a', url: 'https://example.com/a.jpg', kind: 'image', filename: 'a.jpg',
            pageUrl: page.url, origin: 'popup', state: 'downloading', time: Date.now(),
          },
          {
            id: 'b', url: 'https://example.com/b.jpg', kind: 'image', filename: 'b.jpg',
            pageUrl: page.url, origin: 'popup', state: 'queued', time: Date.now(),
          },
        ],
      })
      await flush()
    })
    await act(async () => el.querySelector<HTMLButtonElement>('#tab-history')!.click())
    c.runtime.sendMessage.mockClear()
    const cancelAll = [...el.querySelectorAll<HTMLButtonElement>('button')]
      .find((b) => b.textContent === 'Cancel all')!
    await act(async () => cancelAll.click())
    expect(c.runtime.sendMessage).toHaveBeenCalledWith({ type: 'cancelAll' })
  })

  it('saves the batch-notification preference', async () => {
    await renderWith({ page, resources: [] })
    await act(async () => el.querySelector<HTMLButtonElement>('#settings-button')!.click())
    const label = [...el.querySelectorAll('label')].find((l) => l.textContent?.includes('Notify when a batch finishes'))!
    const checkbox = label.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    expect(checkbox.checked).toBe(true)
    await act(async () => {
      checkbox.click()
      await flush()
    })
    expect((await c.storage.sync.get('settings')).settings).toMatchObject({ notify: false })
  })

  it('saves the simultaneous-download limit', async () => {
    await renderWith({ page, resources: [] })
    await act(async () => el.querySelector<HTMLButtonElement>('#settings-button')!.click())
    const label = [...el.querySelectorAll('label')].find((l) => l.textContent?.includes('Simultaneous downloads'))!
    const select = label.querySelector<HTMLSelectElement>('select')!
    await act(async () => {
      select.value = '5'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await flush()
    })
    expect((await c.storage.sync.get('settings')).settings).toMatchObject({ concurrency: 5 })
  })

  it('resets settings after confirmation and clears the per-site off list', async () => {
    await renderWith({ page, resources: [] })
    await act(async () => {
      await c.storage.sync.set({ settings: { minSize: 500, concurrency: 1, notify: false } })
      await c.storage.local.set({ sites: { 'https://example.com': false } })
      await flush()
    })
    await act(async () => el.querySelector<HTMLButtonElement>('#settings-button')!.click())

    const reset = [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Reset settings')!
    await act(async () => reset.click())
    const confirm = [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Confirm reset')!
    await act(async () => {
      confirm.click()
      await flush()
    })
    expect((await c.storage.sync.get('settings')).settings).toEqual(DEFAULT_SETTINGS)

    const clear = [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Turn image button on for all sites')!
    await act(async () => {
      clear.click()
      await flush()
    })
    expect((await c.storage.local.get('sites')).sites).toEqual({})
  })

  it('saves folder and minimum size after a short pause', async () => {
    await renderWith({ page, resources: [] })
    await act(async () => el.querySelector<HTMLButtonElement>('#settings-button')!.click())
    const minSize = el.querySelector<HTMLInputElement>('input[type="number"]')!
    const folder = el.querySelector<HTMLInputElement>('input[type="text"]')!
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(minSize, '450')
      minSize.dispatchEvent(new Event('input', { bubbles: true }))
      setter.call(folder, 'Debounced Pics')
      folder.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 700))
    })
    expect((await c.storage.sync.get('settings')).settings).toMatchObject({ minSize: 450, folder: 'Debounced Pics' })
  })

  it('retains invalid minSize error on blur with a Reset control and previews sanitized subfolder', async () => {
    await renderWith({ page, resources: [] })
    await act(async () => el.querySelector<HTMLButtonElement>('#settings-button')!.click())

    const minInput = el.querySelector<HTMLInputElement>('input[type="number"]')!
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(minInput, '10')
      minInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => minInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true })))
    expect(minInput.value).toBe('10')
    expect(minInput.getAttribute('aria-invalid')).toBe('true')
    const resetBtn = [...el.querySelectorAll('button')].find((b) => b.textContent === 'Reset')!
    await act(async () => resetBtn.click())
    expect(minInput.value).toBe('100')
    expect(minInput.getAttribute('aria-invalid')).toBe('false')

    const folderInput = el.querySelector<HTMLInputElement>('input[type="text"]')!
    await act(async () => {
      setter.call(folderInput, '../My:Pics')
      folderInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(el.textContent).toContain('Saves to Downloads/My_Pics')
  })

  it('links disabled per-site toggle to Settings, filters images with size/format chips, and filters documents by query', async () => {
    await renderWith({
      page,
      resources: [
        { url: 'https://example.com/icon.png', kind: 'image', filename: 'icon.png', width: 48, height: 48 },
        { url: 'https://example.com/photo.jpg', kind: 'image', filename: 'photo.jpg', width: 800, height: 600 },
        { url: 'https://example.com/banner.png', kind: 'image', filename: 'banner.png', width: 900, height: 400 },
        { url: 'https://example.com/annual.pdf', kind: 'document', filename: 'annual.pdf' },
        { url: 'https://example.com/budget.xlsx', kind: 'document', filename: 'budget.xlsx' },
      ],
    })
    await act(async () => {
      await c.storage.sync.set({ settings: { overlay: false } })
      await flush()
    })
    const siteCheckbox = el.querySelector<HTMLInputElement>('.site-toggle input[type="checkbox"]')!
    expect(siteCheckbox.disabled).toBe(true)
    expect(siteCheckbox.checked).toBe(false)

    // The size/format chips are behind the filter button, which shows when one is active.
    const filters = el.querySelector<HTMLButtonElement>('[aria-label="Size and type filters"]')!
    expect(el.querySelector('.chip')).toBeNull()
    await act(async () => filters.click())
    expect(filters.getAttribute('aria-expanded')).toBe('true')
    const imageSearch = el.querySelector<HTMLInputElement>('input[type="search"]')!
    expect(imageSearch.getAttribute('aria-label')).toBe('Filter images')
    const hideSmallBtn = [...el.querySelectorAll<HTMLButtonElement>('.chip')].find((b) => b.textContent?.includes('Hide small'))!
    await act(async () => hideSmallBtn.click())
    expect(hideSmallBtn.getAttribute('aria-pressed')).toBe('true')
    expect(filters.getAttribute('aria-label')).toBe('Size and type filters (active)')
    expect(el.textContent).not.toContain('icon.png')
    expect(el.textContent).toContain('photo.jpg')
    expect(el.textContent).toContain('(2 of 3)')

    const jpgChip = [...el.querySelectorAll<HTMLButtonElement>('.chip')].find((b) => b.textContent === 'JPG')!
    await act(async () => jpgChip.click())
    expect(el.textContent).toContain('photo.jpg')
    expect(el.textContent).not.toContain('banner.png')
    expect(el.textContent).toContain('Download all (1)')

    // Reset filter to 2+ items and verify bulk download sends downloadZip once even on rapid double-click.
    await act(async () => jpgChip.click())
    const zipBtn = [...el.querySelectorAll<HTMLButtonElement>('button.primary')][0]!
    expect(zipBtn.textContent).toBe('Download all as ZIP (2)')
    c.runtime.sendMessage.mockClear()
    await act(async () => {
      zipBtn.click()
      zipBtn.click()
    })
    expect(zipBtn.disabled).toBe(true)
    expect(zipBtn.textContent).toBe('Packing ZIP…')
    expect(c.runtime.sendMessage).toHaveBeenCalledTimes(1)
    expect(c.runtime.sendMessage).toHaveBeenCalledWith({
      type: 'downloadZip',
      archiveName: 'Gallery.zip',
      items: [
        { url: 'https://example.com/photo.jpg', kind: 'image', filename: 'photo.jpg', pageUrl: page.url },
        { url: 'https://example.com/banner.png', kind: 'image', filename: 'banner.png', pageUrl: page.url },
      ],
    })

    // Documents tab keeps filename/type text search.
    await act(async () => el.querySelector<HTMLButtonElement>('#tab-document')!.click())
    const filterInput = el.querySelector<HTMLInputElement>('input[type="search"]')!
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(filterInput, 'annual')
      filterInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(el.textContent).toContain('annual.pdf')
    expect(el.textContent).not.toContain('budget.xlsx')

    await act(async () => el.querySelector<HTMLButtonElement>('#tab-image')!.click())
    const openSettings = [...el.querySelectorAll('button')].find((b) => b.textContent === 'Open Settings')!
    await act(async () => openSettings.click())
    expect(el.querySelector('#settings-button')?.getAttribute('aria-pressed')).toBe('true')
  })

  it('renders poster thumbnails or type badges for looping video GIFs without opening video decoders', async () => {
    await renderWith({
      page,
      resources: [
        { url: 'https://example.com/cat.mp4', kind: 'image', filename: 'cat.mp4', width: 480, height: 270, poster: 'https://example.com/cat.jpg' },
        { url: 'https://example.com/dog.webm', kind: 'image', filename: 'dog.webm' },
      ],
    })
    expect(el.textContent).toContain('MP4 · 480×270')
    expect(el.querySelector<HTMLImageElement>('img.thumb')?.src).toBe('https://example.com/cat.jpg')
    expect(el.querySelector('video')).toBeNull()
    expect(el.querySelector('.thumb.doc')?.textContent).toBe('WEBM')
  })

  it('merges back-to-back settings saves without losing the earlier change', async () => {
    await renderWith({ page, resources: [] })
    await act(async () => el.querySelector<HTMLButtonElement>('#settings-button')!.click())

    const folderInput = el.querySelector<HTMLInputElement>('input[type="text"]')!
    const overlayCheckbox = el.querySelector<HTMLInputElement>('.field.check input[type="checkbox"]')!
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(folderInput, 'Clips')
      folderInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      folderInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
      overlayCheckbox.click()
      await flush()
    })
    expect(c.storage.sync._data().settings).toMatchObject({ folder: 'Clips', overlay: false })
  })

  it('scopes HEAD size probes to the active tab, keeps extensionless image CDNs, and skips extensionless document endpoints', async () => {
    await renderWith({
      page,
      resources: [
        { url: 'https://images.unsplash.com/photo-123?w=1600', kind: 'image', filename: 'photo-123' },
        { url: 'https://example.com/report.pdf', kind: 'document', filename: 'report.pdf' },
        { url: 'https://example.com/export?id=5', kind: 'document', filename: 'export' },
      ],
    })
    const mockedFetch = vi.mocked(fetch)
    expect(mockedFetch).toHaveBeenCalledWith('https://images.unsplash.com/photo-123?w=1600', expect.objectContaining({ method: 'HEAD' }))
    expect(mockedFetch).not.toHaveBeenCalledWith('https://example.com/report.pdf', expect.anything())
    expect(mockedFetch).not.toHaveBeenCalledWith('https://example.com/export?id=5', expect.anything())

    await act(async () => {
      el.querySelector<HTMLButtonElement>('#tab-document')!.click()
      await flush()
    })
    expect(mockedFetch).toHaveBeenCalledWith('https://example.com/report.pdf', expect.objectContaining({ method: 'HEAD' }))
    expect(mockedFetch).not.toHaveBeenCalledWith('https://example.com/export?id=5', expect.anything())
  })

  it('reports moved/deleted when Chrome download history no longer has the item and hides Retry for omitted data URLs', async () => {
    await renderWith({ page, resources: [] })
    await act(async () => {
      await c.storage.local.set({
        history: [
          {
            id: 'done-missing',
            url: 'https://example.com/gone.jpg',
            kind: 'image',
            filename: 'gone.jpg',
            pageUrl: page.url,
            origin: 'popup',
            state: 'done',
            downloadId: 999,
            time: Date.now(),
          },
          {
            id: 'failed-omitted',
            url: 'data:image/png;base64,omitted',
            kind: 'image',
            filename: 'inline.png',
            pageUrl: page.url,
            origin: 'popup',
            state: 'failed',
            error: 'disk',
            time: Date.now(),
          },
        ],
      })
      await flush()
    })
    await act(async () => el.querySelector<HTMLButtonElement>('#tab-history')!.click())
    const showBtn = el.querySelector<HTMLButtonElement>('[aria-label="Show gone.jpg in folder"]')!
    await act(async () => {
      showBtn.click()
      await flush()
    })
    expect(el.textContent).toContain('File was moved or deleted')
    expect(c.downloads.show).not.toHaveBeenCalled()
    expect(el.querySelector('[aria-label="Retry downloading inline.png"]')).toBeNull()
  })

  it('re-enables Retry when queuing fails, merges rapid site re-enables, and shows unassigned shortcuts accurately', async () => {
    await renderWith({ page, resources: [] })
    await act(async () => {
      await c.storage.local.set({
        history: [{
          id: 'h1',
          url: 'https://example.com/fail.jpg',
          kind: 'image',
          filename: 'fail.jpg',
          pageUrl: page.url,
          origin: 'popup',
          state: 'failed',
          error: 'network',
          time: Date.now(),
        }],
      })
      await c.storage.local.set({ sites: { 'https://a.example': false, 'https://b.example': false } })
      c.commands.getAll.mockResolvedValue([{ name: 'download-image', shortcut: '' }] as never)
      await flush()
    })

    await act(async () => el.querySelector<HTMLButtonElement>('#tab-history')!.click())
    c.runtime.sendMessage.mockResolvedValueOnce(false as never)
    const retry = el.querySelector<HTMLButtonElement>('[aria-label="Retry downloading fail.jpg"]')!
    await act(async () => {
      retry.click()
      await flush()
    })
    expect(retry.disabled).toBe(false)
    expect(retry.textContent).toBe('Retry')

    await act(async () => {
      el.querySelector<HTMLButtonElement>('#settings-button')!.click()
      await flush()
    })
    expect(el.textContent).toContain('no shortcut is set')
    expect(el.textContent).not.toContain('Alt+Shift+D')

    const btnA = el.querySelector<HTMLButtonElement>('[aria-label="Turn image button back on for https://a.example"]')!
    const btnB = el.querySelector<HTMLButtonElement>('[aria-label="Turn image button back on for https://b.example"]')!
    await act(async () => {
      btnA.click()
      btnB.click()
      await flush()
    })
    expect(c.storage.local._data().sites).toEqual({})
  })

  it('tells the user when a settings write fails', async () => {
    await renderWith({ page, resources: [] })
    await act(async () => el.querySelector<HTMLButtonElement>('#settings-button')!.click())
    c.storage.sync.set.mockRejectedValueOnce(new Error('QUOTA_BYTES_PER_ITEM quota exceeded'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await act(async () => {
      el.querySelector<HTMLSelectElement>('select')!.value = 'bottom-left'
      el.querySelector<HTMLSelectElement>('select')!.dispatchEvent(new Event('change', { bubbles: true }))
      await flush()
    })
    expect(el.textContent).toContain('Couldn’t save settings')
  })

  it('shows visible ZIP progress, saved confirmation, and error banners on the resource tab', async () => {
    await renderWith({
      page,
      resources: [
        { url: 'https://example.com/a.jpg', kind: 'image', filename: 'a.jpg' },
        { url: 'https://example.com/b.jpg', kind: 'image', filename: 'b.jpg' },
      ],
    })
    // Immediate sendMessage failure surfaces a visible error banner (not only sr-only).
    c.runtime.sendMessage.mockResolvedValueOnce(false as never)
    const zipBtn = el.querySelector<HTMLButtonElement>('.bulk button.primary')!
    await act(async () => {
      zipBtn.click()
      await flush()
    })
    expect(el.querySelector('.notice.error.zip-banner')?.textContent).toContain('Couldn’t start packing Gallery.zip')

    // Start again: active ZIP progress banner appears on the Images tab, then turns into a Saved banner.
    c.runtime.sendMessage.mockResolvedValueOnce('z-live' as never)
    await act(async () => {
      zipBtn.click()
      await flush()
    })
    await act(async () => {
      await c.storage.session.set({
        jobs: [{
          id: 'z-live', url: 'zip:1', kind: 'document', filename: 'Gallery.zip',
          pageUrl: page.url, origin: 'popup', state: 'downloading', time: Date.now(),
          zipProgress: { done: 1, total: 2 },
        }],
      })
      await flush()
    })
    expect(el.querySelector('.notice.info.zip-banner')?.textContent).toContain('Packing Gallery.zip… 1/2')

    // Banner remains visible even when the active list is empty (e.g. switching to Documents with 0 docs).
    await act(async () => el.querySelector<HTMLButtonElement>('#tab-document')!.click())
    expect(el.querySelector('.notice.info.zip-banner')?.textContent).toContain('Packing Gallery.zip… 1/2')
    await act(async () => el.querySelector<HTMLButtonElement>('#tab-image')!.click())

    await act(async () => {
      await c.storage.session.set({ jobs: [] })
      await c.storage.local.set({
        history: [{
          id: 'z-live', url: '', kind: 'document', filename: 'Gallery.zip',
          pageUrl: page.url, origin: 'popup', state: 'done', downloadId: 7, time: Date.now(),
        }],
      })
      await flush()
    })
    expect(el.querySelector('.notice.ok.zip-banner')?.textContent).toContain('Saved Gallery.zip')

    // Clicking Show on a moved/deleted ZIP reports the error instead of failing silently.
    const showBtn = [...el.querySelectorAll<HTMLButtonElement>('.zip-banner button')].find((b) => b.textContent === 'Show')!
    await act(async () => {
      showBtn.click()
      await flush()
    })
    expect(el.querySelector('.notice.error.zip-banner')?.textContent).toContain('File was moved or deleted')
    expect(c.downloads.show).not.toHaveBeenCalled()

    // Starting a new ZIP right after does not flash the previous saved ZIP, and surfaces failure + History link.
    c.runtime.sendMessage.mockResolvedValueOnce('z-fail' as never)
    await act(async () => {
      el.querySelector<HTMLButtonElement>('.bulk button.primary')!.click()
      await flush()
    })
    expect(el.querySelector('.notice.ok.zip-banner')).toBeNull()
    await act(async () => {
      await c.storage.local.set({
        history: [
          {
            id: 'z-fail', url: '', kind: 'document', filename: 'Gallery.zip',
            pageUrl: '', origin: 'popup', state: 'failed', error: 'forbidden', time: Date.now(),
          },
          {
            id: 'z-live', url: '', kind: 'document', filename: 'Gallery.zip',
            pageUrl: page.url, origin: 'popup', state: 'done', downloadId: 7, time: Date.now(),
          },
        ],
      })
      await flush()
    })
    expect(el.querySelector('.notice.error.zip-banner')?.textContent).toContain('Access denied (403)')
    const historyBtn = [...el.querySelectorAll<HTMLButtonElement>('.zip-banner button')].find((b) => b.textContent === 'History')!
    await act(async () => historyBtn.click())
    expect(el.querySelector('#tab-history')?.getAttribute('aria-selected')).toBe('true')
  })
})

describe('formatting', () => {
  it('formats sizes and types', () => {
    expect(formatBytes(undefined)).toBe('')
    expect(formatBytes(0)).toBe('')
    expect(formatBytes(-1)).toBe('')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(fileType({ url: 'data:image/svg+xml,<svg/>', kind: 'image', filename: 'x' })).toBe('SVG')
    expect(fileType({ url: 'https://a/x', kind: 'document', filename: 'x' })).toBe('FILE')
  })
})
