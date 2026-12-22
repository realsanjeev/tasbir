/** Open the browser's page for changing extension shortcuts. Firefox has an API for it; Chrome has an address. */
export function openShortcutSettings(): void {
  const commands = chrome.commands as typeof chrome.commands & { openShortcutSettings?: () => Promise<void> }
  void (commands.openShortcutSettings?.() ?? chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }))
}
