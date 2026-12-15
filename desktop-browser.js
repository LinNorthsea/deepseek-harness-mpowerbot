'use strict'
const { ipcMain, session } = require('electron')
const { DesktopBrowserGuests } = require('./vendor/deepseek-desktop/browser-guests.js')
const ipc = require('./desktop-browser-ipc.js')

/** Install official browser ownership and keyboard routing for the current local dsh runtime. */
function createDesktopBrowser({
  getWindow,
  getUrl,
  runtimeDir,
  userData,
  updateMenu,
  configureSession = async () => {},
  resolvePartition = null,
  onGuestAttached = null,
}) {
  ipc.configure(getWindow, getUrl)
  require('./desktop-browser-runtime.js').configure(runtimeDir)
  const { installDesktopShortcuts } = require('./vendor/deepseek-desktop/keyboard.js')
  const platform = process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux'
  const shortcuts = installDesktopShortcuts(() => getWindow() || undefined, userData, platform, updateMenu,
    () => ({ revision: 0, blocked: false }))
  const guests = new DesktopBrowserGuests(getUrl)
  const configured = new Map()
  ipcMain.handle(ipc.DESKTOP_IPC.browserAcquire, async (event, workspace) => {
    ipc.assertDesktopSender(event)
    if (
      typeof resolvePartition === 'function' &&
      typeof workspace === 'string' &&
      workspace.length > 0 &&
      workspace.length <= 4096 &&
      !guests.partitions.has(workspace)
    ) {
      const customPartition = resolvePartition(workspace)
      if (typeof customPartition === 'string' && customPartition.length > 0) {
        guests.configureSession(session.fromPartition(customPartition))
        guests.partitions.set(workspace, customPartition)
      }
    }
    const reservation = guests.acquire(event.sender, workspace)
    if (!configured.has(reservation.partition)) configured.set(reservation.partition,
      Promise.resolve().then(() => configureSession(session.fromPartition(reservation.partition), reservation.partition)))
    try {
      await configured.get(reservation.partition)
      ipc.assertDesktopSender(event)
      return reservation
    } catch (error) {
      await guests.release(event.sender, reservation.lease)
      throw error
    }
  })
  ipcMain.handle(ipc.DESKTOP_IPC.browserRelease, (event, lease) => {
    ipc.assertDesktopSender(event)
    return guests.release(event.sender, lease)
  })
  return {
    shortcuts,
    attach(window) {
      guests.bind(window, (guest, lease) => {
        const releaseShortcut = shortcuts.attachGuest(window, guest, lease)
        const leaseInfo = guests.leases.get(lease)
        const releaseHook = typeof onGuestAttached === 'function'
          ? onGuestAttached(lease, guest, { partition: leaseInfo ? leaseInfo.partition : '' })
          : null
        return () => {
          try { if (typeof releaseHook === 'function') releaseHook() } catch { /* ignore */ }
          releaseShortcut?.()
        }
      })
      shortcuts.attach(window)
    },
    dispose() {
      shortcuts.dispose()
      ipcMain.removeHandler(ipc.DESKTOP_IPC.browserAcquire)
      ipcMain.removeHandler(ipc.DESKTOP_IPC.browserRelease)
    },
  }
}
module.exports = { createDesktopBrowser }
