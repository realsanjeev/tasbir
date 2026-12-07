import type { Page } from '@playwright/test'
import { SITE, buttonPoint, expect, overlayAt, test, waitForDownload } from './fixtures'

/** Hover until the document_idle content script shows the button for targetSel (defaults to hoverSel). */
async function hoverOverlay(page: Page, hoverSel: string, targetSel = hoverSel) {
  const p = await buttonPoint(page, targetSel)
  await expect.poll(async () => {
    await page.mouse.move(0, 0)
    await page.hover(hoverSel)
    return overlayAt(page, p)
  }).toBe(true)
  return p
}

test.describe('in-page image button', () => {
  test('is on by default and can be turned off per site', async ({ context, sw }) => {
    const page = await context.newPage()
    await page.goto(`${SITE}/gallery.html`)
    const p = await hoverOverlay(page, '#plain')
    await sw.evaluate(async (origin) => {
      await chrome.storage.sync.set({ settings: { sites: { [origin]: false } } })
    }, SITE)
    await expect.poll(() => overlayAt(page, p)).toBe(false)
  })

  test('hover shows the button; click downloads the image', async ({ context, sw }) => {
    const page = await context.newPage()
    await page.goto(`${SITE}/gallery.html`)
    const p = await hoverOverlay(page, '#plain')
    await page.mouse.click(p.x, p.y)
    const d = await waitForDownload(sw, (x) => x.url === `${SITE}/img/plain.png`)
    expect(d.filename).toMatch(/plain\.png$/)
  })

  test('no button on small images (icons)', async ({ context }) => {
    const page = await context.newPage()
    await page.goto(`${SITE}/gallery.html`)
    await hoverOverlay(page, '#plain')
    await page.hover('#icon')
    const box = (await page.locator('#icon').boundingBox())!
    expect(await overlayAt(page, { x: box.x + 12, y: box.y + 12 })).toBe(false)
  })

  test('image inside a link: button downloads without navigating; the image itself still follows the link', async ({ context, sw }) => {
    const page = await context.newPage()
    await page.goto(`${SITE}/gallery.html`)
    const p = await hoverOverlay(page, '#linked')
    await page.mouse.click(p.x, p.y)
    await waitForDownload(sw, (x) => x.url === `${SITE}/img/linked.png`)
    expect(page.url()).toBe(`${SITE}/gallery.html`)
    const box = (await page.locator('#linked').boundingBox())!
    await page.mouse.click(box.x + 40, box.y + box.height - 40)
    await page.waitForURL(`${SITE}/linked-target.html`)
  })

  test('CSS background image', async ({ context, sw }) => {
    const page = await context.newPage()
    await page.goto(`${SITE}/gallery.html`)
    const p = await hoverOverlay(page, '#bg')
    await page.mouse.click(p.x, p.y)
    await waitForDownload(sw, (x) => x.url === `${SITE}/img/background.png`)
  })

  test('lazy-loaded image downloads its real source', async ({ context, sw }) => {
    const page = await context.newPage()
    await page.goto(`${SITE}/gallery.html`)
    await page.locator('#lazy').scrollIntoViewIfNeeded()
    await expect(page.locator('#lazy')).toHaveAttribute('src', '/img/lazy.png')
    const p = await hoverOverlay(page, '#lazy')
    await page.mouse.click(p.x, p.y)
    await waitForDownload(sw, (x) => x.url === `${SITE}/img/lazy.png`)
  })

  test('SPA route change: button follows the new route’s image', async ({ context, sw }) => {
    const page = await context.newPage()
    await page.goto(`${SITE}/spa.html`)
    await hoverOverlay(page, '#route-a')
    await page.click('#to-b')
    await expect(page).toHaveURL(`${SITE}/spa/b`)
    await page.hover('#route-b', { position: { x: 100, y: 100 } })
    const p = await buttonPoint(page, '#route-b')
    await expect.poll(() => overlayAt(page, p)).toBe(true)
    await page.mouse.click(p.x, p.y)
    await waitForDownload(sw, (x) => x.url === `${SITE}/img/route-b.png`)
  })

  test('survives page CSS that tries to hide it, and finds images under covering elements', async ({ context, sw }) => {
    const page = await context.newPage()
    await page.goto(`${SITE}/hostile.html`)
    const p = await hoverOverlay(page, '.cover', '#covered')
    await page.mouse.click(p.x, p.y)
    await waitForDownload(sw, (x) => x.url === `${SITE}/img/covered.png`)
  })

  test('finds and downloads an image inside nested open Shadow DOM', async ({ context, sw }) => {
    const page = await context.newPage()
    await page.goto(`${SITE}/gallery.html`)
    await page.evaluate(() => {
      const outer = document.createElement('div')
      outer.id = 'shadow-outer'
      outer.style.cssText = 'width:240px;height:180px;margin:20px 0'
      document.body.prepend(outer)
      const sr1 = outer.attachShadow({ mode: 'open' })
      const inner = document.createElement('div')
      sr1.append(inner)
      const sr2 = inner.attachShadow({ mode: 'open' })
      const img = document.createElement('img')
      img.src = '/img/covered.png'
      img.style.cssText = 'width:240px;height:180px;display:block'
      sr2.append(img)
    })
    const p = await hoverOverlay(page, '#shadow-outer')
    await page.mouse.click(p.x, p.y)
    await waitForDownload(sw, (x) => x.url === `${SITE}/img/covered.png`)
  })
})
