/** Состояние правых панелей (git/files/terminal) переживает перезапуск: hydrate — один раз при
 *  загрузке настроек, persist — из компонентов (клик по кнопке панели, mouseup ресайза).
 *  Git и Files взаимоисключающие (фича 24): гонка двух параллельных setSettings перетирала
 *  merge (в файле оказывались обе панели открытыми) — запись сериализуется цепочкой,
 *  hydrate наводит эксклюзивность (обе открыты → остаётся git). */
import type { PanelName, PanelPrefs, Settings } from '../../../shared/ipc-contracts'
import { mergePanelPrefs } from '../../../shared/panel-prefs'
import { useSessionsStore } from './sessions'
import { useGitStore } from './git'
import { useFilesStore } from './files'
import { useTerminalStore } from './terminal'
import { useGitLogStore } from './gitlog'
import { useTransferLogStore } from './transfer-log'
import { useKanbanStore } from './kanban'
import { useDbStore } from './db'
import { useDeployStore } from './deploy'
import { useBrowserStore } from './browser'
import { useLeftRailStore } from './left-rail'
import { useGitLabStore } from './gitlab'

let persistChain: Promise<void> = Promise.resolve()

export function persistPanel(panel: PanelName, patch: PanelPrefs): void {
  persistChain = persistChain
    .then(async () => {
      const settings = useSessionsStore.getState().settings
      if (settings === null) return
      const saved = await window.piwright.setSettings(mergePanelPrefs(settings, panel, patch))
      useSessionsStore.getState().setSettings(saved)
    })
    .catch(() => {})
}

export function hydratePanels(settings: Settings): void {
  if (settings.leftRailPanel !== undefined) useLeftRailStore.setState({ active: settings.leftRailPanel })
  const { git, files, terminal, gitlog, transferlog, kanban, sessions, db, deploy, browser, gitlab } = settings.panels
  if (git !== undefined) useGitStore.setState({ ...(git.open !== undefined ? { open: git.open } : {}), ...(git.width !== undefined ? { width: git.width } : {}) })
  if (files !== undefined) useFilesStore.setState({ ...(files.open !== undefined ? { open: files.open } : {}), ...(files.width !== undefined ? { width: files.width } : {}) })
  if (terminal !== undefined)
    useTerminalStore.setState({
      ...(terminal.open !== undefined ? { open: terminal.open } : {}),
      ...(terminal.height !== undefined ? { height: terminal.height } : {})
    })
  if (gitlog !== undefined)
    useGitLogStore.setState({
      ...(gitlog.open !== undefined ? { open: gitlog.open } : {}),
      ...(gitlog.height !== undefined ? { height: gitlog.height } : {})
    })
  if (transferlog !== undefined)
    useTransferLogStore.setState({
      ...(transferlog.open !== undefined ? { open: transferlog.open } : {}),
      ...(transferlog.height !== undefined ? { height: transferlog.height } : {})
    })
  if (gitlab !== undefined)
    useGitLabStore.setState({
      ...(gitlab.open !== undefined ? { open: gitlab.open } : {}),
      ...(gitlab.width !== undefined ? { width: gitlab.width } : {})
    })
  if (kanban !== undefined)
    useKanbanStore.setState({
      ...(kanban.open !== undefined ? { open: kanban.open } : {}),
      ...(kanban.width !== undefined ? { width: kanban.width } : {})
    })
  if (db !== undefined)
    useDbStore.setState({
      ...(db.open !== undefined ? { open: db.open } : {}),
      ...(db.width !== undefined ? { width: db.width } : {})
    })
  if (deploy !== undefined)
    useDeployStore.setState({
      ...(deploy.open !== undefined ? { open: deploy.open } : {}),
      ...(deploy.width !== undefined ? { width: deploy.width } : {})
    })
  if (browser !== undefined)
    useBrowserStore.setState({
      ...(browser.open !== undefined ? { open: browser.open } : {}),
      ...(browser.width !== undefined ? { width: browser.width } : {}),
      ...(browser.devTools !== undefined ? { devToolsOpen: browser.devTools } : {}),
      ...(browser.devToolsHeight !== undefined ? { devToolsHeight: browser.devToolsHeight } : {})
    })
  if (sessions !== undefined)
    useSessionsStore.setState({
      ...(sessions.width !== undefined ? { sidebarWidth: sessions.width } : {}),
      ...(sessions.open !== undefined ? { sidebarCollapsed: !sessions.open } : {})
    })
  // Эксклюзивность git/files: обе открыты в сохранённых настройках → остаётся git.
  if ((git?.open ?? false) && (files?.open ?? false)) {
    useFilesStore.setState({ open: false })
    persistPanel('files', { open: false })
  }
  // Канбан делит правый рельс с git/files: git вытесняет канбан, канбан — files.
  if ((kanban?.open ?? false) && (git?.open ?? false)) {
    useKanbanStore.setState({ open: false })
    persistPanel('kanban', { open: false })
  } else if ((kanban?.open ?? false) && (files?.open ?? false)) {
    useFilesStore.setState({ open: false })
    persistPanel('files', { open: false })
  }
  // Эксклюзивность терминал/gitlog/transferlog: приоритет терминал > gitlog > transferlog.
  if ((transferlog?.open ?? false) && ((terminal?.open ?? false) || (gitlog?.open ?? false))) {
    useTransferLogStore.setState({ open: false })
    persistPanel('transferlog', { open: false })
  }
  if ((terminal?.open ?? false) && (gitlog?.open ?? false)) {
    useGitLogStore.setState({ open: false })
    persistPanel('gitlog', { open: false })
  }
  // DB делит правый рельс с git/files/kanban: сохранена открытой — вытесняет остальные.
  if (db?.open ?? false) {
    if (git?.open ?? false) {
      useGitStore.setState({ open: false })
      persistPanel('git', { open: false })
    }
    if (files?.open ?? false) {
      useFilesStore.setState({ open: false })
      persistPanel('files', { open: false })
    }
    if (kanban?.open ?? false) {
      useKanbanStore.setState({ open: false })
      persistPanel('kanban', { open: false })
    }
  }
  // Deploy тоже делит правый рельс: сохранена открытой — вытесняет остальные (включая DB).
  if (deploy?.open ?? false) {
    if (git?.open ?? false) {
      useGitStore.setState({ open: false })
      persistPanel('git', { open: false })
    }
    if (files?.open ?? false) {
      useFilesStore.setState({ open: false })
      persistPanel('files', { open: false })
    }
    if (kanban?.open ?? false) {
      useKanbanStore.setState({ open: false })
      persistPanel('kanban', { open: false })
    }
    if (db?.open ?? false) {
      useDbStore.setState({ open: false })
      persistPanel('db', { open: false })
    }
  }
  // Браузер — последний в цепочке правого рельса: сохранён открытой — вытесняет все остальные.
  if (browser?.open ?? false) {
    if (git?.open ?? false) {
      useGitStore.setState({ open: false })
      persistPanel('git', { open: false })
    }
    if (files?.open ?? false) {
      useFilesStore.setState({ open: false })
      persistPanel('files', { open: false })
    }
    if (kanban?.open ?? false) {
      useKanbanStore.setState({ open: false })
      persistPanel('kanban', { open: false })
    }
    if (db?.open ?? false) {
      useDbStore.setState({ open: false })
      persistPanel('db', { open: false })
    }
    if (deploy?.open ?? false) {
      useDeployStore.setState({ open: false })
      persistPanel('deploy', { open: false })
    }
  }
  // GitLab делит правый рельс с git/files/kanban/db/deploy/browser: сохранённый открытым,
  // но рядом открыта любая из них — закрывается gitlab (терминал/gitlog/transferlog не мешают).
  if ((gitlab?.open ?? false) && ((git?.open ?? false) || (files?.open ?? false) || (kanban?.open ?? false) || (db?.open ?? false) || (deploy?.open ?? false) || (browser?.open ?? false))) {
    useGitLabStore.setState({ open: false })
    persistPanel('gitlab', { open: false })
  }
}
