# Resource Saver

A Chrome / Chromium (Manifest V3) extension that finds the images and public documents on the page you're viewing and downloads them, either from the popup (bulk, documents, history, errors) or with a small download button that appears when you hover an image.

## Install (unpacked)

```bash
npm install
npm run build        # → dist/
```

Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and pick `dist/`. Requires Chrome 116 or newer.

## Use

- **Popup** (toolbar icon): the **Images** and **Documents** tabs list what was detected, with a preview, type, dimensions, size (when the server allows it) and filename. Download one item, a selection, or everything. **History** keeps the last 200 downloads and their errors. **Settings** covers the image button, minimum size, button position and an optional subfolder (by default files go straight into your Downloads folder).
- **In-page image button**: on for every site. Hover an image (default ≥100×100 rendered px) and click the button in its top-right corner (the corner is configurable). Turn it off for one site from the Images tab, or everywhere in Settings.
- **Keyboard**: focus an image or a link containing one and press **Alt+Shift+D** (changeable at `chrome://extensions/shortcuts`). This works on any site, even where the in-page button is turned off.

## Scripts

| Command | What it does |
|---|---|
| `npm run build` | Two Vite builds: popup + service worker (ES modules), then the content script (one IIFE) |
| `npm run typecheck` | `tsc` (strict, `noUncheckedIndexedAccess`) |
| `npm run lint` | oxlint, warnings fail |
| `npm test` | Vitest + jsdom unit tests (`tests/`) |
| `npm run e2e` | E2E build + Playwright against the local fixture server (`e2e/`). First run: `npx playwright install chromium` |
| `npm run zip` | Build and zip `dist/` |

## Architecture

```
src/shared/      types.ts (data model, message protocol, settings, error texts), url.ts (URL/filename/MIME/policy helpers)
src/content/     index.ts (entry), detect.ts (detector pipeline), overlay.ts (in-page button), scribd.ts (classification)
src/background/  sw.ts (download queue, filenames, MIME check, history, shortcut)
src/popup/       App.tsx (React UI), main.tsx, popup.css
```

- **Content script** (`content.js`): declared in the manifest for all sites (`<all_urls>`), and re-injected by the popup or shortcut into tabs opened before install. It runs once per page. `scan()` runs the detectors: `<img>`, `srcset`/`<picture>`, lazy attributes (`data-src`, `data-srcset`, `data-zoom-image`, …), linked full-size images, CSS backgrounds, `og:image`, PDFs in `embed`/`object`/`iframe`, document links by extension or `download` attribute, and viewer wrappers (pdf.js `?file=`, Google/Office viewers). Results are deduped by normalized URL (fragment dropped, query kept), keeping the best publicly declared resolution.
- **Service worker**: one download pipeline shared by the popup and the in-page button. The queue (3 at a time) lives in `storage.session` and history (capped at 200) in `storage.local`, so nothing is lost when MV3 suspends the worker. Filenames come from Chrome's Content-Disposition parse, then the URL, then the page title, with an extension added from the MIME type. After a download completes, its MIME type is checked against what was expected; an HTML login or error page saved as "image.jpg" is deleted and reported. Errors map to a fixed set: `network`, `timeout`, `forbidden`, `expired` (403/404 on signed URLs), `not-found`, `server`, `wrong-type`, `unsupported-url`, `disk`, `cancelled`, `restricted`.
- **Message protocol** (`shared/types.ts → Msg`): `scan`, `reveal`, `downloadFocused`, `download`, `jobUpdate`. Every receiver validates messages with `isMsg()`, and the worker re-checks policy on every request. Popup state comes from `chrome.storage.onChanged`, not from messages.
- **In-page button**: a single `<resource-saver-overlay>` host with a **closed** shadow root and inline `!important` host styles, so page CSS can't hide or restyle it. Only the `<button>` takes pointer events. Hit-testing uses `document.elementsFromPoint`, so images under transparent overlays are found, and page DOM is never modified. A rAF loop runs only while the button is visible, so it follows scrolling, carousels and recycled nodes. SPA navigations (`navigatesuccess`, `popstate`) reset it. Cross-origin images are downloaded by URL via `chrome.downloads`, never through a canvas.

Design notes live in `docs/` (`00` audit, `01` Scribd research, `02` architecture, `03` plan).

## Permissions

| Permission | Why |
|---|---|
| `activeTab` | Scan the current tab only when you open the popup or press the shortcut. No standing access to any site |
| `scripting` | Inject the scanner into tabs that were open before install |
| `downloads` | Download files, name them, track progress and errors, delete wrong-type files |
| `storage` | Settings (sync), active queue (session), history (local) |
| Content script on `<all_urls>` | The hover button must work on every page before you click anything. Chrome shows "Read and change all your data on all websites" at install. The script only reads the page's DOM for image URLs; nothing is sent anywhere |

There are no `tabs`, `cookies` or `webRequest` permissions, and no remote code.

## Restriction policy

Resource Saver downloads only what the page publicly links or embeds, at the URLs the page itself declares. It does not bypass logins, paywalls, DRM, expiring links or other access controls.

**Scribd / Everand** (see `docs/01-scribd-feasibility.md`): Scribd serves no document file to signed-out visitors — its own Download button needs an account or a trial, and the page embeds no URL for the original. What the public page does embed, the extension downloads: the page thumbnails Scribd renders (`screenshots.scribd.com`) and the images inside the document, listed in the popup next to the classification. Nothing is fetched beyond what the page itself declares, and no login is involved.

| Class | Message |
|---|---|
| Downloadable (Scribd's Download button available to you) | Points you to Scribd's own Download button ("Show Scribd's Download button" scrolls to it; you click it) |
| Preview only | Only a preview is shown; open on Scribd |
| Requires sign-in | Sign in to Scribd to use its Download button |
| Requires subscription / ebooks and audiobooks | Needs a Scribd subscription; nothing is listed, because these pages publish no images to save |
| Uploader-disabled / protected | Downloads disabled; read on Scribd |

The in-page button behaves on Scribd as on any other site. The service worker still rejects every `everand.com` URL, and any download requested from an Everand page: that content is paywalled.

## Known limits

- `blob:` URLs (in-page generated media) can't be downloaded and are skipped.
- Hotlink-protected images may fail with "Access denied (403)", because extension downloads send no page referrer.
- File size before download needs the server to allow CORS; otherwise it appears after the download.
- HTTP 410 shows as "Server error": Chrome reports it the same as other server failures.
- A wrong-type response is fully downloaded before it's deleted.
