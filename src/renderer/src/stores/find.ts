/** Нижний док «поиск по файлам»: открытие по Ctrl+Shift+F и лупе, опции и хиты живут, пока док закрыт. */
import { create } from 'zustand'
import type { ContentSearchHit } from '../../../shared/ipc-contracts'
import { persistPanel } from './panels-prefs'
import { useGitLogStore } from './gitlog'
import { useTerminalStore } from './terminal'
import { useTransferLogStore } from './transfer-log'
import { useGitLabStore } from './gitlab'

interface FindState {
  open: boolean
  height: number
  focusNonce: number
  text: string
  matchCase: boolean
  wholeWord: boolean
  regex: boolean
  fileMask: string
  hits: ContentSearchHit[]
  loading: boolean
  error: string | null
  truncated: boolean
  show: () => void
  hide: () => void
  toggle: () => void
  setHeight: (height: number) => void
  setText: (text: string) => void
  setFileMask: (fileMask: string) => void
  toggleMatchCase: () => void
  toggleWholeWord: () => void
  toggleRegex: () => void
}

export const useFindStore = create<FindState>((set, get) => ({
  open: false,
  height: 260,
  focusNonce: 0,
  text: '',
  matchCase: false,
  wholeWord: false,
  regex: false,
  fileMask: '',
  hits: [],
  loading: false,
  error: null,
  truncated: false,
  show: () => {
    if (useTerminalStore.getState().open) {
      useTerminalStore.getState().toggleOpen()
      persistPanel('terminal', { open: false })
    }
    if (useGitLogStore.getState().open) {
      useGitLogStore.getState().toggleOpen()
      persistPanel('gitlog', { open: false })
    }
    if (useTransferLogStore.getState().open) {
      useTransferLogStore.getState().toggleOpen()
      persistPanel('transferlog', { open: false })
    }
    if (useGitLabStore.getState().open) {
      useGitLabStore.getState().toggleOpen()
      persistPanel('gitlab', { open: false })
    }
    set({ open: true, focusNonce: get().focusNonce + 1 })
  },
  hide: () => set({ open: false }),
  toggle: () => {
    if (get().open) set({ open: false })
    else get().show()
  },
  setHeight: (height) => set({ height: Math.min(Math.max(height, 120), window.innerHeight - 160) }),
  setText: (text) => set({ text }),
  setFileMask: (fileMask) => set({ fileMask }),
  toggleMatchCase: () => set((state) => ({ matchCase: !state.matchCase })),
  toggleWholeWord: () => set((state) => ({ wholeWord: !state.wholeWord })),
  toggleRegex: () => set((state) => ({ regex: !state.regex }))
}))
