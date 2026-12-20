import { create } from 'zustand'
import { advancedProjectKey } from '../../../shared/advanced'
import type { KanbanThemeImportResult, ProjectEntry } from '../../../shared/ipc-contracts'
import type { KanbanTheme } from '../../../shared/kanban-theme'

/** Пользовательские темы канбана (дефолтные — в коде, shared/kanban-theme.ts).
 *  Глобальный каталог — в custom; каталоги проектов — в projectCustom по advancedProjectKey. */
interface KanbanThemeState {
  custom: KanbanTheme[]
  loaded: boolean
  loading: boolean
  error: string | null
  projectCustom: Record<string, KanbanTheme[]>
  projectLoaded: Record<string, boolean>
  projectLoading: Record<string, boolean>
  load: () => Promise<void>
  loadProject: (project: ProjectEntry) => Promise<void>
  importThemes: (project?: ProjectEntry) => Promise<KanbanThemeImportResult | null>
  exportTheme: (id: string, project?: ProjectEntry) => Promise<string | null>
  remove: (id: string, project?: ProjectEntry) => Promise<void>
}

export const useKanbanThemeStore = create<KanbanThemeState>((set, get) => ({
  custom: [],
  loaded: false,
  loading: false,
  error: null,
  projectCustom: {},
  projectLoaded: {},
  projectLoading: {},

  load: async () => {
    if (get().loading) return
    set({ loading: true })
    const result = await window.piwright.kanbanThemeList()
    set({ loading: false, loaded: true, custom: result.ok ? result.themes : get().custom, error: result.error })
  },

  loadProject: async (project) => {
    const key = advancedProjectKey(project)
    if (get().projectLoading[key]) return
    set({ projectLoading: { ...get().projectLoading, [key]: true } })
    const result = await window.piwright.kanbanThemeList(project)
    set({
      projectLoading: { ...get().projectLoading, [key]: false },
      projectLoaded: { ...get().projectLoaded, [key]: true },
      projectCustom: { ...get().projectCustom, [key]: result.ok ? result.themes : get().projectCustom[key] ?? [] },
      error: result.error
    })
  },

  importThemes: async (project) => {
    const result = await window.piwright.kanbanThemeImport(project)
    if (result.ok) {
      if (project === undefined) set({ custom: result.themes, error: null })
      else set({ projectCustom: { ...get().projectCustom, [advancedProjectKey(project)]: result.themes }, error: null })
    } else set({ error: result.error })
    return result
  },

  exportTheme: async (id, project) => {
    const result = await window.piwright.kanbanThemeExport(id, project)
    set({ error: result.error })
    return result.ok ? result.path : null
  },

  remove: async (id, project) => {
    const result = await window.piwright.kanbanThemeDelete(id, project)
    if (result.ok) {
      if (project === undefined) set({ custom: result.themes, error: null })
      else set({ projectCustom: { ...get().projectCustom, [advancedProjectKey(project)]: result.themes }, error: null })
    } else set({ error: result.error })
  }
}))