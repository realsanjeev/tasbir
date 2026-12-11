import { useEffect, useRef, useState } from 'react'
import type { Position, Settings, Sites } from '../shared/types'
import { sanitizeFolder } from '../shared/url'

const MIN_OVERLAY_SIZE = 32
const MAX_OVERLAY_SIZE = 2000

export type SettingsSave = (patch: Partial<Settings>) => Promise<void>

export function SettingsPanel({ settings, save, sites, setSite }: {
  settings: Settings
  save: SettingsSave
  sites: Sites
  setSite: (site: string, on: boolean) => Promise<void>
}) {
  const [shortcut, setShortcut] = useState<string | null>(null)
  const [minSizeDraft, setMinSizeDraft] = useState(String(settings.minSize))
  const [minSizeError, setMinSizeError] = useState<string | null>(null)
  const [folderDraft, setFolderDraft] = useState(settings.folder)
  const [notice, setNotice] = useState<{ ok: boolean } | null>(null)
  const savedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    void chrome.commands.getAll().then((c) => {
      const cmd = c.find((x) => x.name === 'download-image')
      if (cmd) setShortcut(cmd.shortcut ?? '')
    })
    return () => clearTimeout(savedTimer.current)
  }, [])

  useEffect(() => {
    setMinSizeDraft(String(settings.minSize))
    setMinSizeError(null)
  }, [settings.minSize])

  useEffect(() => {
    setFolderDraft(settings.folder)
  }, [settings.folder])

  /** Report every write: storage.sync rejects on quota and rate limits. */
  const persist = (write: Promise<void>) => {
    const show = (ok: boolean) => {
      setNotice({ ok })
      clearTimeout(savedTimer.current)
      savedTimer.current = setTimeout(() => setNotice(null), ok ? 1800 : 5000)
    }
    write.then(() => show(true), (e: unknown) => {
      console.warn('Saving settings failed', e)
      show(false)
    })
  }

  /** Validates as you type; saves only on blur/Enter, since storage.sync allows 120 writes a minute. */
  const checkMinSize = (raw: string): number | null => {
    const trimmed = raw.trim()
    const n = Number(trimmed)
    const ok = trimmed !== '' && Number.isInteger(n) && n >= MIN_OVERLAY_SIZE && n <= MAX_OVERLAY_SIZE
    setMinSizeError(ok ? null : `Enter a whole number between ${MIN_OVERLAY_SIZE} and ${MAX_OVERLAY_SIZE}.`)
    return ok ? n : null
  }
  const commitMinSize = (raw: string) => {
    const n = checkMinSize(raw)
    if (n !== null && n !== settings.minSize) persist(save({ minSize: n }))
  }

  const sanitizedFolder = sanitizeFolder(folderDraft)
  const folderChangedBySanitizer = folderDraft.trim() !== '' && sanitizedFolder !== folderDraft.trim()

  const commitFolder = (raw: string) => {
    const next = sanitizeFolder(raw)
    setFolderDraft(next)
    if (next !== settings.folder) {
      persist(save({ folder: next }))
    }
  }

  const offSites = Object.keys(sites)


  return (
    <form
      className="settings"
      onSubmit={(e) => {
        e.preventDefault()
        commitMinSize(minSizeDraft)
        commitFolder(folderDraft)
      }}
    >
      <div className="field check">
        <label>
          <input
            type="checkbox"
            checked={settings.overlay}
            onChange={(e) => persist(save({ overlay: e.target.checked }))}
          />
          In-page image download button on hover
        </label>
      </div>

      <div className="field">
        <label>
          Minimum image size (px)
          <input
            type="number"
            min={MIN_OVERLAY_SIZE}
            max={MAX_OVERLAY_SIZE}
            disabled={!settings.overlay}
            value={minSizeDraft}
            aria-invalid={minSizeError !== null}
            aria-describedby={minSizeError ? 'min-size-error' : undefined}
            onChange={(e) => {
              setMinSizeDraft(e.target.value)
              checkMinSize(e.target.value)
            }}
            onBlur={() => commitMinSize(minSizeDraft)}
          />
        </label>
        {minSizeError && (
          <p id="min-size-error" className="field-error" aria-live="polite">
            <span>{minSizeError}</span>
            <button
              type="button"
              className="link-btn"
              onClick={() => {
                setMinSizeDraft(String(settings.minSize))
                setMinSizeError(null)
              }}
            >
              Reset
            </button>
          </p>
        )}
      </div>

      <div className="field">
        <label>
          Button position
          <select
            disabled={!settings.overlay}
            value={settings.position}
            onChange={(e) => persist(save({ position: e.target.value as Position }))}
          >
            <option value="top-right">Top right</option>
            <option value="top-left">Top left</option>
            <option value="bottom-right">Bottom right</option>
            <option value="bottom-left">Bottom left</option>
          </select>
        </label>
      </div>

      <div className="field check">
        <label>
          <input
            type="checkbox"
            checked={settings.zipBulk}
            onChange={(e) => persist(save({ zipBulk: e.target.checked }))}
          />
          Bundle multiple downloads into a single ZIP file
        </label>
      </div>

      <div className="field">
        <label>
          Save into subfolder of Downloads
          <input
            type="text"
            placeholder="(Downloads folder)"
            value={folderDraft}
            aria-describedby={folderChangedBySanitizer ? 'folder-hint' : undefined}
            onChange={(e) => setFolderDraft(e.target.value)}
            onBlur={() => commitFolder(folderDraft)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                if (!e.nativeEvent.isComposing) commitFolder(folderDraft)
              }
            }}
          />
        </label>
        {folderChangedBySanitizer && (
          <p id="folder-hint" className="field-hint">
            Saves to Downloads/{sanitizedFolder || '(root)'}
          </p>
        )}
      </div>

      <div className="settings-status" role="status" aria-live="polite" aria-atomic="true">
        {notice && (
          <p className={notice.ok ? 'field-ok' : 'field-error'}>{notice.ok ? 'Settings saved' : 'Couldn’t save settings'}</p>
        )}
      </div>

      <p className="muted settings-note">
        {shortcut === ''
          ? 'Keyboard: no shortcut is set for downloading a focused image.'
          : `Keyboard: focus an image or its link and press ${shortcut ?? 'Alt+Shift+D'} to download it.`}{' '}
        <button type="button" className="link-btn" onClick={() => void chrome.tabs.create({ url: 'chrome://extensions/shortcuts' })}>
          Configure shortcut
        </button>
      </p>

      <fieldset>
        <legend>Sites where the image button is off</legend>
        {offSites.length ? (
          <ul className="sites">
            {offSites.map((o) => (
              <li key={o}>
                <span className="site-origin" title={o}>{o}</span>
                <button
                  type="button"
                  className="ghost"
                  aria-label={`Turn image button back on for ${o}`}
                  onClick={() => persist(setSite(o, true))}
                >
                  Turn back on
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted settings-note">None. Turn it off for a site from the Images tab.</p>
        )}
      </fieldset>
    </form>
  )
}
