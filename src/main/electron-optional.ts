/** Guarded require of electron modules: the shared chunk (bootstrap → register → services)
 *  is also loaded by the headless server, which runs as pure node (packaged app:
 *  ELECTRON_RUN_AS_NODE, the asar has no node_modules/electron). A static import compiles
 *  to a top-level require and kills the whole chunk with MODULE_NOT_FOUND — so every
 *  electron-dependent module must resolve it lazily and treat null as "unavailable".
 *  In dev `node out/headless/index.js` the repo's node_modules/electron exports a string
 *  (binary path), so the result is non-null but has no API — same as undefined before. */

/* eslint-disable @typescript-eslint/no-require-imports */

export type ElectronModule = typeof import('electron')

export function optionalElectron(): ElectronModule | null {
  try {
    return require('electron') as ElectronModule
  } catch {
    return null
  }
}

export function optionalElectronUpdater(): typeof import('electron-updater').autoUpdater | null {
  try {
    return require('electron-updater').autoUpdater as typeof import('electron-updater').autoUpdater
  } catch {
    return null
  }
}
