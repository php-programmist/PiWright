import { create } from 'zustand'

/** Активная панель левой панели инструментов: проекты или сессии по статусам;
 *  null — обе закрыты. Взаимоисключающие: открытие одной закрывает другую. */
export type LeftRailPanel = 'projects' | 'status'

interface LeftRailState {
  active: LeftRailPanel | null
  setActive: (panel: LeftRailPanel | null) => void
}

export const useLeftRailStore = create<LeftRailState>((set) => ({
  active: 'projects',
  setActive: (active) => set({ active })
}))
