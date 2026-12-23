# Tasbir Architecture & Known Limits

Technical reference covering the extension's internal layout, detection pipeline, browser compatibility fallbacks, and known limits.

## Source Layout

```text
src/shared/      types.ts (data model, message protocol, settings, error texts),
                 url.ts (URL/filename/MIME/policy helpers),
                 variants.ts (image variant canonicalization and quality ranking),
                 zip.ts (zero-dependency STORE ZIP archive builder)
src/content/     index.ts (entry), detect.ts (detector pipeline),
                 posts.ts (photos of a multi-photo Instagram or Facebook post),
                 overlay.ts (in-page hover button)
src/background/  sw.ts (download queue, ZIP orchestration, filenames, MIME check,
                 history, shortcuts, context menus, badge, notifications)
src/offscreen/   offscreen.ts (fetches and packs bulk ZIPs with byte/count caps,
                 progress and cancel)
src/popup/       App.tsx, HistoryPanel.tsx, ResourceRow.tsx, SettingsPanel.tsx,
                 JobStatus.tsx, scan.ts (frame merge), format.ts, hooks.ts,
                 main.tsx, popup.css
src/welcome/     first-run page styles/script; welcome.html at the root
```

## Subsystems

- **Content script (`content.js`):** Declared for all sites and all frames, and re-injected on demand into tabs opened before install. Each frame exposes a scan function; the popup merges the frame results. Detectors cover `<img>`, `srcset`/`<picture>`, lazy attributes (`data-src`, `data-srcset`, `data-lazy`, `data-echo`, …), linked full-size images, CSS backgrounds plus `::before`/`::after` and `image-set()`, lazy background attributes, `og:image`/`twitter:image`/preload links, image inputs, SVG `<image>`, video posters, PDFs in `embed`/`object`/`iframe`, document links by extension/type/`download`, and viewer wrappers (pdf.js `?file=`, Google/Office viewers). Images are deduped across resized/re-encoded variants, keeping the highest-quality URL; documents are deduped by normalized URL. Inline `data:` payloads are capped at 8 MiB per merged scan.
- **Multi-photo posts (`content/posts.ts`):** Instagram keeps only 2–3 slides of a post in the page, and Facebook shows five tiles and "+N". On those two sites the content script remembers each photo as it loads, including in Facebook's photo viewer, and keeps the largest version of each Facebook photo. An Instagram post opened directly embeds its full photo list, which is used when present. No extra requests are made to either site until you download. "Download post" on Facebook then reads each photo's own page, as the signed-in user, for the full, uncropped photo and the id of the next one, so photos behind "+N" are included; photos whose page can't be read are downloaded as the page shows them. This is skipped when original-size images are off in Settings.
- **Service worker (`background/sw.ts`):** One download pipeline shared by the popup, hover button, and context menus. The queue (3 at a time by default, configurable 1–6) lives in `storage.session`; history (capped at 200) in `storage.local`. Filenames come from `Content-Disposition`, then the URL, then the page title, with a MIME-derived extension, Windows-safe names, and a path-length budget. Completion checks the MIME type and deletes HTML login/error pages saved under an image name. Errors map to: `network`, `timeout`, `forbidden`, `expired` (403/404 on signed URLs), `not-found`, `server`, `rate-limited`, `wrong-type`, `unsupported-url`, `too-large`, `disk`, `cancelled`, `unknown`.
- **ZIPs (`offscreen/offscreen.ts`, `shared/zip.ts`):** Capped at 500 files / 1 GiB, fetched with a per-file 5-minute timeout and serialized body reads under the byte budget, with progress and cancel. ZIP32 overflow is guarded. A ZIP that exceeds a cap fails with "Too large for ZIP — download individually".
- **Firefox build (`dist-firefox/`):** The source code is identical in both builds; only the manifest differs. `public/manifest.json` holds both browsers' settings, and `scripts/split.ts` writes browser-specific manifests to `dist/` and `dist-firefox/`. Where Firefox lacks a Chrome API, `sw.ts` checks for it: without `offscreen`, the background page hosts `offscreen.html` in a frame; without `downloads.onDeterminingFilename`, it reads response headers first to name the file (one extra request per file); `data:` images are downloaded as blobs.
- **Message protocol (`shared/types.ts → Msg`):** `downloadFocused`, `getShortcut`, `sitesChanged`, `clearHistory`, `download`, `downloadZip`, `cancel`, `cancelAll`, `jobUpdate`. Every receiver validates messages with `isMsg()`, and the worker re-checks policy on every request. Popup state comes from `chrome.storage.onChanged`.
- **In-page button (`content/overlay.ts`):** A single `<tasbir-overlay>` host with a **closed** shadow root and inline `!important` styles so page CSS can't hide or restyle it. Only the button takes pointer events. Hit-testing uses `elementsFromPoint` and pierces open shadow roots; page DOM is never modified. Positioning is event-driven (`scroll`, `resize`, `ResizeObserver`, `MutationObserver`, plus a 250 ms fallback check), with `rAF` only while the target moves. SPA navigations reset it. Cross-origin images are downloaded by URL via `chrome.downloads`, never through a canvas.

## Known Limits

- **Google Drive folders:** Only files already loaded in the list (scroll, then press **Rescan**) with an image or document extension in their name. Google Docs/Sheets/Slides and subfolder contents are not included. OneDrive, Box, and Mega folders are not supported.
- **Unsupported sources:** `blob:` URLs (in-page generated media and blob-backed PDF viewers), `<canvas>`, inline `<svg>`, closed shadow roots, and HLS/DASH streams can't be downloaded directly and are skipped.
- **Hotlink-protected files:** Fetched through the open page when the server refuses the extension. Requires a tab of that site to remain open, is limited to 40 MB per file, and fails with "Access denied (403)" if the server allows neither cross-origin reads nor framing.
- **Pre-download file sizes:** Require the server to allow CORS; the popup probes only the first 40 resources.
- **HTTP 410:** Reports as "Server error" because Chrome reports it the same way as other server failures.
- **Wrong-type responses:** Fully downloaded before being deleted.
- **Queue persistence:** Lives in `storage.session`, so queued (not yet started) items are lost on a full browser restart.
- **Controls:** Pause/resume is not implemented; cancel and retry-all are.
- **Link context menu:** Only downloads recognizable image/document URLs; other links are no-ops.
- **ZIP cap:** A ZIP over 500 files or 1 GiB fails as "too large" (download those individually).
- **Third-party iframes:** The in-page hover button also appears inside third-party iframes, which helps with embedded galleries but may appear on some embeds.
