/** Состояние панели «Внешний хост» (правый рельс): деплой-цели проекта
 *  (settings.projectDeployTargets[projectKey]); смена проекта перезагружает список. */
import { create } from 'zustand'
import type { DeployMapping, DeployTargetEntry, ProjectEntry } from '../../../shared/ipc-contracts'
import { useSessionsStore } from './sessions'

/** Состояние одного каталога дерева внешнего хоста. */
export interface RemoteDirState {
  entries: { name: string; isDir: boolean }[]
  loading: boolean
  error: string | null
}

/** Содержимое удалённого файла, открытого в редакторе (кэш на время жизни вкладки). */
export interface RemoteFileState {
  content: string
  loading: boolean
  error: string | null
}

/** Буфер Cut/Copy дерева внешнего хоста (вставка только в тот же таргет). */
export interface DeployClipboard {
  targetId: string
  path: string
  mode: 'cut' | 'copy'
}

export function remoteFileKey(targetId: string, path: string): string {
  return `${targetId}\u0000${path}`
}

/** Корень дерева цели: маппинг с local='' (весь проект), иначе самый короткий local. */
export function defaultRoot(mappings: DeployMapping[]): string | null {
  if (mappings.length === 0) return null
  const whole = mappings.find((m) => m.local === '')
  if (whole !== undefined) return whole.remote
  return mappings.reduce((best, m) => (m.local.length < best.local.length ? m : best)).remote
}

function parentOf(path: string): string {
  const idx = path.lastIndexOf('/')
  return idx <= 0 ? '/' : path.slice(0, idx)
}

/** Дерево/раскрытость удалённых целей, которых больше нет. */
function pruneTree(targets: DeployTargetEntry[]): void {
  const alive = new Set(targets.map((t) => t.id))
  const state = useDeployStore.getState()
  const tree = { ...state.tree }
  const expanded = { ...state.expanded }
  const openTargets = { ...state.openTargets }
  let changed = false
  for (const id of Object.keys(tree)) {
    if (!alive.has(id)) {
      delete tree[id]
      changed = true
    }
  }
  for (const id of Object.keys(expanded)) {
    if (!alive.has(id)) {
      delete expanded[id]
      changed = true
    }
  }
  for (const id of Object.keys(openTargets)) {
    if (!alive.has(id)) {
      delete openTargets[id]
      changed = true
    }
  }
  const remoteFiles = { ...state.remoteFiles }
  for (const key of Object.keys(remoteFiles)) {
    if (!alive.has(key.split('\u0000')[0] ?? '')) {
      delete remoteFiles[key]
      changed = true
    }
  }
  if (changed) useDeployStore.setState({ tree, expanded, openTargets, remoteFiles })
}

interface DeployState {
  /** Панель видима (кнопка в вертикальной панели справа). */
  open: boolean
  /** Ширина панели, тянется за левую границу. */
  width: number
  /** Ключ проекта, для которого загружен список целей (null — ещё не грузили). */
  targetsProjectKey: string | null
  targets: DeployTargetEntry[]
  targetsLoaded: boolean
  targetsLoading: boolean
  error: string | null
  /** Кнопка «+» панели просит открыть форму новой цели во вкладке deploy-settings. */
  addEditorPending: string | null
  requestAddEditor: (projectKey: string) => void
  clearAddEditor: (projectKey: string) => void
  /** Результат «Проверить» из контекстного меню панели (в памяти). */
  panelTests: Record<string, { running: boolean; ok: boolean; text: string }>
  setPanelTest: (targetId: string, result?: { running: boolean; ok: boolean; text: string }) => void
  /** Выбранный корень дерева (remote-путь маппинга) per target. */
  roots: Record<string, string>
  setRoot: (target: DeployTargetEntry, remote: string) => void
  /** Дерево файлов: targetId → абсолютный remote-путь каталога → список. */
  tree: Record<string, Record<string, RemoteDirState>>
  expanded: Record<string, Record<string, boolean>>
  /** Раскрытая цель (шеврон уровня подключения) — переживает переключение панелей. */
  openTargets: Record<string, boolean>
  setTargetOpen: (targetId: string, open: boolean) => void
  /** Содержимое открытых удалённых файлов: targetId\0path → состояние. */
  remoteFiles: Record<string, RemoteFileState>
  /** Буфер Cut/Copy (вставка только в тот же таргет). */
  clipboard: DeployClipboard | null
  setClipboard: (clip: DeployClipboard | null) => void
  openRemoteFile: (target: DeployTargetEntry, path: string) => Promise<void>
  saveRemoteFile: (target: DeployTargetEntry, path: string, value: string) => Promise<boolean>
  closeRemoteFile: (targetId: string, path: string) => void
  toggleDir: (target: DeployTargetEntry, dir: string) => Promise<void>
  reloadDir: (target: DeployTargetEntry, dir: string) => Promise<void>
  renameEntry: (target: DeployTargetEntry, from: string, to: string) => Promise<boolean>
  deleteEntry: (target: DeployTargetEntry, path: string) => Promise<boolean>
  uploadHere: (project: ProjectEntry, target: DeployTargetEntry, remotePath: string) => Promise<boolean>
  downloadHere: (project: ProjectEntry, target: DeployTargetEntry, remotePath: string) => Promise<boolean>
  chmodEntry: (target: DeployTargetEntry, path: string, mode: number) => Promise<boolean>
  pasteEntry: (target: DeployTargetEntry, dirPath: string) => Promise<boolean>
  /** Загрузить цели проекта (повторный вызов с тем же ключом — no-op). */
  load: (projectKey: string) => Promise<void>
  /** Перечитать цели проекта. */
  refresh: (projectKey: string) => Promise<void>
  setError: (error: string | null) => void
  toggleOpen: () => void
  setWidth: (width: number) => void
}

export const useDeployStore = create<DeployState>((set, get) => ({
  open: false,
  width: 340,
  targetsProjectKey: null,
  targets: [],
  targetsLoaded: false,
  targetsLoading: false,
  error: null,

  addEditorPending: null,
  requestAddEditor: (projectKey) => set({ addEditorPending: projectKey }),
  clearAddEditor: (projectKey) => set((s) => (s.addEditorPending === projectKey ? { addEditorPending: null } : {})),

  panelTests: {},
  setPanelTest: (targetId, result) =>
    set((state) => {
      const panelTests = { ...state.panelTests }
      if (result === undefined) delete panelTests[targetId]
      else panelTests[targetId] = result
      return { panelTests }
    }),

  roots: {},
  setRoot: (target, remote) => {
    set((state) => ({
      roots: { ...state.roots, [target.id]: remote },
      tree: { ...state.tree, [target.id]: {} },
      expanded: { ...state.expanded, [target.id]: { [remote]: true } }
    }))
    void get().reloadDir(target, remote)
  },

  tree: {},
  expanded: {},
  openTargets: {},
  setTargetOpen: (targetId, open) =>
    set((state) => ({ openTargets: { ...state.openTargets, [targetId]: open } })),
  remoteFiles: {},

  clipboard: null,
  setClipboard: (clip) => set({ clipboard: clip }),

  openRemoteFile: async (target, path) => {
    const key = remoteFileKey(target.id, path)
    if (get().remoteFiles[key] !== undefined) return
    set((state) => ({ remoteFiles: { ...state.remoteFiles, [key]: { content: '', loading: true, error: null } } }))
    try {
      const result = await window.piwright.deployReadFile(target, path)
      set((state) => ({
        remoteFiles: {
          ...state.remoteFiles,
          [key]: result.ok
            ? { content: result.content, loading: false, error: null }
            : { content: '', loading: false, error: result.error ?? 'Failed to read file' }
        }
      }))
    } catch (err) {
      set((state) => ({
        remoteFiles: { ...state.remoteFiles, [key]: { content: '', loading: false, error: err instanceof Error ? err.message : String(err) } }
      }))
    }
  },

  saveRemoteFile: async (target, path, value) => {
    const result = await window.piwright.deployWriteFile(target, path, value)
    if (!result.ok) return false
    const key = remoteFileKey(target.id, path)
    set((state) => {
      const current = state.remoteFiles[key]
      if (current === undefined) return state
      return { remoteFiles: { ...state.remoteFiles, [key]: { ...current, content: value } } }
    })
    return true
  },

  closeRemoteFile: (targetId, path) => {
    const key = remoteFileKey(targetId, path)
    set((state) => {
      if (state.remoteFiles[key] === undefined) return state
      const remoteFiles = { ...state.remoteFiles }
      delete remoteFiles[key]
      return { remoteFiles }
    })
  },

  toggleDir: async (target, dir) => {
    const isOpen = get().expanded[target.id]?.[dir] === true
    set((state) => ({
      expanded: { ...state.expanded, [target.id]: { ...state.expanded[target.id], [dir]: !isOpen } }
    }))
    if (isOpen) return
    await get().reloadDir(target, dir)
  },
  reloadDir: async (target, dir) => {
    const setDir = (patch: Partial<RemoteDirState>): void =>
      set((state) => {
        const prev = state.tree[target.id]?.[dir] ?? { entries: [], loading: false, error: null }
        return { tree: { ...state.tree, [target.id]: { ...state.tree[target.id], [dir]: { ...prev, ...patch } } } }
      })
    setDir({ loading: true, error: null })
    try {
      const result = await window.piwright.deployListDir(target, dir)
      if (result.ok) setDir({ entries: result.entries, loading: false })
      else setDir({ loading: false, error: result.error ?? 'Failed to list directory' })
    } catch (err) {
      setDir({ loading: false, error: err instanceof Error ? err.message : String(err) })
    }
  },
  renameEntry: async (target, from, to) => {
    const result = await window.piwright.deployRename(target, from, to)
    if (!result.ok) return false
    set((state) => {
      const dirs = { ...(state.tree[target.id] ?? {}) }
      const expanded = { ...(state.expanded[target.id] ?? {}) }
      // Поддерево переименованного каталога перечитывается по новому пути.
      for (const key of Object.keys(dirs)) {
        if (key === from || key.startsWith(`${from}/`)) delete dirs[key]
        if (key === from || key.startsWith(`${from}/`)) delete expanded[key]
      }
      return { tree: { ...state.tree, [target.id]: dirs }, expanded: { ...state.expanded, [target.id]: expanded } }
    })
    await get().reloadDir(target, parentOf(from))
    if (parentOf(to) !== parentOf(from)) await get().reloadDir(target, parentOf(to))
    return true
  },
  deleteEntry: async (target, path) => {
    const result = await window.piwright.deployDelete(target, path)
    if (!result.ok) return false
    set((state) => {
      const dirs = { ...(state.tree[target.id] ?? {}) }
      const expanded = { ...(state.expanded[target.id] ?? {}) }
      for (const key of Object.keys(dirs)) {
        if (key === path || key.startsWith(`${path}/`)) delete dirs[key]
        if (key === path || key.startsWith(`${path}/`)) delete expanded[key]
      }
      return { tree: { ...state.tree, [target.id]: dirs }, expanded: { ...state.expanded, [target.id]: expanded } }
    })
    await get().reloadDir(target, parentOf(path))
    return true
  },

  uploadHere: async (project, target, remotePath) => {
    const result = await window.piwright.deployUploadHere(project, target, remotePath)
    if (!result.ok) {
      get().setError(result.error ?? 'Upload failed')
      return false
    }
    await get().reloadDir(target, remotePath)
    return true
  },

  downloadHere: async (project, target, remotePath) => {
    const result = await window.piwright.deployDownloadHere(project, target, remotePath)
    if (!result.ok) {
      get().setError(result.error ?? 'Download failed')
      return false
    }
    return true
  },

  chmodEntry: async (target, path, mode) => {
    const result = await window.piwright.deployChmod(target, path, mode)
    if (!result.ok) {
      get().setError(result.error ?? 'Failed to change permissions')
      return false
    }
    return true
  },

  pasteEntry: async (target, dirPath) => {
    const clip = get().clipboard
    if (clip === null || clip.targetId !== target.id) return false
    const name = clip.path.slice(clip.path.lastIndexOf('/') + 1)
    const to = dirPath === '/' ? `/${name}` : `${dirPath}/${name}`
    if (to === clip.path) return false
    if (clip.mode === 'cut') {
      const ok = await get().renameEntry(target, clip.path, to)
      if (ok) set({ clipboard: null })
      return ok
    }
    const result = await window.piwright.deployCopy(target, clip.path, to)
    if (!result.ok) {
      get().setError(result.error ?? 'Paste failed')
      return false
    }
    await get().reloadDir(target, dirPath)
    return true
  },

  load: async (projectKey) => {
    if (get().targetsProjectKey === projectKey && (get().targetsLoaded || get().targetsLoading)) return
    set({ targetsLoading: true })
    const settings = useSessionsStore.getState().settings
    set({
      targetsLoading: false,
      targetsProjectKey: projectKey,
      targetsLoaded: true,
      targets: settings?.projectDeployTargets[projectKey] ?? []
    })
    pruneTree(get().targets)
  },

  refresh: async (projectKey) => {
    const settings = useSessionsStore.getState().settings
    set({
      targetsProjectKey: projectKey,
      targets: settings?.projectDeployTargets[projectKey] ?? []
    })
    pruneTree(get().targets)
  },

  setError: (error) => set({ error }),
  toggleOpen: () => set((state) => ({ open: !state.open })),
  setWidth: (width) => set({ width: Math.min(Math.max(width, 280), window.innerWidth - 560) })
}))
