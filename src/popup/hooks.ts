import { useEffect, useRef, useState } from 'react'

export function useStored<T>(area: 'local' | 'session' | 'sync', key: string, fallback: T): T {
  const [value, setValue] = useState<T>(fallback)
  const fb = useRef(fallback)
  useEffect(() => {
    let alive = true
    let changed = false
    void chrome.storage[area].get(key).then((r) => {
      if (alive && !changed && r[key] !== undefined) setValue(r[key] as T)
    }).catch(() => {
      /* storage unavailable: keep the fallback; SettingsPanel surfaces write failures */
    })
    const listener = (c: Record<string, chrome.storage.StorageChange>, a: string) => {
      if (a === area && c[key]) {
        changed = true
        setValue((c[key].newValue ?? fb.current) as T)
      }
    }
    chrome.storage.onChanged.addListener(listener)
    return () => {
      alive = false
      chrome.storage.onChanged.removeListener(listener)
    }
  }, [area, key])
  return value
}

/** Tests open the popup as a tab and pass ?tab=<id>; the real popup uses the active tab (activeTab grant). */
export async function targetTabId(): Promise<number | undefined> {
  const param = Number(new URLSearchParams(location.search).get('tab'))
  if (param) return param
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  return tab?.id
}
