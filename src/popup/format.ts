import type { Resource } from '../shared/types'

export function fileType(r: Pick<Resource, 'url' | 'filename' | 'kind'>): string {
  const data = /^data:image\/([\w+.-]+)/i.exec(r.url)?.[1]
  if (data) return data.replace('+xml', '').toUpperCase()
  return /\.(\w{2,5})$/.exec(r.filename)?.[1]?.toUpperCase() ?? (r.kind === 'image' ? 'IMAGE' : 'FILE')
}

export function formatBytes(n: number | undefined): string {
  if (!n || n <= 0) return ''
  const units = ['B', 'KB', 'MB', 'GB']
  const i = Math.max(0, Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1))
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`
}

export const hostOf = (url: string) => {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}
