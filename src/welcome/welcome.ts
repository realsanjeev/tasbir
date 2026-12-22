import { openShortcutSettings } from '../shared/shortcuts'

document.getElementById('close')?.addEventListener('click', () => window.close())
document.getElementById('shortcuts')?.addEventListener('click', openShortcutSettings)
