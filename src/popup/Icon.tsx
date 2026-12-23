const PATHS = {
  download: 'M12 4v10m0 0l-4-4m4 4l4-4M5 19h14',
  busy: 'M12 4a8 8 0 1 0 8 8',
  copy: 'M9 9h10v12H9zM5 15V5h10',
  open: 'M14 4h6v6M20 4l-9 9M18 14v5H5V6h5',
  check: 'M5 12.5l4.5 4.5L19 7',
  rescan: 'M20 5v5h-5M19.5 10A8 8 0 1 0 20 14',
  image: 'M4 5h16v14H4zM4 16l5-5 4 4 2-2 5 5M15.5 9h.01',
  document: 'M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h6',
  history: 'M12 7v5l3 2M4 12a8 8 0 1 0 8-8 8 8 0 0 0-7 4M4 4v4h4',
  filter: 'M4 5h16l-6 8v5l-4 2v-7z',
  grid: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
  list: 'M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01',
  settings: 'M10.4 5.3L10.7 2.5L13.3 2.5L13.6 5.3L15.6 6.1L17.8 4.4L19.6 6.2L17.9 8.4L18.7 10.4L21.5 10.7L21.5 13.3L18.7 13.6L17.9 15.6L19.6 17.8L17.8 19.6L15.6 17.9L13.6 18.7L13.3 21.5L10.7 21.5L10.4 18.7L8.4 17.9L6.2 19.6L4.4 17.8L6.1 15.6L5.3 13.6L2.5 13.3L2.5 10.7L5.3 10.4L6.1 8.4L4.4 6.2L6.2 4.4L8.4 6.1zM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
  alert: 'M12 8v5M12 16h.01M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z',
}

/** Decorative only: every use sits beside visible text or inside a labelled button. */
export function Icon({ name }: { name: keyof typeof PATHS }) {
  return <svg className="glyph" viewBox="0 0 24 24" aria-hidden="true"><path d={PATHS[name]} /></svg>
}
