/** Состояние панели браузера (правый рельс): видимость и ширина; переживает перезапуск
 *  через settings.panels.browser (hydrate в panels-prefs.ts). Табы и их события приходят
 *  push-каналом browser:event — стор табов появится вместе с UI панели (план браузера). */
import { create } from 'zustand'

interface BrowserState {
  /** Панель видима (кнопка в вертикальной панели справа, только при browserEnabled). */
  open: boolean
  /** Ширина панели, тянется за левую границу. */
  width: number
  toggleOpen: () => void
  setWidth: (width: number) => void
}

export const useBrowserStore = create<BrowserState>((set) => ({
  open: false,
  width: 420,
  toggleOpen: () => set((state) => ({ open: !state.open })),
  setWidth: (width) => set({ width: Math.min(Math.max(width, 280), window.innerWidth - 560) })
}))
