/** Меню приложения: File → Настройки + Exit, дальше Edit/View/Window.
 *  На Windows и Linux строка скрыта — пункты остаются ради ускорителей. Пересобирается при смене языка. */
import { BrowserWindow, Menu } from 'electron'
import type { MenuItemConstructorOptions } from 'electron'
import { APP_MENU_SETTINGS_CHANNEL, APP_MENU_STATS_CHANNEL, APP_MENU_BROWSER_ZOOM_CHANNEL, APP_MENU_BROWSER_DEVTOOLS_CHANNEL } from '../shared/ipc-contracts'
import type { BrowserZoomAction, UiLanguage } from '../shared/ipc-contracts'
import type { EventBroadcaster } from './ipc/events'

const LABELS: Record<UiLanguage, { file: string; settings: string; statistics: string; exit: string; view: string; zoomIn: string; zoomOut: string; zoomReset: string; browserDevTools: string }> = {
  en: {
    file: 'File',
    settings: 'Settings',
    statistics: 'Statistics',
    exit: 'Exit',
    view: 'View',
    zoomIn: 'Zoom In (browser tab)',
    zoomOut: 'Zoom Out (browser tab)',
    zoomReset: 'Reset Zoom (browser tab)',
    browserDevTools: 'Toggle Browser DevTools'
  },
  ru: {
    file: 'Файл',
    settings: 'Настройки',
    statistics: 'Статистика',
    exit: 'Выход',
    view: 'Вид',
    zoomIn: 'Приблизить (вкладка браузера)',
    zoomOut: 'Отдалить (вкладка браузера)',
    zoomReset: 'Сбросить масштаб (вкладка браузера)',
    browserDevTools: 'DevTools браузера'
  }
}

export function installAppMenu(getLang: () => UiLanguage, events: EventBroadcaster): () => void {
  const build = (): void => {
    const l = LABELS[getLang()]
    const isMac = process.platform === 'darwin'
    const fileSubmenu: MenuItemConstructorOptions[] = [
      {
        label: l.settings,
        accelerator: 'CmdOrCtrl+,',
        click: () => events.emit(APP_MENU_SETTINGS_CHANNEL)
      },
      {
        label: l.statistics,
        accelerator: 'CmdOrCtrl+Shift+S',
        click: () => events.emit(APP_MENU_STATS_CHANNEL)
      }
    ]
    if (!isMac) {
      fileSubmenu.push({ type: 'separator' }, { role: 'quit', label: l.exit })
    }
    const zoom = (action: BrowserZoomAction): void => events.emit(APP_MENU_BROWSER_ZOOM_CHANNEL, action)
    // Роль viewMenu не используется: её встроенные zoomIn/zoomOut/resetZoom масштабируют
    // окно приложения и перехватывают Ctrl+/-/0 раньше браузерных вкладок.
    const viewSubmenu: MenuItemConstructorOptions[] = [
      { role: 'reload' },
      { role: 'forceReload' },
      { type: 'separator' },
      { label: l.zoomIn, accelerator: 'CmdOrCtrl+Plus', click: () => zoom('in') },
      { label: l.zoomOut, accelerator: 'CmdOrCtrl+-', click: () => zoom('out') },
      { label: l.zoomReset, accelerator: 'CmdOrCtrl+0', click: () => zoom('reset') },
      { type: 'separator' },
      { label: l.browserDevTools, accelerator: 'CmdOrCtrl+Shift+I', click: () => events.emit(APP_MENU_BROWSER_DEVTOOLS_CHANNEL) }
    ]
    const template: MenuItemConstructorOptions[] = [
      ...(isMac ? [{ role: 'appMenu' as const }] : []),
      { label: l.file, submenu: fileSubmenu },
      { role: 'editMenu' },
      { label: l.view, submenu: viewSubmenu },
      { role: 'windowMenu' }
    ]
    Menu.setApplicationMenu(Menu.buildFromTemplate(template))
    concealAppMenuBar()
  }
  build()
  return build
}

/** autoHideMenuBar lets a lone Alt show the bar. Keep it false so accelerators stay and the bar does not. */
export function concealAppMenuBar(): void {
  if (process.platform === 'darwin') return
  for (const win of BrowserWindow.getAllWindows()) {
    win.autoHideMenuBar = false
    win.setMenuBarVisibility(false)
  }
}
