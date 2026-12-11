# Resource Saver — functionality hardening plan

**Scope:** app behavior only. Store listing, privacy policy, screenshots and dashboard paperwork are a separate track.
**Baseline:** 2026-12-11 — `typecheck`, `lint`, 96 unit tests and 11 e2e tests pass.

## How we work

- One phase at a time; one commit (or small PR) per phase.
- Every phase ends with: regression tests, `npm run typecheck`, `npm run lint`, `npm test`, relevant e2e, and a short manual check.
- A phase is done only when its **exit criteria** are met. Do not start the next phase with a red suite.
- Keep phases independently shippable where possible; if we need to publish early, the last completed phase is the release point.
- Anything marked **(decision)** needs a product call before implementation; defaults are proposed below.

## Phase map

| Phase | Outcome | Priority | Effort | Depends on |
|---|---|---|---|---|
| 0 | Clean baseline, branch, plan committed | P0 | 0.5 day | — |
| 1 | Correct image/doc selection (lazy, links, PDFs) | P0 | 1–1.5 days | 0 |
| 2 | Scan coverage: iframes + extra image sources | P1 | 1.5–2 days | 1 |
| 3 | ZIP hardening: caps, progress, cancel, no duplicates | P0 | 1.5–2 days | 0 |
| 4 | Download lifecycle: cancel, erase, retry-all, errors | P1 | 1–1.5 days | 3 |
| 5 | Popup scale + search/sort/copy/open | P1 | 1.5–2 days | 1 |
| 6 | Context menu, badge, notifications, onboarding | P1 | 1.5 days | 3, 4 |
| 7 | Settings polish, Windows filenames, i18n (optional) | P2 | 1–1.5 days | 4 |
| 8 | RC validation and release candidate | P0 | 1 day | all |

Estimates assume manual review of each change. Phases 1/2 and 3/4 can overlap if needed, but keep one phase's changes reviewable at a time.

---

## Phase 0 — Baseline and guardrails

**Goal:** make the current working tree the reproducible starting point.

- [ ] Review `git status` (15 modified + 4 untracked files) and commit as one or two logical commits.
- [ ] Create branch `feat/functionality-hardening` (recommended) or confirm work on `main`.
- [ ] Run and record: `npm run typecheck`, `npm run lint`, `npm test`, `npm run e2e`, `npm run zip`.
- [ ] Confirm `dist/manifest.json` version and zip contents are what we expect.
- [ ] Tag baseline: `v0.1.0-baseline`.
- [ ] Commit this plan.
- [ ] **(decision)** Release version: recommend `1.0.0` at Phase 8.

**Exit:** clean tree, baseline tag, all four checks green, plan committed.

---

## Phase 1 — Detection correctness

**Goal:** stop saving the wrong asset and catch the common document patterns.

### 1a. Image candidate ranking
- [x] Refactor `imageMatches` / `bestImageMatch` (`src/content/detect.ts`) to build candidates from: linked full-size, hi-res attributes, lazy `src`/`srcset`, `srcset`/`picture`, `src`.
- [x] Rank candidates with `compareImageQuality` instead of array order, so a real low-res `src` cannot beat a high-res `data-src`.
- [x] Stop blindly preferring `<a href>`: only prefer the link when its variant key matches, or when it ranks higher as a same-key upgrade.
- [x] Decide what `imageCandidatesFromRoots` does when the link is a different asset: kept both resources; same-key variants still dedupe to the higher-quality URL.
- [x] Keep `bestPageImageUrl` semantics: upgrade only within the same variant key.

### 1b. Document detection
- [x] Accept `<a type="application/pdf">` and common Office MIME types.
- [x] Read `<meta name="citation_pdf_url">` (and `bepress_citation_pdf_url`).
- [x] Read `<link rel="alternate" type="application/pdf">` and other document MIME types.
- [x] Use `type` on `embed`/`object` (already partly done) and `iframe`.
- [x] Decide whether to probe extensionless download links with HEAD: no HEAD storm; links use `type`/`download` plus a conservative document-extension-in-URL check.

### 1c. Tests
- [x] Real low-res `src` + `data-src` high-res → high-res wins.
- [x] Real low-res `src` + `data-srcset` high-res → high-res wins.
- [x] Linked thumbnail pointing at a different image → both resources preserved / correct one chosen.
- [x] Linked thumbnail pointing at its own full-size → full-size wins (existing behavior).
- [x] `a[type=application/pdf]`, `citation_pdf_url`, `link rel=alternate`.
- [x] Existing `images.html` / `documents.html` expectations still pass intentionally.

### 1d. Manual checks
- [ ] Wikipedia article (images + PDF links).
- [ ] Unsplash / a gallery with lazy thumbnails.
- [ ] A WordPress post with `-300x200` variants.
- [ ] An arXiv abstract page (`citation_pdf_url`).

**Status:** implementation + regression tests complete; 99 unit tests and 11 e2e tests green. Real-site spot checks still to run.
**Exit:** the three reproduced probe cases return the expected URL; all tests green; no unintended changes to existing fixture expectations.

---

## Phase 2 — Scan coverage

**Goal:** find resources that are in frames or exposed through less common markup, without hurting scan time.

### 2a. Frames
- [x] Add `"all_frames": true` to `content_scripts` in `public/manifest.json`.
- [x] Expose the scan entry point on the content script's isolated-world global.
- [x] In the popup, aggregate results with `chrome.scripting.executeScript({ target: { tabId, allFrames: true }, ... })`; merge resources, dedupe, cap at `MAX_RESOURCES`, keep top-frame page info.
- [x] Verify overlay placement/hit-testing inside frames; `pageUrl` uses the frame URL; `jobUpdate` reaches the right frame. Popup frame scan is e2e-tested; overlay-in-frame click is covered by the same `all_frames` injection but is not a separate e2e test yet.
- [x] (decision) Keep `all_frames` given the `<all_urls>` review cost; functionality choice, not store paperwork.
- [ ] (optional) `match_about_blank` / `match_origin_as_fallback` for `about:blank` and `data:` frames; skipped for now.

### 2b. Additional sources
- [x] `meta[name="twitter:image"]` (plus `twitter:image:src`, `og:image:secure_url`, `link[rel=image_src]`).
- [x] `<link rel="preload" as="image">` (including `imagesrcset`; largest variant).
- [x] `<input type="image">`.
- [x] SVG `<image href>` / `xlink:href`.
- [x] Non-GIF `<video poster>` as an image candidate (GIF posters remain previews).
- [x] `::before` / `::after` background images (first `MAX_PSEUDO_ELEMENTS` elements; guarded for scan cost).
- [x] CSS `image-set()` (picks the highest-DPR URL).
- [x] `<body>` / `<html>` background image: skipped intentionally to avoid page-wide decorative noise; can add later if needed.
- [x] More lazy attributes: `data-lazy`, `data-echo`; existing `data-src`/`data-lazy-src`.
- [x] Lazy background attributes: `data-bg`, `data-background`, `data-background-image`, `data-bg-src`.

### 2c. Lazy-loading reality
- [x] (decision) Defer the opt-in "scan whole page" scroll/poke. It changes page state and is better shipped as an explicit Phase 5 action; documented as a limit for now.

### 2d. Tests and performance
- [x] E2E fixture with a same-origin iframe containing images/PDF (`e2e/site/frames.html` + `frame-child.html`).
- [x] Unit tests for each new source (`tests/detect.test.ts`) and frame merging (`tests/scan.test.ts`).
- [x] Scan-time smoke test on a large fixture: 2000 images + 2000 background divs ≈ 73–85 ms warm in jsdom, 317 ms first run; under the agreed budget.

**Exit:** iframe gallery and paper page scan completely; all new sources have tests; scan performance acceptable.
**Status:** implementation + tests complete; 108 unit tests and 12 e2e tests green. No commits made.

---

## Phase 3 — ZIP hardening

**Goal:** bulk downloads never corrupt, hang, or OOM.

- [x] Add limits: `MAX_ZIP_FILES` (500) and `MAX_ZIP_BYTES` (1 GiB). Well under the 4 GB ZIP32 boundary.
- [x] Check `Content-Length` before reading; stream bodies through a byte budget; abort with `too-large`. Body reads are serialized so concurrent workers cannot overshoot the cap.
- [x] Add a belt-and-braces guard in `buildZip` for offsets/entry counts (no silent corruption).
- [x] Raise the per-file timeout from 30 s to 5 min; cancellation also aborts the fetch.
- [x] Progress: offscreen sends `zipProgress` (done/total/bytes); worker stores it on the job; popup shows a real progress bar/count.
- [x] Cancel: `cancelZip` message + `AbortController`; aborts fetches and packing; job becomes cancelled; offscreen closes. A Cancel button now exists on every in-progress row (direct downloads too).
- [x] Filter in-flight items before ZIP; fall back to a normal download when only one fresh item remains.
- [x] Add error `too-large` with text "Too large for ZIP — download individually". One-click individual re-download from the failed ZIP row is deferred; the error text tells the user what to do.
- [x] Tests: injected small cap, concurrent byte cap, cancel, progress, in-flight filter, blob release, existing ZIP e2e.

**Exit:** 100-image ZIP works; a deliberately small cap aborts cleanly; cancel works; no duplicate downloads; no >4 GB path.
**Status:** implementation + tests complete; 123 unit tests and 13 e2e tests green. No commits made.

---

## Phase 4 — Download lifecycle

**Goal:** users can stop, recover, and understand downloads.

- [x] Add `chrome.downloads.onErased`: remove the job, mark cancelled, release blob, pump. Also detect items erased before the id was stored.
- [x] Add cancel: per-job and cancel-all. Queued jobs are removed from session; downloading jobs use `chrome.downloads.cancel`; ZIP uses `cancelZip`.
- [x] Add retry-all failed in History (one batched `download` message, deduped, skips omitted/zip rows).
- [x] (decision) Pause/resume deferred: cancel + retry-all cover the common recovery paths, and pause/resume adds little for short-lived downloads. Revisit if users ask for it.
- [x] Fix `start()` error mapping: invalid URL, disk/permission, network and unknown are distinguished instead of blaming every rejection on the URL.
- [x] Add `rate-limited` (429) to the error taxonomy; missing Content-Type remains accepted (documented) because many image CDNs omit it, with the completion MIME check as the safety net.
- [x] (decision) Queue persistence deferred: the queue stays in `storage.session`, so queued items are lost on a full browser restart; active downloads are Chrome's own and history survives. Revisit if restart resume becomes important.
- [x] Tests: erase (direct + blob), cancel-all, retry-all, start error mapping, immediate-erase race, 429.

**Exit:** cancel and erase behave correctly in all three states; retry-all works; errors are accurate.
**Status:** implementation + tests complete; 129 unit tests and 13 e2e tests green. No commits made.

---

## Phase 5 — Popup scale and UX

**Goal:** large pages stay usable and resources are actionable.

- [x] Render incrementally: 100-row pages with "Show N more"; `content-visibility: auto` on rows.
- [x] Thumbnail attributes: `loading="lazy"`, `decoding="async"`.
- [x] Add image search (shared with Documents).
- [x] Add sort: page order, name, type, size, dimensions; unknown sizes/dimensions sort last.
- [x] History: text search, "Failed only", retry-all (retry-all from Phase 4).
- [x] Row actions: copy URL, open in a new tab (preview modal replaced by open-in-tab).
- [x] Data-URL budget (8 MiB per merged scan); image notice when inline images were skipped.
- [x] Keyboard/focus/ARIA for the new controls; live-region announcements for copy/open.
- [x] Tests: 2000-resource pagination, search/sort, copy/open (mocked), history filter, data-URL cap, skipped-data notice/frame merge.

**Exit:** a 2000-image page opens and filters smoothly; search/sort/copy/open work; no layout regressions.
**Status:** implementation + tests complete; 136 unit tests and 13 e2e tests green. No commits made. Preview modal deliberately deferred to open-in-new-tab.

---

## Phase 6 — Entry points and feedback

**Goal:** users can trigger the app naturally and know when work finishes.

- [x] Context menus: image → download; link → download when image/doc; page → open Resource Saver. Rebuilt on install/startup; unknown link types are ignored.
- [x] Badge: active queue count, “99+” above 99, cleared at zero; synced from every queue write and reconcile.
- [x] Notifications: one summary per batch (“X of Y saved, Z failed”), skipped when the popup is open, setting toggle, `notifications` permission.
- [x] `_execute_action` command with suggested `Alt+Shift+R` to open the popup.
- [x] First-run welcome page (`welcome.html`) explains the all-sites access, three save methods, and shortcut; opens only on install.
- [x] Tests: context-menu creation/handler, badge transitions, notification summary/setting/popup-open, manifest build, welcome e2e.

**Exit:** right-click works for image/link/page; badge and notification appear; shortcut opens the popup; welcome page is built and only opens on install.
**Status:** implementation + tests complete; 143 unit tests and 14 e2e tests green. No commits made. Context-menu link targets require a recognizable image/document URL; unknown links no-op.

---

## Phase 7 — Settings, filenames, i18n (optional)

**Goal:** make the edges reliable.

- [x] Settings: concurrency (1–6, default 3), notifications toggle, reset settings, clear site list.
- [x] Save folder/min-size on change with a 600 ms debounce, with focus guards so the storage echo can’t overwrite typing.
- [x] Windows-safe filenames: reserved names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`…), trailing dots/spaces, 200-char relative path budget, extension preserved when trimming.
- [x] Storage failures: SettingsPanel reports failed writes; `useStored` catches failed reads.
- [x] (decision) i18n deferred: English-only for 1.0, with `_locales` compatibility planned; no `default_locale` yet.
- [x] README / CHANGELOG updated for all shipped phases.
- [x] Tests: concurrency, reset/clear-sites, debounced saves, Windows filenames/path budget.

**Exit:** settings never lose edits; filenames extract safely on Windows; i18n decision recorded; docs updated.
**Status:** implementation + tests complete; 148 unit tests and 14 e2e tests green. No commits made. i18n deferred.

---

## Phase 8 — Release candidate

**Goal:** prove the app, then freeze it.

- [ ] Full suite on branded Chrome stable (not just Playwright Chromium) plus the e2e suite.
- [ ] Manual matrix: fresh install; upgrade from 0.1.0; browser restart mid-queue; cancel direct/ZIP; 500-file ZIP; 2000-image page; iframe page; `chrome://` and Web Store pages; file:// if enabled.
- [ ] Windows/macOS folder-path checks if available.
- [ ] Performance/memory: popup open time, scan time, ZIP memory under the cap.
- [ ] Accessibility smoke: keyboard-only popup, overlay focus mode, screen-reader announcements.
- [ ] Bump version to `1.0.0` in one place; build; inspect zip (manifest at root, no sourcemaps); tag `v1.0.0`.
- [ ] Release notes / CHANGELOG.
- [ ] Hand off store packaging as a separate track.

**Exit:** RC checklist signed off; reproducible artifact; tag created.

---

## Decisions needed (defaults proposed)

1. **Branch:** `feat/functionality-hardening` (recommended) vs `main`.
2. **ZIP cap:** 500 files / 1 GiB, abort with "download individually" (recommended).
3. **Context menu scope:** image + link + page open (recommended).
4. **Notifications:** add `notifications` permission with a setting (recommended) vs badge only.
5. **i18n:** English only for 1.0 (recommended) vs English + Nepali.
6. **Looping MP4s:** keep under "Images" (current) vs separate "Media" tab or drop.
7. **Queue persistence:** browser-restart resume (recommended if time) vs session-only.
8. **Pause/resume:** in scope (recommended) vs cancel only.
9. **Auto-scroll lazy scan:** opt-in (recommended) vs never.
10. **Preview modal:** open-in-new-tab only (recommended) vs full modal.

## Progress log

| Date | Phase | Status | Notes |
|---|---|---|---|
| 2026-12-11 | Plan | Draft | Awaiting Phase 0 start |
| 2026-12-11 | Phase 1 | Code + tests done | Quality ranking, lazy/hi-res precedence, link semantics, document metadata. 99 unit / 11 e2e green. No commits made. Manual real-site spot checks pending. |
| 2026-12-11 | Phase 2 | Code + tests done | all_frames + per-frame scan aggregation, pseudo/image-set/data-bg backgrounds, social/preload/input/SVG/poster images, lazy attrs. 108 unit / 12 e2e green. No commits made. Overlay-in-frame click and real-site spot checks pending. |
| 2026-12-11 | Phase 3 | Code + tests done | ZIP caps (500 files / 1 GiB, streaming + serialized reads), ZIP32 guards, 5 min timeout, progress bar, cancel for ZIP/direct, in-flight filtering. 123 unit / 13 e2e green. No commits made. One-click too-large fallback deferred. |
| 2026-12-11 | Phase 4 | Code + tests done | onErased + immediate-erase race, cancel-all, retry-all, start error mapping, 429 rate-limited. Pause/resume and queue persistence deferred. 129 unit / 13 e2e green. No commits made. |
| 2026-12-11 | Phase 5 | Code + tests done | 100-row pagination + content-visibility, image search/sort, copy/open actions, history search/failed-only, 8 MiB data-URL budget + notice. 136 unit / 13 e2e green. No commits made. Preview modal deferred. |
| 2026-12-11 | Phase 6 | Code + tests done | Context menus (image/link/page), toolbar badge, one-per-batch notifications with setting, `_execute_action` shortcut, install welcome page. 143 unit / 14 e2e green. No commits made. |
| 2026-12-11 | Phase 7 | Code + tests done | Concurrency 1–6, reset/clear sites, debounced folder/min-size saves, Windows reserved names + path budget, README/CHANGELOG. 148 unit / 14 e2e green. No commits made. i18n deferred. |
