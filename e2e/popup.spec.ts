import { readFileSync } from 'node:fs'
import { SITE, downloads, expect, openPopup, test, waitForDownload } from './fixtures'

/** Read filenames from the Central Directory of a downloaded ZIP file on disk. */
function zipFileNames(filePath: string): string[] {
  const buf = readFileSync(filePath)
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const eocd = buf.byteLength - 22
  if (view.getUint32(eocd, true) !== 0x06054b50) throw new Error('Not a valid ZIP archive')
  const count = view.getUint16(eocd + 10, true)
  let off = view.getUint32(eocd + 16, true)
  const names: string[] = []
  const dec = new TextDecoder()
  for (let i = 0; i < count; i++) {
    const nameLen = view.getUint16(off + 28, true)
    names.push(dec.decode(buf.subarray(off + 46, off + 46 + nameLen)))
    off += 46 + nameLen
  }
  return names
}

test('welcome page explains the extension', async ({ context, sw }) => {
  const id = new URL(sw.url()).host
  const page = await context.newPage()
  await page.goto(`chrome-extension://${id}/welcome.html`)
  await expect(page.getByRole('heading', { name: 'Tasbir is ready' })).toBeVisible()
  await expect(page.getByText(/Nothing is sent to a server/i)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Got it' })).toBeVisible()
})

test('popup scans images and documents inside iframes', async ({ context, sw }) => {
  const page = await context.newPage()
  await page.goto(`${SITE}/frames.html`)
  const popup = await openPopup(context, sw, `${SITE}/frames.html`)
  await expect(popup.getByRole('tab', { name: 'Images (2)' })).toBeVisible()
  await expect(popup.getByRole('tab', { name: 'Documents (1)' })).toBeVisible()
  await expect(popup.getByText('in-frame.png')).toBeVisible()
  await popup.getByRole('tab', { name: 'Documents (1)' }).click()
  await expect(popup.getByText('report.pdf')).toBeVisible()
})

test('image cards keep their full height, show their buttons on hover and select on click', async ({ context, sw }) => {
  const page = await context.newPage()
  await page.goto(`${SITE}/gallery.html`)
  const popup = await openPopup(context, sw, `${SITE}/gallery.html`)
  const card = popup.getByRole('listitem').first()
  await popup.setViewportSize({ width: 420, height: 580 })
  // Many rows used to be squeezed to fit instead of scrolling.
  await popup.locator('.list').evaluate((l) => { l.style.maxHeight = '150px' })
  expect((await card.boundingBox())!.height).toBeGreaterThan(105)
  const actions = card.locator('.row-actions')
  await expect(actions).toHaveCSS('opacity', '0')
  await card.hover()
  await expect(actions).toHaveCSS('opacity', '1')
  await card.locator('.thumb').click()
  await expect(popup.getByRole('button', { name: 'Download selected (1)' })).toBeVisible()
})

test('popup bundles bulk images and documents into a single ZIP by default', async ({ context, sw }) => {
  const page = await context.newPage()
  await page.goto(`${SITE}/gallery.html`)
  const popup = await openPopup(context, sw, `${SITE}/gallery.html`)
  await expect(popup.getByRole('tab', { name: 'Images (5)' })).toBeVisible()
  await expect(popup.getByRole('tab', { name: 'Documents (2)' })).toBeVisible()

  await popup.getByRole('button', { name: 'Download all as ZIP (5)' }).click()
  const imgZip = await waitForDownload(sw, (d) => d.filename.endsWith('E2E Gallery.zip'))
  expect(zipFileNames(imgZip.filename).sort()).toEqual(['background.png', 'icon.png', 'lazy.png', 'linked.png', 'plain.png'])

  await popup.getByRole('tab', { name: 'Documents (2)' }).click()
  await popup.getByRole('button', { name: 'Download all as ZIP (2)' }).click()
  const docZip = await waitForDownload(sw, (d) => d.id !== imgZip.id && d.filename.endsWith('.zip'))
  expect(zipFileNames(docZip.filename).sort()).toEqual(['Quarterly Export.pdf', 'report.pdf'])
})

test('collects the photos of an Instagram post while swiping and saves them as one ZIP', async ({ context, sw }) => {
  await context.grantPermissions(['local-network-access'], { origin: 'https://www.instagram.com' }) // images come from the local server
  // Like Instagram, keep only the current slide and its neighbour in the page.
  await context.route('https://www.instagram.com/**', (route) => route.fulfill({ contentType: 'text/html', body: `<title>Instagram</title>
    <div role="presentation"><ul><li></li><li></li></ul></div><button>Next</button>
    <script>
      let n = 0
      const show = () => { n++; document.querySelectorAll('li').forEach((li, i) => { li.innerHTML = '<img width="300" height="300" src="${SITE}/img/slide' + (n + i) + '.png">' }) }
      document.querySelector('button').onclick = show
      show()
    </script>` }))
  const page = await context.newPage()
  const url = 'https://www.instagram.com/someone/p/Abc123/'
  await page.goto(url)
  let popup = await openPopup(context, sw, url)
  await expect(popup.getByText('2 photos so far')).toBeVisible()
  await popup.close()
  for (const n of [3, 4]) {
    await page.getByRole('button', { name: 'Next' }).click()
    await expect.poll(() => page.locator(`img[src$="slide${n}.png"]`).evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0)
  }
  popup = await openPopup(context, sw, url)
  await expect(popup.getByText('4 photos so far')).toBeVisible()
  await popup.getByRole('button', { name: 'Download post' }).click()
  const zip = await waitForDownload(sw, (d) => d.filename.endsWith('Instagram.zip'))
  expect(zipFileNames(zip.filename)).toEqual([1, 2, 3, 4].map((n) => `instagram-Abc123-${n}.png`))
})

test('collects the photos of a Facebook post from its tiles and the photo viewer', async ({ context, sw }) => {
  await context.grantPermissions(['local-network-access'], { origin: 'https://www.facebook.com' })
  const link = (n: number, more = '') => `<a href="/photo/?fbid=${n}&set=pcb.77"><img width="200" height="150" src="${SITE}/img/tile${n}.png">${more}</a>`
  await context.route('https://www.facebook.com/**', (route) => route.fulfill({ contentType: 'text/html', body: `<title>Facebook</title>
    <img width="200" height="150" src="${SITE}/img/advert.png">${link(1)}${link(2)}${link(3, '<span>+2</span>')}
    <button onclick="history.pushState(null, '', '/photo/?fbid=4&set=pcb.77'); document.body.insertAdjacentHTML('beforeend', '<img width=400 height=300 data-visualcompletion=media-vc-image src=${SITE}/img/tile4.png>')">+2</button>` }))
  const page = await context.newPage()
  await page.goto('https://www.facebook.com/someone')
  let popup = await openPopup(context, sw, 'https://www.facebook.com/someone')
  await expect(popup.getByText('3 photos so far')).toBeVisible()
  await popup.close()
  await page.getByRole('button', { name: '+2' }).click()
  await expect.poll(() => page.locator('img[src$="tile4.png"]').evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0)
  popup = await openPopup(context, sw, 'https://www.facebook.com/photo/*')
  await expect(popup.getByText('4 photos', { exact: true })).toBeVisible()
  await popup.getByRole('button', { name: 'Download post' }).click()
  const zip = await waitForDownload(sw, (d) => d.filename.endsWith('Facebook.zip'))
  expect(zipFileNames(zip.filename)).toEqual([1, 2, 3, 4].map((n) => `facebook-77-${n}.png`))
})

test('gets the hidden photos of a Facebook post without opening the viewer', async ({ context, sw }) => {
  await context.grantPermissions(['local-network-access'], { origin: 'https://www.facebook.com' })
  await context.route('https://www.facebook.com/**', (route) => {
    const id = Number(new URL(route.request().url()).searchParams.get('fbid'))
    const media = { currMedia: { __typename: 'Photo', id: `${id}`, image: { uri: `${SITE}/img/tile${id}.png?full` } }, nextMediaAfterNodeId: { id: `${(id % 5) + 1}` } }
    const link = (n: number, more = '') => `<a href="/photo/?fbid=${n}&set=pcb.78"><img width="200" height="150" src="${SITE}/img/tile${n}.png">${more}</a>`
    return route.fulfill({ contentType: 'text/html', body: id ? `<script type="application/json" data-sjs>${JSON.stringify(media)}</script>` : `<title>Facebook</title>${link(1)}${link(2)}${link(3, '<span>+3</span>')}` })
  })
  const page = await context.newPage()
  await page.goto('https://www.facebook.com/someone')
  const popup = await openPopup(context, sw, 'https://www.facebook.com/someone')
  await expect(popup.getByText('3 photos so far')).toBeVisible()
  await popup.getByRole('button', { name: 'Download post' }).click()
  await expect(popup.getByText('5 photos', { exact: true })).toBeVisible()
  const zip = await waitForDownload(sw, (d) => d.filename.endsWith('Facebook.zip'))
  expect(zipFileNames(zip.filename)).toEqual([1, 2, 3, 4, 5].map((n) => `facebook-78-${n}.png`))
})

test('reports ZIP packing progress from the offscreen document', async ({ context, sw }) => {
  const page = await context.newPage()
  await page.goto(`${SITE}/slow.html`)
  const popup = await openPopup(context, sw, `${SITE}/slow.html`)
  await expect(popup.getByRole('tab', { name: 'Images (6)' })).toBeVisible()
  await popup.getByRole('button', { name: 'Download all as ZIP (6)' }).click()
  await expect.poll(async () => sw.evaluate(async () => {
    type StoredJob = { url?: string; filename?: string; zipProgress?: { done: number } }
    const { jobs = [] } = (await chrome.storage.session.get('jobs')) as { jobs?: StoredJob[] }
    const { history = [] } = (await chrome.storage.local.get('history')) as { history?: StoredJob[] }
    const zip = [...jobs, ...history].find((j) => j.url?.startsWith('zip:') || j.filename?.endsWith('.zip'))
    return zip?.zipProgress?.done ?? 0
  })).toBeGreaterThan(0)
})

test('popup shows clear errors for 403, 404, 410, expired and wrong-type responses (individual mode)', async ({ context, sw }) => {
  await sw.evaluate(async () => {
    await chrome.storage.sync.set({ settings: { zipBulk: false } })
  })
  const page = await context.newPage()
  await page.goto(`${SITE}/errors.html`)
  const popup = await openPopup(context, sw, `${SITE}/errors.html`)
  await popup.getByRole('button', { name: 'Download all (6)' }).click()
  const row = (name: string) => popup.getByRole('listitem').filter({ hasText: name })
  await expect(row('ok.png')).toContainText('Downloaded')
  await expect(row('403.png')).toContainText('Access denied (403)')
  await expect(row('404.png')).toContainText('File not found or removed')
  await expect(row('410.png')).toContainText(/File not found or removed|Server error/)
  await expect(row('expired.png')).toContainText('Link expired')
  await expect(row('fake.png')).toContainText('Not a valid file of this type')
  // Wrong-type download was cancelled and erased from Chrome's list.
  await expect.poll(async () => (await downloads(sw)).some((d) => d.url.endsWith('/fake.png'))).toBe(false)

  await popup.getByRole('tab', { name: 'History' }).click()
  await expect(popup.getByRole('listitem')).toHaveCount(6)
})

test('a successful retry replaces the failed history entry', async ({ context, sw }) => {
  await sw.evaluate(async (site) => {
    await chrome.storage.local.set({ history: [
      { id: 'old', url: `${site}/img/plain.png`, kind: 'image', filename: 'plain.png', pageUrl: `${site}/gallery.html`, origin: 'popup', state: 'failed', error: 'network', time: Date.now() },
    ] })
  }, SITE)
  const page = await context.newPage()
  await page.goto(`${SITE}/gallery.html`)
  const popup = await openPopup(context, sw, `${SITE}/gallery.html`)
  await popup.getByRole('tab', { name: 'History' }).click()
  await expect(popup.getByRole('listitem')).toContainText('Network error')
  await popup.getByRole('button', { name: 'Retry downloading plain.png' }).click()
  // Wait for the new entry first: until the retry shows up, the old one alone also counts as one row.
  await expect(popup.getByRole('listitem').filter({ hasText: 'Downloaded' })).toHaveCount(1)
  await expect(popup.getByRole('listitem')).toHaveCount(1)
})

test('downloads hotlink-protected images through the page, one by one and as a ZIP', async ({ context, sw }) => {
  const page = await context.newPage()
  await page.goto(`${SITE}/hotlink.html`)
  const popup = await openPopup(context, sw, `${SITE}/hotlink.html`)
  await expect(popup.getByRole('tab', { name: 'Images (2)' })).toBeVisible()
  // The popup's own preview request is refused too; the readable one comes back through the page.
  await expect(popup.locator('img.thumb[src^="data:image/png"]')).toHaveCount(1)

  for (const name of ['cors.png', 'framed.png']) {
    await popup.getByRole('button', { name: `Download ${name}` }).click()
    const saved = await waitForDownload(sw, (d) => d.filename.endsWith(name))
    expect(readFileSync(saved.filename).subarray(1, 4).toString()).toBe('PNG')
    await expect(popup.getByRole('listitem').filter({ hasText: name })).toContainText('Downloaded')
  }
  await popup.getByRole('button', { name: 'Download all as ZIP (2)' }).click()
  const zip = await waitForDownload(sw, (d) => d.filename.endsWith('.zip'))
  expect(zipFileNames(zip.filename).sort()).toEqual(['cors.png', 'framed.png'])
  await expect(page.locator('iframe')).toHaveCount(0)
})
