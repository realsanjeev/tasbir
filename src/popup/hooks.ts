import { useEffect, useRef, useState } from 'react'
import type { Msg } from '../shared/types'

export function useStored<T>(area: 'local' | 'session' | 'sync', key: string, fallback: T): T {
  const [value, setValue] = useState<T>(fallback)
  const fb = useRef(fallback)
  useEffect(() => {
    void chrome.storage[area].get(key).then((r) => r[key] !== undefined && setValue(r[key] as T))
    const listener = (c: Record<string, chrome.storage.StorageChange>, a: string) => {
      if (a === area && c[key]) setValue((c[key].newValue ?? fb.current) as T)
    }
    chrome.storage.onChanged.addListener(listener)
    return () => chrome.storage.onChanged.removeListener(listener)
  }, [area, key])
  return value
}

export const send = (tabId: number, msg: Msg) => chrome.tabs.sendMessage(tabId, msg)

/** Tests open the popup as a tab and pass ?tab=<id>; the real popup uses the active tab (activeTab grant). */
export async function targetTabId(): Promise<number | undefined> {
  const param = Number(new URLSearchParams(location.search).get('tab'))
  if (param) return param
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  return tab?.id
}
