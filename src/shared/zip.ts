import { sanitizeFilename } from './url'

export interface ZipEntry {
  name: string
  /** The file body, whole or as the chunks it was read in (kept as-is to avoid a second copy). */
  data: Uint8Array<ArrayBuffer> | Uint8Array<ArrayBuffer>[]
}

const enc = new TextEncoder()
const UINT32_MAX = 0xffffffff
/** Thrown by buildZip when the archive would exceed ZIP32 limits (the caller maps it to 'too-large'). */
export const ZIP_TOO_LARGE = 'zip-too-large'
let crcTable: Uint32Array | null = null

function getCrcTable(): Uint32Array {
  if (crcTable) return crcTable
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[i] = c >>> 0
  }
  crcTable = t
  return t
}

export function crc32(data: Uint8Array | Uint8Array[]): number {
  const table = getCrcTable()
  let c = 0xffffffff
  for (const chunk of [data].flat()) {
    for (let i = 0; i < chunk.length; i++) c = table[(c ^ chunk[i]!) & 0xff]! ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

/** Deduplicate filenames inside a ZIP archive (case-insensitive for Windows/macOS extractors). */
export function uniquifyZipName(used: Set<string>, rawName: string): string {
  const clean = sanitizeFilename(rawName) || 'download'
  if (!used.has(clean.toLowerCase())) {
    used.add(clean.toLowerCase())
    return clean
  }
  const dot = clean.lastIndexOf('.')
  const hasExt = dot > 0 && dot < clean.length - 1
  const stem = hasExt ? clean.slice(0, dot) : clean
  const ext = hasExt ? clean.slice(dot) : ''
  for (let n = 1; ; n++) {
    const candidate = `${stem} (${n})${ext}`
    const key = candidate.toLowerCase()
    if (!used.has(key)) {
      used.add(key)
      return candidate
    }
  }
}

/**
 * Build a standard STORE (method 0, UTF-8) ZIP archive as Blob-ready parts without copying file payloads.
 * Images, videos, PDFs, and Office docs are already compressed, so STORE avoids CPU overhead for ~0% savings.
 */
export function buildZip(entries: ZipEntry[], now = new Date()): { parts: Uint8Array<ArrayBuffer>[]; size: number } {
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f)
  const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f)

  const parts: Uint8Array<ArrayBuffer>[] = []
  const central: Uint8Array<ArrayBuffer>[] = []
  let offset = 0
  let cdSize = 0

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.name)
    const chunks = [entry.data].flat()
    const crc = crc32(chunks)
    const len = chunks.reduce((n, c) => n + c.byteLength, 0)
    if (offset + 30 + nameBytes.length + len > UINT32_MAX) throw new Error(ZIP_TOO_LARGE)

    // Local File Header (30 bytes + filename)
    const lfh = new Uint8Array(30 + nameBytes.length)
    const lv = new DataView(lfh.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true) // version needed: 2.0
    lv.setUint16(6, 0x0800, true) // general purpose bit 11: UTF-8 filename
    lv.setUint16(8, 0, true) // method: STORE
    lv.setUint16(10, dosTime, true)
    lv.setUint16(12, dosDate, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, len, true)
    lv.setUint32(22, len, true)
    lv.setUint16(26, nameBytes.length, true)
    lv.setUint16(28, 0, true)
    lfh.set(nameBytes, 30)

    parts.push(lfh, ...chunks)

    // Central Directory Header (46 bytes + filename)
    const cdh = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(cdh.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true) // version made by
    cv.setUint16(6, 20, true) // version needed
    cv.setUint16(8, 0x0800, true) // UTF-8
    cv.setUint16(10, 0, true) // STORE
    cv.setUint16(12, dosTime, true)
    cv.setUint16(14, dosDate, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, len, true)
    cv.setUint32(24, len, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint16(30, 0, true)
    cv.setUint16(32, 0, true)
    cv.setUint16(34, 0, true)
    cv.setUint16(36, 0, true)
    cv.setUint32(38, 0, true)
    cv.setUint32(42, offset, true)
    cdh.set(nameBytes, 46)

    central.push(cdh)
    offset += lfh.byteLength + len
    cdSize += cdh.byteLength
  }

  for (const cdh of central) parts.push(cdh)

  if (cdSize > UINT32_MAX) throw new Error(ZIP_TOO_LARGE)

  // End of Central Directory Record (22 bytes)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(4, 0, true)
  ev.setUint16(6, 0, true)
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, cdSize, true)
  ev.setUint32(16, offset, true)
  ev.setUint16(20, 0, true)
  parts.push(eocd)

  return { parts, size: offset + cdSize + eocd.byteLength }
}
