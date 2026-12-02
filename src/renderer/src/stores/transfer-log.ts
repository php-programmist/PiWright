/** Док «Журнал передачи файлов» (референс PHPStorm File Transfer): записи приходят пушем из
 *  main (deploy:journal), хранятся в кольцевом буфере только за сеанс. Ошибка автозагрузки
 *  автоматически открывает док (вытесняет терминал и Историю Git). */
import { create } from 'zustand'
import type { DeployJournalEntry } from '../../../shared/ipc-contracts'
import { persistPanel } from './panels-prefs'
import { useTerminalStore } from './terminal'
import { useGitLogStore } from './gitlog'

export type TransferFilter = 'all' | 'errors' | 'success'

const MAX_ENTRIES = 1000

interface TransferLogState {
  /** Док видим; взаимоисключаем с терминалом и Историей Git. */
  open: boolean
  /** Высота дока, тянется за верхнюю границу. */
  height: number
  entries: DeployJournalEntry[]
  filter: TransferFilter
  addEntry: (entry: DeployJournalEntry) => void
  setFilter: (filter: TransferFilter) => void
  clear: () => void
  toggleOpen: () => void
  /** Открыть док, вытеснив остальные панели нижнего дока (авто-открытие по ошибке). */
  openDock: () => void
  setHeight: (height: number) => void
}

export const useTransferLogStore = create<TransferLogState>((set) => ({
  open: false,
  height: 300,
  entries: [],
  filter: 'all',

  addEntry: (entry) =>
    set((state) => {
      const entries = [...state.entries, entry]
      return {
        entries: entries.length > MAX_ENTRIES ? entries.slice(entries.length - MAX_ENTRIES) : entries,
        // Ошибка автозагрузки сама открывает док (задача «Журнал автоматической загрузки»).
        ...(entry.source === 'auto' && !entry.ok && !state.open ? { open: true } : {})
      }
    }),

  setFilter: (filter) => set({ filter }),
  clear: () => set({ entries: [] }),

  toggleOpen: () =>
    set((state) => {
      const open = !state.open
      if (open) {
        if (useTerminalStore.getState().open) {
          useTerminalStore.getState().toggleOpen()
          persistPanel('terminal', { open: false })
        }
        if (useGitLogStore.getState().open) {
          useGitLogStore.getState().toggleOpen()
          persistPanel('gitlog', { open: false })
        }
      }
      persistPanel('transferlog', { open })
      return { open }
    }),

  openDock: () => {
    if (useTerminalStore.getState().open) {
      useTerminalStore.getState().toggleOpen()
      persistPanel('terminal', { open: false })
    }
    if (useGitLogStore.getState().open) {
      useGitLogStore.getState().toggleOpen()
      persistPanel('gitlog', { open: false })
    }
    persistPanel('transferlog', { open: true })
    set({ open: true })
  },

  setHeight: (height) => set({ height: Math.min(Math.max(height, 120), window.innerHeight - 160) })
}))
