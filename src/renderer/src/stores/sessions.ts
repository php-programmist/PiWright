import { create } from 'zustand'
import type { ProjectEntry, SessionSummary, SessionDot, Settings } from '../../../shared/ipc-contracts'
import { normalizeDir } from '../../../shared/worktree'
import { useChatStore } from './chat'
import { mruAlive, parentTabKey, tabId, useTabsStore } from './tabs'

/** Активная сессия панели: статус с main + флаг открытой вкладки. */
export interface SessionRow {
  hostId: string
  project: ProjectEntry
  title: string
  dot: SessionDot
  state: string
  /** pi session id после хендшейка — по нему активная сессия скрывается из истории. */
  sessionId: string | null
  /** Файл сессии (backend-путь) — по нему ищутся сессии субагентов. */
  sessionFile: string | null
  /** Telegram-уведомления сессии (иконка в шапке чата, флаг в RemoteBridge). */
  telegram: boolean
  /** Сессия расшарена на телефон глобусом (RemoteBridge, в памяти). */
  shared: boolean
  /** Фоновая сессия: вкладка закрыта крестиком при идущем ходе, агент работает — строка
   *  остаётся в панели с живым индикатором и play-иконкой аттача. */
  background: boolean
}

/** Проект панели: строка + его история (подгружается лениво — при первом переключении/раскрытии). */
export interface ProjectRow {
  project: ProjectEntry
  history: SessionSummary[]
  historyLoading: boolean
  /** История уже загружалась (в т.ч. пустой результат) — повторный ensureHistory не дёргает диск. */
  historyLoaded: boolean
  /** Full catalog is in history. A short preview is complete too: nothing left to fetch. */
  historyComplete: boolean
  /** Preview filled the requested limit, so older sessions may exist. */
  historyTruncated: boolean
  /** In-flight mode. A parallel refresh must not downgrade full to preview. */
  historyFetch: 'preview' | 'full' | null
  showAllHistory: boolean
}

interface SessionsState {
  projects: ProjectRow[]
  active: SessionRow[]
  activeHostId: string | null
  expanded: Record<string, boolean>
  /** Ширина панели проектов/сессий (переживает перезапуск, panels.sessions.width). */
  sidebarWidth: number
  /** Панель свернута в узкую полосу с суммарными бейджами (panels.sessions.open === false). */
  sidebarCollapsed: boolean
  setSidebarWidth: (width: number) => void
  setSidebarCollapsed: (collapsed: boolean) => void
  settingsOpen: boolean
  /** null — глобальные настройки. Проект — модалка только с расширенными фичами. */
  settingsProject: ProjectEntry | null
  openSettings: () => void
  openProjectSettings: (project: ProjectEntry) => void
  closeSettings: () => void
  load: () => Promise<void>
  applyStatus: (status: import('../../../shared/ipc-contracts').PiStatus) => void
  forgetHost: (hostId: string) => void
  /** Сессия уходит в фон/возвращается (play-иконка, клик по строке): флаг + переключение активной вкладки. */
  setBackground: (hostId: string, background: boolean) => void
  /** Закрыть строку сессии: остановить процесс (keepAlive — отключиться, если есть чему жить),
   *  убрать чат и строку, обновить историю проекта. */
  closeSessionRow: (hostId: string, keepAlive: boolean) => Promise<void>
  setActive: (hostId: string | null) => void
  /** Тоггл telegram-уведомлений сессии (оптимистично, флаг живёт в main). */
  toggleTelegram: (hostId: string) => void
  /** Тоггл шаринга сессии на телефон (глобус; первый шаринг поднимает мост). */
  toggleShare: (hostId: string) => void
  addProject: (project: ProjectEntry) => Promise<void>
  removeProject: (project: ProjectEntry) => Promise<void>
  renameProject: (project: ProjectEntry, name: string) => Promise<void>
  /** Перестановка проекта в списке (drag-and-drop): index — позиция вставки в полном списке. */
  moveProject: (key: string, index: number) => void
  toggleExpanded: (key: string) => void
  /** Загрузить историю проекта, если ещё не загружена (ленивая подгрузка: переключение,
   *  раскрытие проекта). Поиск идёт через ensureFullHistory. */
  ensureHistory: (key: string) => void
  /** Load the full catalog when only a preview is cached (panel search). */
  ensureFullHistory: (key: string) => void
  refreshHistory: (project: ProjectEntry, full?: boolean) => Promise<void>
  setShowAll: (key: string, showAll: boolean) => void
  setSettings: (settings: Settings) => void
  settings: Settings | null
}

export const HISTORY_PREVIEW_LIMIT = 3

const historyEpoch = new Map<string, number>()

function bumpHistoryEpoch(key: string): number {
  const next = (historyEpoch.get(key) ?? 0) + 1
  historyEpoch.set(key, next)
  return next
}

export function projectKey(project: ProjectEntry): string {
  return `${project.kind}\u0000${normalizeDir(project.dir)}`
}

/** Cold start: only the project open at last quit stays expanded. */
function startupExpandedProjects(projects: ProjectEntry[], initialKey: string | null): Record<string, boolean> {
  if (initialKey === null) return {}
  const row = projects.find((p) => projectKey(p) === initialKey) ?? projects.find((p) => parentTabKey(p) === initialKey)
  return row !== undefined ? { [projectKey(row)]: true } : {}
}

function expandedTrueKeysDiffer(prev: Record<string, boolean>, next: Record<string, boolean>): boolean {
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)])
  for (const key of keys) {
    if ((prev[key] === true) !== (next[key] === true)) return true
  }
  return false
}

/** Полный ProjectEntry по ключу набора вкладок: из списка проектов или активных сессий
 *  (с serverId и исходным dir); реконструкция {kind, dir} по ключу — только если проект
 *  нигде не найден (ключ не кодирует serverId, для ssh-проектов реконструкция невалидна). */
export function projectForKey(key: string): ProjectEntry {
  const st = useSessionsStore.getState()
  const known =
    st.projects.find((p) => projectKey(p.project) === key)?.project ??
    st.active.find((r) => parentTabKey(r.project) === key)?.project
  if (known !== undefined) return known
  const [kind, dir] = key.split('\u0000')
  return { kind: kind as ProjectEntry['kind'], dir }
}

/** Активировать предыдущую вкладку/сессию проекта после ухода активной сессии: MRU → первая
 *  не-фоновая сессия проекта → первая вкладка проекта → первая не-фоновая сессия. Фоновые
 *  сессии (вкладка закрыта) не подхватываются — их открывает только явный клик/play. */
function activateNextAfter(hostId: string, project: ProjectEntry): void {
  const key = parentTabKey(project)
  const tabsStore = useTabsStore.getState()
  const prev = tabsStore.mru.find((e) => e.key === key && !(e.kind === 'session' && e.hostId === hostId) && mruAlive(e))
  if (prev !== undefined && tabsStore.activateMru(prev)) return
  const st = useSessionsStore.getState()
  const host = st.active.find((r) => !r.background && r.hostId !== hostId && parentTabKey(r.project) === key)?.hostId
  if (host !== undefined) {
    st.setActive(host)
    return
  }
  const tab = tabsStore.byProject[key]?.tabs[0]
  if (tab !== undefined) {
    tabsStore.setActiveProject(key)
    tabsStore.setActive(tab.project, tabId(tab))
    return
  }
  useSessionsStore.setState({ activeHostId: st.active.find((r) => !r.background)?.hostId ?? null })
}

export const useSessionsStore = create<SessionsState>((set, get) => ({
  projects: [],
  active: [],
  activeHostId: null,
  expanded: {},
  sidebarWidth: 280,
  sidebarCollapsed: false,
  settingsOpen: false,
  settingsProject: null,
  settings: null,

  setSidebarWidth: (width) => set({ sidebarWidth: Math.min(Math.max(Math.round(width), 220), 480) }),
  setSidebarCollapsed: (collapsed) => set({ sidebarCollapsed: collapsed }),
  openSettings: () => set({ settingsOpen: true, settingsProject: null }),
  openProjectSettings: (project) => set({ settingsOpen: true, settingsProject: project }),
  closeSettings: () => set({ settingsOpen: false, settingsProject: null }),
  load: async () => {
    const [snapshot, settings] = await Promise.all([window.piwright.listSessions(), window.piwright.getSettings()])
    const coldStart = get().settings === null
    const saved = settings.lastProjectKey ?? null
    const known =
      saved !== null &&
      (settings.projects.some((p) => projectKey(p) === saved) || snapshot.active.some((r) => parentTabKey(r.project) === saved))
    const initialKey = known
      ? saved
      : snapshot.active[0] !== undefined
        ? parentTabKey(snapshot.active[0].project)
        : settings.projects[0] !== undefined
          ? projectKey(settings.projects[0])
          : null
    const startupExpanded = coldStart ? startupExpandedProjects(settings.projects, initialKey) : null
    set((state) => ({
      active: snapshot.active.map((s) => ({
        hostId: s.hostId,
        project: s.project,
        title: s.title,
        dot: s.dot,
        state: s.state,
        sessionId: s.sessionId,
        sessionFile: s.sessionFile,
        telegram: s.telegram ?? false,
        shared: s.shared ?? false,
        background: false
      })),
      activeHostId: state.activeHostId ?? snapshot.active[0]?.hostId ?? null,
      settings: startupExpanded !== null ? { ...settings, expandedProjects: startupExpanded } : settings,
      expanded: startupExpanded ?? { ...state.expanded, ...settings.expandedProjects },
      projects: settings.projects.map((project) => {
        const existing = state.projects.find((p) => projectKey(p.project) === projectKey(project))
        return existing ?? { project, history: [], historyLoading: false, historyLoaded: false, historyComplete: false, historyTruncated: false, historyFetch: null, showAllHistory: false }
      })
    }))
    if (startupExpanded !== null && expandedTrueKeysDiffer(settings.expandedProjects, startupExpanded)) {
      void window.piwright.setSettings({ expandedProjects: startupExpanded })
    }
    // Ленивая подгрузка: при старте — история последнего активного проекта и раскрытых проектов,
    // остальные — при первом переключении/раскрытии (ensureHistory из setActiveProject/toggleExpanded).
    if (initialKey !== null) get().ensureHistory(initialKey)
    for (const row of get().projects) {
      const key = projectKey(row.project)
      if (get().expanded[key] === true) get().ensureHistory(key)
    }
  },

  applyStatus: (status) => {
    set((state) => {
      const active = state.active.filter((r) => r.hostId !== status.hostId)
      active.push({
        hostId: status.hostId,
        project: status.project,
        title: status.title,
        dot: status.dot,
        state: status.state,
        sessionId: status.sessionId,
        sessionFile: status.sessionFile,
        telegram: status.telegram ?? state.active.find((r) => r.hostId === status.hostId)?.telegram ?? false,
        shared: status.shared ?? state.active.find((r) => r.hostId === status.hostId)?.shared ?? false,
        background: state.active.find((r) => r.hostId === status.hostId)?.background ?? false
      })
      return { active }
    })
  },

  forgetHost: (hostId) => {
    const closedRow = get().active.find((r) => r.hostId === hostId)
    const wasActive = get().activeHostId === hostId
    set((state) => {
      const active = state.active.filter((r) => r.hostId !== hostId)
      return { active, activeHostId: wasActive ? null : state.activeHostId }
    })
    useTabsStore.getState().pruneMru()
    if (!wasActive || closedRow === undefined) return
    activateNextAfter(hostId, closedRow.project)
  },

  setBackground: (hostId, background) => {
    const row = get().active.find((r) => r.hostId === hostId)
    if (row === undefined || row.background === background) return
    set((state) => ({ active: state.active.map((r) => (r.hostId === hostId ? { ...r, background } : r)) }))
    if (!background) return
    // Вкладка закрыта: если сессия была активной — переключиться на предыдущую (как forgetHost).
    useTabsStore.getState().pruneMru()
    if (get().activeHostId !== hostId) return
    set({ activeHostId: null })
    activateNextAfter(hostId, row.project)
  },

  closeSessionRow: async (hostId, keepAlive) => {
    const row = get().active.find((r) => r.hostId === hostId)
    await window.piwright.closeSession(hostId, keepAlive)
    useChatStore.getState().removeHost(hostId)
    get().forgetHost(hostId)
    if (row !== undefined) void get().refreshHistory(row.project)
  },

  setActive: (hostId) => {
    // Явная активация (клик по строке/вкладке, play) возвращает сессию из фона — вкладка открывается.
    if (hostId !== null && get().active.find((r) => r.hostId === hostId)?.background === true) {
      set((state) => ({ active: state.active.map((r) => (r.hostId === hostId ? { ...r, background: false } : r)) }))
    }
    set({ activeHostId: hostId })
    if (hostId !== null) useTabsStore.getState().touchSession(hostId)
  },

  toggleTelegram: (hostId) => {
    const row = get().active.find((r) => r.hostId === hostId)
    if (row === undefined) return
    const enabled = !row.telegram
    set((state) => ({ active: state.active.map((r) => (r.hostId === hostId ? { ...r, telegram: enabled } : r)) }))
    void window.piwright.setSessionTelegram(hostId, enabled)
  },

  toggleShare: (hostId) => {
    const row = get().active.find((r) => r.hostId === hostId)
    if (row === undefined) return
    const shared = !row.shared
    set((state) => ({ active: state.active.map((r) => (r.hostId === hostId ? { ...r, shared } : r)) }))
    // Первый шаринг поднимает мост (решение юзера: сервер — на первую remote-вкладку; не гасится).
    const settings = get().settings
    if (shared && settings !== null && !settings.notifications.remote.enabled) {
      void window.piwright
        .setSettings({ notifications: { ...settings.notifications, remote: { ...settings.notifications.remote, enabled: true } } })
        .then((saved) => get().setSettings(saved))
    }
    void window.piwright.shareSession(hostId, shared)
  },

  addProject: async (project) => {
    const settings = await window.piwright.setSettings({ projects: [...get().projects.map((p) => p.project), project] })
    set((state) => ({
      settings,
      projects: settings.projects.map((p) => {
        const existing = state.projects.find((x) => projectKey(x.project) === projectKey(p))
        return existing ?? { project: p, history: [], historyLoading: false, historyLoaded: false, historyComplete: false, historyTruncated: false, historyFetch: null, showAllHistory: false }
      })
    }))
    void get().refreshHistory(project)
  },

  removeProject: async (project) => {
    const key = projectKey(project)
    // Секреты подключений удаляем явно (settings:set их не чистит — см. register.ts):
    // иначе после удаления проекта останутся сироты в db-secrets.json.
    for (const connection of get().settings?.projectDbConnections[key] ?? []) {
      await window.piwright.dbConnectionDelete(key, connection.id)
    }
    const settings = await window.piwright.setSettings({
      projects: get().projects.map((p) => p.project).filter((p) => projectKey(p) !== key),
      projectDbConnections: Object.fromEntries(
        Object.entries(get().settings?.projectDbConnections ?? {}).filter(([k]) => k !== key)
      )
    })
    set((state) => ({
      settings,
      projects: state.projects.filter((p) => projectKey(p.project) !== key)
    }))
  },

  renameProject: async (project, name) => {
    const trimmed = name.trim()
    const projects = get().projects.map((p) =>
      projectKey(p.project) === projectKey(project)
        ? { ...p, project: { ...p.project, name: trimmed.length > 0 ? trimmed : undefined } }
        : p
    )
    const settings = await window.piwright.setSettings({ projects: projects.map((p) => p.project) })
    set({ settings, projects: settings.projects.map((p) => {
      const existing = projects.find((x) => projectKey(x.project) === projectKey(p))
      return existing ?? { project: p, history: [], historyLoading: false, historyLoaded: false, historyComplete: false, historyTruncated: false, historyFetch: null, showAllHistory: false }
    }) })
  },

  moveProject: (key, index) => {
    const projects = get().projects
    const pos = projects.findIndex((p) => projectKey(p.project) === key)
    if (pos === -1) return
    const next = [...projects]
    const [row] = next.splice(pos, 1)
    // index посчитан по полному списку; после удаления перетаскиваемого сдвигаем на 1
    const insertAt = Math.max(0, Math.min(pos < index ? index - 1 : index, next.length))
    next.splice(insertAt, 0, row)
    set({ projects: next })
    void window.piwright.setSettings({ projects: next.map((p) => p.project) }).then((saved) => set({ settings: saved }))
  },

  toggleExpanded: (key) => {
    const next = !(get().expanded[key] ?? false)
    set({ expanded: { ...get().expanded, [key]: next } })
    void window.piwright.setSettings({ expandedProjects: get().expanded })
    if (next) get().ensureHistory(key)
  },

  ensureHistory: (key) => {
    const row = get().projects.find((p) => projectKey(p.project) === key)
    if (row === undefined || row.historyLoaded || row.historyLoading) return
    void get().refreshHistory(row.project)
  },

  ensureFullHistory: (key) => {
    const row = get().projects.find((p) => projectKey(p.project) === key)
    if (row === undefined || row.historyComplete || row.historyFetch === 'full') return
    void get().refreshHistory(row.project, true)
  },

  refreshHistory: async (project, full) => {
    const key = projectKey(project)
    const existing = get().projects.find((p) => projectKey(p.project) === key)
    const wantFull = full === true || existing?.historyComplete === true || existing?.historyFetch === 'full'
    const upgrading = wantFull && existing !== undefined && !existing.historyComplete
    const silent = existing !== undefined && existing.history.length > 0 && !upgrading
    const epoch = bumpHistoryEpoch(key)
    set((state) => ({
      projects: state.projects.map((p) =>
        projectKey(p.project) === key
          ? { ...p, historyLoading: silent ? p.historyLoading : true, historyFetch: wantFull ? 'full' : 'preview' }
          : p
      )
    }))
    const activeCount = get().active.filter((r) => parentTabKey(r.project) === key && r.sessionId !== null).length
    const requestedLimit = wantFull ? undefined : HISTORY_PREVIEW_LIMIT + activeCount + 1
    const history =
      requestedLimit === undefined
        ? await window.piwright.sessionHistory(project)
        : await window.piwright.sessionHistory(project, requestedLimit)
    if (historyEpoch.get(key) !== epoch) return
    const historyTruncated = requestedLimit !== undefined && history.filter((h) => h.parentSession === null).length >= requestedLimit
    set((state) => ({
      projects: state.projects.map((p) =>
        projectKey(p.project) === key
          ? {
              ...p,
              history,
              historyLoading: false,
              historyLoaded: true,
              historyComplete: wantFull || !historyTruncated,
              historyTruncated,
              historyFetch: null
            }
          : p
      )
    }))
  },

  setShowAll: (key, showAll) => {
    set((state) => ({
      projects: state.projects.map((p) => (projectKey(p.project) === key ? { ...p, showAllHistory: showAll } : p))
    }))
    if (!showAll) return
    const row = get().projects.find((p) => projectKey(p.project) === key)
    if (row === undefined || row.historyComplete) return
    void get().refreshHistory(row.project, true)
  },

  setSettings: (settings) => set({ settings })
}))
