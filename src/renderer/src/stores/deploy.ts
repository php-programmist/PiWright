/** Состояние панели «Внешний хост» (правый рельс): деплой-цели проекта
 *  (settings.projectDeployTargets[projectKey]); смена проекта перезагружает список. */
import { create } from 'zustand'
import type { DeployMapping, DeployTargetEntry } from '../../../shared/ipc-contracts'
import { useSessionsStore } from './sessions'

/** Состояние одного каталога дерева внешнего хоста. */
export interface RemoteDirState {
  entries: { name: string; isDir: boolean }[]
  loading: boolean
  error: string | null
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
  if (changed) useDeployStore.setState({ tree, expanded })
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
  toggleDir: (target: DeployTargetEntry, dir: string) => Promise<void>
  reloadDir: (target: DeployTargetEntry, dir: string) => Promise<void>
  renameEntry: (target: DeployTargetEntry, from: string, to: string) => Promise<boolean>
  deleteEntry: (target: DeployTargetEntry, path: string) => Promise<boolean>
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
