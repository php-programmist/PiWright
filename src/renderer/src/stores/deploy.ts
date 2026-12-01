/** Состояние панели «Внешний хост» (правый рельс): деплой-цели проекта
 *  (settings.projectDeployTargets[projectKey]); смена проекта перезагружает список. */
import { create } from 'zustand'
import type { DeployTargetEntry } from '../../../shared/ipc-contracts'
import { useSessionsStore } from './sessions'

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
  },

  refresh: async (projectKey) => {
    const settings = useSessionsStore.getState().settings
    set({
      targetsProjectKey: projectKey,
      targets: settings?.projectDeployTargets[projectKey] ?? []
    })
  },

  setError: (error) => set({ error }),
  toggleOpen: () => set((state) => ({ open: !state.open })),
  setWidth: (width) => set({ width: Math.min(Math.max(width, 280), window.innerWidth - 560) })
}))
