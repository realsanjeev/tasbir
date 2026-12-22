import { vi } from 'vitest'

/** Minimal hand-written chrome.* mock: in-memory storage with onChanged, scriptable downloads. */
type Listener = (...args: any[]) => unknown // oxlint-disable-line no-explicit-any -- mock listeners take anything

const event = () => {
  const ls: Listener[] = []
  return {
    addListener: (l: Listener) => void ls.push(l),
    removeListener: (l: Listener) => void ls.splice(ls.indexOf(l), 1),
    fire: (...a: unknown[]) => ls.map((l) => l(...a)),
    listeners: ls,
  }
}

export function installChrome() {
  const onStorage = event()
  const areaEvents = (name: string) => ({
    addListener: (l: Listener) => onStorage.addListener((changes, a) => a === name && l(changes)),
  })
  const area = (name: string) => {
    let data: Record<string, unknown> = {}
    return {
      get: vi.fn(async (k?: string | string[]) =>
        k === undefined ? structuredClone(data) : Object.fromEntries([k].flat().filter((x) => x in data).map((x) => [x, structuredClone(data[x])])),
      ),
      remove: vi.fn(async (k: string) => {
        const { [k]: oldValue, ...rest } = data
        data = rest
        onStorage.fire({ [k]: { oldValue } }, name)
      }),
      set: vi.fn(async (items: Record<string, unknown>) => {
        const changes: Record<string, { oldValue?: unknown; newValue: unknown }> = {}
        for (const [k, v] of Object.entries(items)) changes[k] = { oldValue: data[k], newValue: structuredClone(v) }
        data = { ...data, ...structuredClone(items) }
        onStorage.fire(changes, name)
      }),
      onChanged: areaEvents(name),
      _data: () => data,
    }
  }

  let nextId = 1
  const items = new Map<number, chrome.downloads.DownloadItem>()
  const downloads = {
    download: vi.fn(async ({ url }: { url: string }) => {
      const id = nextId++
      items.set(id, { id, url, filename: '', mime: '', state: 'in_progress', fileSize: 0 } as unknown as chrome.downloads.DownloadItem)
      return id
    }),
    search: vi.fn(async ({ id }: { id: number }) => (items.has(id) ? [items.get(id)!] : [])),
    cancel: vi.fn(async () => {}),
    removeFile: vi.fn(async () => {}),
    erase: vi.fn(async () => []),
    show: vi.fn(),
    onChanged: event(),
    onErased: event(),
    onDeterminingFilename: event(),
    _items: items,
  }

  const c = {
    runtime: {
      id: 'ext',
      onMessage: event(),
      sendMessage: vi.fn(async () => true),
      getURL: vi.fn((p: string) => `chrome-extension://ext/${p}`),
      getContexts: vi.fn(async () => []),
      onInstalled: event(),
      onStartup: event(),
    },
    action: {
      setBadgeText: vi.fn(async () => {}),
      setBadgeBackgroundColor: vi.fn(async () => {}),
      openPopup: vi.fn(async () => {}),
    },
    contextMenus: {
      create: vi.fn(),
      removeAll: vi.fn((callback?: () => void) => callback?.()),
      onClicked: event(),
    },
    notifications: {
      create: vi.fn(async () => 'n1'),
      onClicked: event(),
    },
    offscreen: {
      createDocument: vi.fn(async () => {}),
      closeDocument: vi.fn(async () => {}),
      Reason: { BLOBS: 'BLOBS' },
    },
    storage: { session: area('session'), local: area('local'), sync: area('sync'), onChanged: onStorage },
    downloads,
    tabs: { sendMessage: vi.fn(async () => undefined), query: vi.fn(async () => []), create: vi.fn(async () => ({})) },
    scripting: { executeScript: vi.fn(async () => []) },
    commands: { onCommand: event(), getAll: vi.fn(async () => []) },
  }
  vi.stubGlobal('chrome', c)
  return c
}

export type ChromeMock = ReturnType<typeof installChrome>

/** Let queued promise chains (storage locks) settle. */
export const flush = async (n = 20) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0))
}
