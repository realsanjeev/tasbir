# Changelog

## 0.1.0 — Unreleased

### Added

- Cross-frame scanning: images and documents inside same- and cross-origin iframes are merged into the popup list.
- More image sources: `twitter:image`, `og:image:secure_url`, preload links, image inputs, SVG `<image>`, video posters, pseudo-element backgrounds, `image-set()`, lazy background attributes, and more lazy image attributes.
- Lazy/high-resolution ranking so an explicit `data-src`/`data-srcset` wins over a real low-resolution placeholder.
- Document detection from `a[type]`, `citation_pdf_url`, `bepress_citation_pdf_url`, `link[rel=alternate][type]`, and document extensions in download query strings.
- Popup search/sort for images and documents; copy-link and open-in-new-tab row actions; incremental 100-row rendering.
- History text search and “Failed only” filter, plus retry-all-failed.
- Per-job cancel and cancel-all (queued, downloading, packing and blob-download states).
- ZIP progress, cancel, 500-file/1 GiB caps, streaming byte budget, serialized body reads, ZIP32 guards, and a 5-minute per-file timeout.
- Toolbar badge with the active queue count.
- One-per-batch completion notification with a Settings toggle.
- Right-click menus for images, links and opening the popup.
- Firefox 153+ support, built to `dist-firefox/` from the same code as Chrome.
- Google Drive folders: images and documents are listed by name in list and grid view and download as the original files.
- Dropbox share links download the file instead of its preview page.
- Instagram and Facebook: a card in the popup previews the multi-photo post on screen, and its “Download post” button saves the photos as one ZIP. When the page holds only part of a post, the photos you view (by swiping, or in Facebook's photo viewer) are added. For Facebook posts, “Download post” first gets every photo at full size from its photo page, including the ones behind “+N”, without opening the viewer.
- Facebook images are downloaded at full size instead of the size shown; the setting for Google images covers both.
- Optional shortcut to open the popup, unset by default so it can’t clash with Chrome’s own.
- First-run welcome page explaining site access and the save methods.
- Configurable simultaneous downloads (1–6), settings reset, and clear-per-site-off-list.
- Windows reserved-name protection and a download path-length budget.
- Rate-limited (429) error text.
- “Support it on Patreon” link at the bottom of Settings.

### Changed

- Popup: images are shown as a grid of large previews (a button switches to the list), the download button and ZIP progress stay in a bar at the bottom, and the size and type filters are behind a filter button. Rescan and Settings are icons at the top.
- Faster: finished downloads no longer make every open page process the download history; the in-page button reacts at once on pages with thousands of images; downloads wait less for the queue and history to be saved; name sorting and the History tab redraw faster; big ZIPs are saved right after the last file arrives.
- `chrome.downloads.onErased` is handled; erased downloads no longer leave stuck queue entries.
- Start failures are mapped to URL, disk, or network errors instead of always “unsupported URL”.
- Missing `Content-Type` remains accepted, with the completion MIME check as the safety net.
- Inline data payloads are capped at 8 MiB per merged scan; the popup warns when images were skipped.
- Settings folder/minimum-size edits save after a short debounce, so closing the popup mid-edit no longer loses the value.

### Fixed

- Images on hotlink-protected sites download (single, ZIP and hover button) and preview: when the server refuses the extension, the open page fetches the file instead. No new permission.
- A successful retry replaces the failed history entry instead of leaving it behind.
- A thumbnail linking to a different image no longer downloads the linked image instead of the hovered one.
- ZIP selections no longer include items already downloading, and single remaining items download normally instead of as a one-file ZIP.
- Cancelling a ZIP download releases its blob.
- Fast erase/start races no longer leave `downloading` jobs behind.
