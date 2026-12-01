/** Состояние вкладок сравнения с внешним хостом (deploy-sync): фаза (сканирование/готово/
 *  применение/готово/ошибка), строки сравнения, выбранные операции по строкам. Живёт в сторе,
 *  чтобы вкладка переживала переключение; сама вкладка не персистится. */
import { create } from 'zustand'
import type { DeployCompareRow, DeploySyncOp, DeployTargetEntry, ProjectEntry } from '../../../shared/ipc-contracts'
import { useSessionsStore } from './sessions'
import { playNotificationSound } from '../lib/sounds'

export type DeploySyncPhase = 'scanning' | 'ready' | 'applying' | 'done' | 'error'

export interface DeploySyncTabState {
  phase: DeploySyncPhase
  error: string | null
  rootRel: string
  remoteRoot: string
  rows: DeployCompareRow[]
  /** Выбранная операция по path строки. */
  ops: Record<string, DeploySyncOp>
  selected: string | null
}

/** Порядок цикла операции кликом/пробелом — по статусу строки. */
const OP_CYCLE: Record<DeployCompareRow['status'], DeploySyncOp[]> = {
  'local-only': ['none', 'upload', 'delete-local'],
  'remote-only': ['none', 'download', 'delete-remote'],
  differ: ['upload', 'download', 'none']
}

export function nextOp(row: DeployCompareRow, current: DeploySyncOp | undefined): DeploySyncOp {
  const cycle = OP_CYCLE[row.status]
  const index = current !== undefined ? cycle.indexOf(current) : -1
  return cycle[(index + 1) % cycle.length]
}

interface DeploySyncStore {
  byTab: Record<string, DeploySyncTabState>
  /** Запустить сравнение для вкладки (tabId — ключ состояния). */
  start(project: ProjectEntry, target: DeployTargetEntry, relPath: string, tabId: string): Promise<void>
  /** Повторить сравнение, сохранив выбранные операции по совпадающим путям. */
  refresh(project: ProjectEntry, target: DeployTargetEntry, tabId: string): Promise<void>
  setOp(tabId: string, row: DeployCompareRow, op: DeploySyncOp): void
  cycleOp(tabId: string, row: DeployCompareRow): void
  select(tabId: string, path: string | null): void
  /** Применить выбранные операции, затем пересравнить. */
  apply(project: ProjectEntry, target: DeployTargetEntry, tabId: string): Promise<void>
  reset(tabId: string): void
}

function sound(tabId: string, kind: 'await' | 'completion'): void {
  playNotificationSound(`deploy-sync:${tabId}`, kind, useSessionsStore.getState().settings?.notifications.sounds, false)
}

function defaultOps(rows: DeployCompareRow[]): Record<string, DeploySyncOp> {
  const ops: Record<string, DeploySyncOp> = {}
  for (const row of rows) {
    ops[row.path] = row.status === 'remote-only' ? 'none' : 'upload'
  }
  return ops
}

export const useDeploySyncStore = create<DeploySyncStore>((set, get) => ({
  byTab: {},

  start: async (project, target, relPath, tabId) => {
    set((s) => ({
      byTab: {
        ...s.byTab,
        [tabId]: { phase: 'scanning', error: null, rootRel: relPath, remoteRoot: '', rows: [], ops: {}, selected: null }
      }
    }))
    const result = await window.piwright.deployCompare(project, target, relPath)
    if (!result.ok) {
      set((s) => ({
        byTab: { ...s.byTab, [tabId]: { ...s.byTab[tabId], phase: 'error', error: result.error } }
      }))
      return
    }
    const ops = defaultOps(result.rows)
    const phase: DeploySyncPhase = result.rows.length === 0 ? 'done' : 'ready'
    set((s) => ({
      byTab: {
        ...s.byTab,
        [tabId]: { phase, error: null, rootRel: result.rootRel, remoteRoot: result.remoteRoot, rows: result.rows, ops, selected: result.rows[0]?.path ?? null }
      }
    }))
    sound(tabId, phase === 'done' ? 'completion' : 'await')
  },

  refresh: async (project, target, tabId) => {
    const state = get().byTab[tabId]
    if (state === undefined) return
    await get().start(project, target, state.rootRel, tabId)
  },

  setOp: (tabId, row, op) => {
    set((s) => {
      const state = s.byTab[tabId]
      if (state === undefined) return s
      return { byTab: { ...s.byTab, [tabId]: { ...state, ops: { ...state.ops, [row.path]: op } } } }
    })
  },

  cycleOp: (tabId, row) => {
    const state = get().byTab[tabId]
    if (state === undefined) return
    get().setOp(tabId, row, nextOp(row, state.ops[row.path]))
  },

  select: (tabId, path) => {
    set((s) => {
      const state = s.byTab[tabId]
      if (state === undefined) return s
      return { byTab: { ...s.byTab, [tabId]: { ...state, selected: path } } }
    })
  },

  apply: async (project, target, tabId) => {
    const state = get().byTab[tabId]
    if (state === undefined || state.phase !== 'ready') return
    const items = state.rows
      .map((row) => ({ path: row.path, op: state.ops[row.path] ?? 'none' }))
      .filter((item) => item.op !== 'none')
    if (items.length === 0) return
    set((s) => ({ byTab: { ...s.byTab, [tabId]: { ...s.byTab[tabId], phase: 'applying', error: null } } }))
    const result = await window.piwright.deploySyncApply(project, target, state.rootRel, items)
    if (!result.ok && result.failures.length === 0) {
      set((s) => ({ byTab: { ...s.byTab, [tabId]: { ...s.byTab[tabId], phase: 'error', error: result.error } } }))
      return
    }
    await get().refresh(project, target, tabId)
    const next = get().byTab[tabId]
    if (next === undefined) return
    if (result.failures.length > 0) {
      set((s) => ({ byTab: { ...s.byTab, [tabId]: { ...next, error: result.failures.join('\n') } } }))
    }
  },

  reset: (tabId) => {
    set((s) => {
      const byTab = { ...s.byTab }
      delete byTab[tabId]
      return { byTab }
    })
  }
}))
