import { useEffect, useRef, useState } from 'react'
import type { Position, Settings } from '../shared/types'
import { sanitizeFolder } from '../shared/url'

const MIN_OVERLAY_SIZE = 32
const MAX_OVERLAY_SIZE = 2000

export function SettingsPanel({ settings, save }: { settings: Settings; save: (p: Partial<Settings>) => Promise<void> }) {
  const [shortcut, setShortcut] = useState('')
  const [minSizeDraft, setMinSizeDraft] = useState(String(settings.minSize))
  const [minSizeError, setMinSizeError] = useState<string | null>(null)
  const [folderDraft, setFolderDraft] = useState(settings.folder)
  const [savedNotice, setSavedNotice] = useState(false)
  const savedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    void chrome.commands.getAll().then((c) => setShortcut(c.find((x) => x.name === 'download-image')?.shortcut ?? ''))
    return () => clearTimeout(savedTimer.current)
  }, [])

  useEffect(() => {
    setMinSizeDraft(String(settings.minSize))
    setMinSizeError(null)
  }, [settings.minSize])

  useEffect(() => {
    setFolderDraft(settings.folder)
  }, [settings.folder])

  const flashSaved = () => {
    setSavedNotice(true)
    clearTimeout(savedTimer.current)
    savedTimer.current = setTimeout(() => setSavedNotice(false), 1800)
  }

  const commitMinSize = (raw: string) => {
    const trimmed = raw.trim()
    const n = Number(trimmed)
    if (trimmed !== '' && Number.isInteger(n) && n >= MIN_OVERLAY_SIZE && n <= MAX_OVERLAY_SIZE) {
      setMinSizeError(null)
      if (n !== settings.minSize) {
        void save({ minSize: n }).then(flashSaved)
      }
      return
    }
    setMinSizeError(`Enter a whole number between ${MIN_OVERLAY_SIZE} and ${MAX_OVERLAY_SIZE}.`)
  }

  const sanitizedFolder = sanitizeFolder(folderDraft)
  const folderChangedBySanitizer = folderDraft.trim() !== '' && sanitizedFolder !== folderDraft.trim()

  const commitFolder = (raw: string) => {
    const next = sanitizeFolder(raw)
    setFolderDraft(next)
    if (next !== settings.folder) {
      void save({ folder: next }).then(flashSaved)
    }
  }

  const sites = Object.keys(settings.sites).filter((o) => settings.sites[o] === false)
  const enableSite = (o: string) => {
    const { [o]: _, ...rest } = settings.sites
    void save({ sites: rest }).then(flashSaved)
  }

  const openShortcuts = () => {
    if (typeof chrome.tabs?.create === 'function') {
      void chrome.tabs.create({ url: 'chrome://extensions/shortcuts' })
    }
  }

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
            onChange={(e) => void save({ overlay: e.target.checked }).then(flashSaved)}
          />
          In-page image download button on hover
        </label>
      </div>

      <div className={`field${!settings.overlay ? ' disabled' : ''}`}>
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
              const v = e.target.value
              setMinSizeDraft(v)
              commitMinSize(v)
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

      <div className={`field${!settings.overlay ? ' disabled' : ''}`}>
        <label>
          Button position
          <select
            disabled={!settings.overlay}
            value={settings.position}
            onChange={(e) => void save({ position: e.target.value as Position }).then(flashSaved)}
          >
            <option value="top-right">Top right</option>
            <option value="top-left">Top left</option>
            <option value="bottom-right">Bottom right</option>
            <option value="bottom-left">Bottom left</option>
          </select>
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
              if (e.key === 'Enter') commitFolder(folderDraft)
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
        {savedNotice && <p className="field-ok">Settings saved</p>}
      </div>

      <p className="muted settings-note">
        Keyboard: focus an image or its link and press {shortcut || 'Alt+Shift+D'} to download it.{' '}
        <button type="button" className="link-btn" onClick={openShortcuts}>
          Configure shortcut
        </button>
      </p>

      <fieldset>
        <legend>Sites where the image button is off</legend>
        {sites.length ? (
          <ul className="sites">
            {sites.map((o) => (
              <li key={o}>
                <span className="site-origin" title={o}>{o}</span>
                <button
                  type="button"
                  className="ghost"
                  aria-label={`Turn image button back on for ${o}`}
                  onClick={() => enableSite(o)}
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
