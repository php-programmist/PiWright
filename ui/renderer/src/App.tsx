import { useEffect, useMemo, useRef, useState } from 'react'
import { SessionsPanel } from './components/SessionsPanel'
import { StatusSessionsPanel } from './components/StatusSessionsPanel'
import { TabBar } from './components/TabBar'
import { AppHeader } from './components/AppHeader'
import { GitPanel } from './views/git/GitPanel'
import { DiffOverlay } from './views/git/DiffOverlay'
import { BlameView } from './views/git/BlameView'
import { ToolDiffOverlay } from './views/chat/ToolDiffOverlay'
import { FilesPanel } from './views/files/FilesPanel'
import { FileViewer } from './views/files/FileViewer'
import { TerminalPanel } from './views/terminal/TerminalPanel'
import { GitLogPanel } from './views/git/GitLogPanel'
import { KanbanPanel } from './views/kanban/KanbanPanel'
import { BoardView } from './views/kanban/BoardView'
import { TaskView } from './views/kanban/TaskView'
import { DBPanel } from './views/db/DBPanel'
import { DbTableTab } from './views/db/DbTableTab'
import { DbConsoleTab } from './views/db/DbConsoleTab'
import { DbSettingsTab } from './views/db/DbSettingsTab'
import { DeployPanel } from './views/deploy/DeployPanel'
import { DeploySettingsTab } from './views/deploy/DeploySettingsTab'
import { RemoteFileViewer } from './views/deploy/RemoteFileViewer'
import { RemoteDiffTab } from './views/deploy/RemoteDiffTab'
import { DeploySyncTab } from './views/deploy/DeploySyncTab'
import { TransferLogPanel } from './views/deploy/TransferLogPanel'
import { GitLabPanel } from './views/gitlab/GitLabPanel'
import { CreateMrDialog } from './views/gitlab/CreateMrDialog'
import { GitLabMrTab } from './views/gitlab/GitLabMrTab'
import { GitLabPipelineTab } from './views/gitlab/GitLabPipelineTab'
import { termWrite, termWriteExit } from './views/terminal/term-registry'
import { ChatView } from './views/chat/ChatView'
import { TranscriptView } from './views/chat/TranscriptView'
import { McpView } from './views/mcp/McpView'
import { SkillsView } from './views/skills/SkillsView'
import { SettingsView } from './views/settings/SettingsView'
import { StatsView } from './views/stats/StatsView'
import { ConfirmDialogHost } from './components/ConfirmDialog'
import { GitLabPipelineWatch } from './lib/gitlab-pipeline-watch'
import { CheckoutProblemDialog } from './components/CheckoutProblemDialog'
import { RenameDialogHost } from './components/RenameDialog'
import { ResolveConflictsDialog } from './components/ResolveConflictsDialog'
import { PushDialog } from './components/PushDialog'
import { TabSwitcherHost } from './components/TabSwitcher'
import { SearchEverywhereHost } from './components/SearchEverywhere'
import { ErrorToasts } from './components/ErrorToasts'
import { FindHost } from './views/find/FindPanel'
import { useChatStore, atBottomMap } from './stores/chat'
import { useFilesStore } from './stores/files'
import { useGitStore } from './stores/git'
import { useSessionsStore, projectKey } from './stores/sessions'
import { parentTabKey, tabId, useTabsStore, useCenterProject } from './stores/tabs'
import { useTerminalStore } from './stores/terminal'
import { useFindStore } from './stores/find'
import { useGitLogStore } from './stores/gitlog'
import { useTransferLogStore } from './stores/transfer-log'
import { useGitLabStore } from './stores/gitlab'
import { useKanbanStore } from './stores/kanban'
import { useDbStore } from './stores/db'
import { useDeployStore } from './stores/deploy'
import { useScheduledStore } from './stores/scheduled'
import { useStatsStore } from './stores/stats'
import { hydratePanels, persistPanel } from './stores/panels-prefs'
import { mergePanelPrefs } from '../../shared/panel-prefs'
import { useLeftRailStore } from './stores/left-rail'
import { closeSessionAndSweepWorktree } from './lib/worktree-cleanup'
import { applyAppearance, applyKanbanTheme } from './lib/appearance'
import { useKanbanThemeStore } from './stores/kanban-theme'
import { resolveBoardTheme } from './lib/kanban-tree-prefs'
import { useT } from './lib/i18n'
import { playNotificationSound } from './lib/sounds'
import { advancedFlag, advancedProjectKey } from '../../shared/advanced'
import { isPhone } from './api/web'

export function App(): React.JSX.Element {
  const t = useT()
  const applyEvent = useChatStore((s) => s.applyEvent)
  const applyChatStatus = useChatStore((s) => s.applyStatus)
  const applySessionsStatus = useSessionsStore((s) => s.applyStatus)
  const load = useSessionsStore((s) => s.load)
  const activeHostId = useSessionsStore((s) => s.activeHostId)
  const settingsOpen = useSessionsStore((s) => s.settingsOpen)
  const statsOpen = useStatsStore((s) => s.open)
  const gitOpen = useGitStore((s) => s.open)
  const filesOpen = useFilesStore((s) => s.open)
  const termOpen = useTerminalStore((s) => s.open)
  const gitLogOpen = useGitLogStore((s) => s.open)
  const findOpen = useFindStore((s) => s.open)
  const transferLogOpen = useTransferLogStore((s) => s.open)
  const gitlabOpen = useGitLabStore((s) => s.open)
  const kanbanOpen = useKanbanStore((s) => s.open)
  const dbOpen = useDbStore((s) => s.open)
  const deployOpen = useDeployStore((s) => s.open)
  const settings = useSessionsStore((s) => s.settings)
  const leftRail = useLeftRailStore((s) => s.active)
  const activeProjectKey = useTabsStore((s) => s.activeProjectKey)
  const tabEntry = useTabsStore((s) => (s.activeProjectKey !== null ? s.byProject[s.activeProjectKey] : undefined))
  const activeAll = useSessionsStore((s) => s.active)
  const projects = useSessionsStore((s) => s.projects)
  const sidebarCollapsed = useSessionsStore((s) => s.sidebarCollapsed)
  const unreadCount = useChatStore((s) =>
    activeAll.reduce((n, r) => (r.dot === 'idle' && (s.hosts[r.hostId]?.unread ?? false) ? n + 1 : n), 0)
  )
  const busyCount = useMemo(() => activeAll.filter((r) => r.dot === 'busy').length, [activeAll])
  const attentionCount = useMemo(() => activeAll.filter((r) => r.dot === 'confirm' || r.dot === 'question').length, [activeAll])
  const hydratedRef = useRef(false)
  const [phoneBoards, setPhoneBoards] = useState(false)
  const theme = settings?.theme ?? 'dark'
  const chatFontSize = settings?.chatFontSize ?? 14

  useEffect(() => {
    applyAppearance(theme, chatFontSize)
  }, [theme, chatFontSize])

  // Правка models.json вне приложения: вернулись в окно — перечитать каталог моделей у живых сессий.
  useEffect(() => {
    const refreshModels = (): void => {
      if (document.visibilityState === 'visible') void window.piwright.modelsRefresh().catch(() => {})
    }
    window.addEventListener('focus', refreshModels)
    document.addEventListener('visibilitychange', refreshModels)
    return () => {
      window.removeEventListener('focus', refreshModels)
      document.removeEventListener('visibilitychange', refreshModels)
    }
  }, [])

  // hide_menu drops native accelerators, so the page handles the two shortcuts.
  useEffect(() => {
    if (window.piwright.platform !== 'win32') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey && event.code === 'Comma') {
        event.preventDefault()
        useSessionsStore.getState().openSettings()
      } else if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && event.code === 'KeyS') {
        event.preventDefault()
        useStatsStore.getState().openModal()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // Тема канбана: оверрайд проекта даёт свою палитру; при выключенном канбане — системные цвета.
  const centerProject = useCenterProject()
  const kanbanEnabled = settings !== null && advancedFlag(settings, centerProject, 'kanbanEnabled')
  const gitlabEnabled = settings !== null && advancedFlag(settings, centerProject, 'gitlabEnabled')
  const customKanbanThemes = useKanbanThemeStore((s) => s.custom)
  const centerThemeKey = centerProject !== null ? advancedProjectKey(centerProject) : null
  const overrideThemeId = settings !== null && centerThemeKey !== null ? settings.projectKanbanTheme[centerThemeKey] : undefined
  const projectCustomThemes = useKanbanThemeStore((s) => (centerThemeKey !== null ? s.projectCustom[centerThemeKey] : undefined))
  const projectThemesLoaded = useKanbanThemeStore((s) => (centerThemeKey !== null ? s.projectLoaded[centerThemeKey] === true : false))
  useEffect(() => {
    if (kanbanEnabled && !useKanbanThemeStore.getState().loaded) void useKanbanThemeStore.getState().load()
  }, [kanbanEnabled])
  useEffect(() => {
    if (kanbanEnabled && overrideThemeId !== undefined && !projectThemesLoaded && centerProject !== null) void useKanbanThemeStore.getState().loadProject(centerProject)
  }, [kanbanEnabled, overrideThemeId, projectThemesLoaded, centerProject])
  useEffect(() => {
    applyKanbanTheme(kanbanEnabled && settings !== null ? resolveBoardTheme(settings, centerProject, customKanbanThemes, projectCustomThemes) : null)
  }, [kanbanEnabled, settings, centerProject, customKanbanThemes, projectCustomThemes])

  // Канбан выключен — убрать канбан-вкладки из всех проектов.
  useEffect(() => {
    if (settings !== null) useTabsStore.getState().purgeKanbanTabs()
  }, [settings])

  useEffect(() => {
    if (settings === null || hydratedRef.current) return
    hydratedRef.current = true
    hydratePanels(settings)
  }, [settings])

  // Первый активный проект: после загрузки сессий/настроек (один раз).
  const sessionsLoaded = useSessionsStore((s) => s.settings !== null)
  useEffect(() => {
    if (sessionsLoaded) useTabsStore.getState().ensureInitialProject()
  }, [sessionsLoaded, activeAll.length, projects.length])

  // MCP/навыки — вкладки проекта: тоггл из вертикальной панели справа.
  const toggleCenterTab = (kind: 'mcp' | 'skills'): void => {
    const tabsStore = useTabsStore.getState()
    const key = tabsStore.activeProjectKey
    if (key === null) return
    const entry = tabsStore.byProject[key]
    const existing = entry?.tabs.find((tab) => tab.kind === kind)
    if (existing !== undefined && entry.activeId === tabId(existing)) {
      tabsStore.closeTab(existing.project, tabId(existing))
      return
    }
    const st = useSessionsStore.getState()
    // Проект набора вкладок (key), не глобально активной сессии: чужая активная сессия
    // другого проекта не должна подменять проект MCP/навыков.
    const project =
      st.projects.find((p) => projectKey(p.project) === key)?.project ??
      st.active.find((r) => parentTabKey(r.project) === key)?.project ??
      existing?.project
    if (project === undefined) return
    tabsStore.openTab(project, { kind })
  }

  // Левая панель инструментов: панели «Проекты» и «Сессии по статусам» взаимоисключающие;
  // клик по активной кнопке закрывает панель (рабочая область шире).
  const toggleLeftRail = (panel: 'projects' | 'status'): void => {
    const next = useLeftRailStore.getState().active === panel ? null : panel
    useLeftRailStore.getState().setActive(next)
    void window.piwright.setSettings({ leftRailPanel: next }).then((saved) => useSessionsStore.getState().setSettings(saved))
  }

  const openProjectsPanel = (): void => {
    const collapsed = useSessionsStore.getState().sidebarCollapsed
    const rail = useLeftRailStore.getState().active
    if (!collapsed && rail === 'projects') {
      toggleLeftRail('projects')
      return
    }
    if (collapsed) useSessionsStore.getState().setSidebarCollapsed(false)
    if (rail !== 'projects') useLeftRailStore.getState().setActive('projects')
    const current = useSessionsStore.getState().settings
    if (current === null) return
    if (collapsed && rail !== 'projects') {
      void window.piwright
        .setSettings({ ...mergePanelPrefs(current, 'sessions', { open: true }), leftRailPanel: 'projects' })
        .then((saved) => useSessionsStore.getState().setSettings(saved))
      return
    }
    if (collapsed) persistPanel('sessions', { open: true })
    else void window.piwright.setSettings({ leftRailPanel: 'projects' }).then((saved) => useSessionsStore.getState().setSettings(saved))
  }

  // Git и Files делят одно пространство: открытие одного закрывает другое (фича 24).
  const toggleGit = (): void => {
    useGitStore.getState().toggleOpen()
    if (useGitStore.getState().open && useFilesStore.getState().open) {
      useFilesStore.getState().toggleOpen()
      persistPanel('files', { open: false })
    }
    if (useGitStore.getState().open && useKanbanStore.getState().open) {
      useKanbanStore.getState().toggleOpen()
      persistPanel('kanban', { open: false })
    }
    if (useGitStore.getState().open && useDbStore.getState().open) {
      useDbStore.getState().toggleOpen()
      persistPanel('db', { open: false })
    }
    if (useGitStore.getState().open && useDeployStore.getState().open) {
      useDeployStore.getState().toggleOpen()
      persistPanel('deploy', { open: false })
    }
    if (useGitStore.getState().open && useGitLabStore.getState().open) {
      useGitLabStore.getState().toggleOpen()
      persistPanel('gitlab', { open: false })
    }
    persistPanel('git', { open: useGitStore.getState().open })
  }
  const toggleFiles = (): void => {
    useFilesStore.getState().toggleOpen()
    if (useFilesStore.getState().open && useGitStore.getState().open) {
      useGitStore.getState().toggleOpen()
      persistPanel('git', { open: false })
    }
    if (useFilesStore.getState().open && useKanbanStore.getState().open) {
      useKanbanStore.getState().toggleOpen()
      persistPanel('kanban', { open: false })
    }
    if (useFilesStore.getState().open && useDbStore.getState().open) {
      useDbStore.getState().toggleOpen()
      persistPanel('db', { open: false })
    }
    if (useFilesStore.getState().open && useDeployStore.getState().open) {
      useDeployStore.getState().toggleOpen()
      persistPanel('deploy', { open: false })
    }
    if (useFilesStore.getState().open && useGitLabStore.getState().open) {
      useGitLabStore.getState().toggleOpen()
      persistPanel('gitlab', { open: false })
    }
    persistPanel('files', { open: useFilesStore.getState().open })
  }
  // Канбан делит правый рельс с git/files/db: открытие закрывает остальные.
  const toggleKanban = (): void => {
    useKanbanStore.getState().toggleOpen()
    if (useKanbanStore.getState().open) {
      if (useGitStore.getState().open) {
        useGitStore.getState().toggleOpen()
        persistPanel('git', { open: false })
      }
      if (useFilesStore.getState().open) {
        useFilesStore.getState().toggleOpen()
        persistPanel('files', { open: false })
      }
      if (useDbStore.getState().open) {
        useDbStore.getState().toggleOpen()
        persistPanel('db', { open: false })
      }
      if (useDeployStore.getState().open) {
        useDeployStore.getState().toggleOpen()
        persistPanel('deploy', { open: false })
      }
      if (useGitLabStore.getState().open) {
        useGitLabStore.getState().toggleOpen()
        persistPanel('gitlab', { open: false })
      }
    }
    persistPanel('kanban', { open: useKanbanStore.getState().open })
  }
  // DB делит правый рельс с git/files/kanban: открытие закрывает остальные.
  const toggleDb = (): void => {
    useDbStore.getState().toggleOpen()
    if (useDbStore.getState().open) {
      if (useGitStore.getState().open) {
        useGitStore.getState().toggleOpen()
        persistPanel('git', { open: false })
      }
      if (useFilesStore.getState().open) {
        useFilesStore.getState().toggleOpen()
        persistPanel('files', { open: false })
      }
      if (useKanbanStore.getState().open) {
        useKanbanStore.getState().toggleOpen()
        persistPanel('kanban', { open: false })
      }
      if (useDeployStore.getState().open) {
        useDeployStore.getState().toggleOpen()
        persistPanel('deploy', { open: false })
      }
      if (useGitLabStore.getState().open) {
        useGitLabStore.getState().toggleOpen()
        persistPanel('gitlab', { open: false })
      }
    }
    persistPanel('db', { open: useDbStore.getState().open })
  }
  // Deploy делит правый рельс с git/files/kanban/db: открытие закрывает остальные.
  const toggleDeploy = (): void => {
    useDeployStore.getState().toggleOpen()
    if (useDeployStore.getState().open) {
      if (useGitStore.getState().open) {
        useGitStore.getState().toggleOpen()
        persistPanel('git', { open: false })
      }
      if (useFilesStore.getState().open) {
        useFilesStore.getState().toggleOpen()
        persistPanel('files', { open: false })
      }
      if (useKanbanStore.getState().open) {
        useKanbanStore.getState().toggleOpen()
        persistPanel('kanban', { open: false })
      }
      if (useDbStore.getState().open) {
        useDbStore.getState().toggleOpen()
        persistPanel('db', { open: false })
      }
      if (useGitLabStore.getState().open) {
        useGitLabStore.getState().toggleOpen()
        persistPanel('gitlab', { open: false })
      }
    }
    persistPanel('deploy', { open: useDeployStore.getState().open })
  }
  const toggleTerm = (): void => {
    useTerminalStore.getState().toggleOpen()
    // История Git, журнал передач и терминал делят нижний док: открытие одного сворачивает другие.
    if (useTerminalStore.getState().open && useGitLogStore.getState().open) {
      useGitLogStore.getState().toggleOpen()
      persistPanel('gitlog', { open: false })
    }
    if (useTerminalStore.getState().open && useTransferLogStore.getState().open) {
      useTransferLogStore.getState().toggleOpen()
      persistPanel('transferlog', { open: false })
    }
    if (useTerminalStore.getState().open) useFindStore.getState().hide()
    persistPanel('terminal', { open: useTerminalStore.getState().open })
    // Первое открытие терминала на проекте: сохранённые вкладки (фича 37) или дефолтная (фича 36).
    if (!useTerminalStore.getState().open) return
    const project = centerProject
    if (project === null) return
    useTerminalStore.getState().ensureTabs(project)
  }
  const toggleGitLog = (): void => {
    useGitLogStore.getState().toggleOpen()
    if (useGitLogStore.getState().open && useTerminalStore.getState().open) {
      useTerminalStore.getState().toggleOpen()
      persistPanel('terminal', { open: false })
    }
    if (useGitLogStore.getState().open && useTransferLogStore.getState().open) {
      useTransferLogStore.getState().toggleOpen()
      persistPanel('transferlog', { open: false })
    }
    if (useGitLogStore.getState().open) useFindStore.getState().hide()
    persistPanel('gitlog', { open: useGitLogStore.getState().open })
    if (!useGitLogStore.getState().open) return
    const st = useSessionsStore.getState()
    const project = st.active.find((r) => r.hostId === st.activeHostId)?.project ?? null
    if (project !== null) void useGitLogStore.getState().refresh(project)
  }
  const toggleGitLab = (): void => {
    useGitLabStore.getState().toggleOpen()
    if (useGitLabStore.getState().open) {
      if (useGitStore.getState().open) {
        useGitStore.getState().toggleOpen()
        persistPanel('git', { open: false })
      }
      if (useFilesStore.getState().open) {
        useFilesStore.getState().toggleOpen()
        persistPanel('files', { open: false })
      }
      if (useKanbanStore.getState().open) {
        useKanbanStore.getState().toggleOpen()
        persistPanel('kanban', { open: false })
      }
      if (useDbStore.getState().open) {
        useDbStore.getState().toggleOpen()
        persistPanel('db', { open: false })
      }
      if (useDeployStore.getState().open) {
        useDeployStore.getState().toggleOpen()
        persistPanel('deploy', { open: false })
      }
    }
    persistPanel('gitlab', { open: useGitLabStore.getState().open })
  }
  const chat = useChatStore((s) => (activeHostId !== null ? s.hosts[activeHostId] : undefined))
  const sessionRows = activeProjectKey !== null ? activeAll.filter((r) => parentTabKey(r.project) === activeProjectKey) : []
  const sessionActive = sessionRows.some((r) => r.hostId === activeHostId) && (tabEntry?.activeId ?? null) === null
  const activeTab = !sessionActive && tabEntry !== undefined ? (tabEntry.tabs.find((tab) => tabId(tab) === tabEntry.activeId) ?? null) : null
  const phoneTabKey = activeTab !== null ? tabId(activeTab) : null
  const phoneTabKeyRef = useRef<string | null>(null)
  useEffect(() => {
    const prev = phoneTabKeyRef.current
    phoneTabKeyRef.current = phoneTabKey
    if (!isPhone || !phoneBoards) return
    if (prev !== phoneTabKey && activeTab !== null && (activeTab.kind === 'kanban' || activeTab.kind === 'task')) setPhoneBoards(false)
  }, [phoneBoards, phoneTabKey, activeTab])
  const closeActiveTab = (): void => {
    if (activeTab !== null) useTabsStore.getState().closeTab(activeTab.project, tabId(activeTab))
  }

  useEffect(() => {
    const offEvent = window.piwright.onPiEvent((message) => {
      if (message.event.type === 'session_unshared') {
        useChatStore.getState().removeHost(message.hostId)
        useSessionsStore.getState().forgetHost(message.hostId)
        return
      }
      applyEvent(message)
      const event = message.event
      if (event.type === 'turn_end' || event.type === 'dialog_open' || event.type === 'turn_error' || (event.type === 'notify' && event.isError)) {
        const kind = event.type === 'turn_end' ? 'completion' : event.type === 'dialog_open' ? 'await' : 'error'
        // Check-ход петли — служебный, без звука; ход с ошибкой уже дал звук turn_error.
        if (!(event.type === 'turn_end' && (event.check === true || event.error != null))) {
          playNotificationSound(
            message.hostId,
            kind,
            useSessionsStore.getState().settings?.notifications.sounds,
            useChatStore.getState().hosts[message.hostId]?.muted ?? false
          )
        }
      }
      // Петля перешла на новую сессию: если юзер смотрел прошлую — следуем за петлёй.
      if (message.event.type === 'loop_state' && message.event.info.active && message.event.previousHostId !== null) {
        useChatStore.getState().carryOverLoopFlags(message.event.previousHostId, message.hostId)
        const st = useSessionsStore.getState()
        if (st.activeHostId === message.event.previousHostId) st.setActive(message.hostId)
        // Чекбокс «Закрывать сессию после завершения цикла»: родительская вкладка закрывается.
        if (st.settings !== null) {
          const prev = message.event.previousHostId
          const prevProject = st.active.find((r) => r.hostId === prev)?.project ?? null
          if (advancedFlag(st.settings, prevProject, 'loopCloseSession')) void closeSessionAndSweepWorktree(prev, false)
        }
      }
      // Handoff: main создал сессию-наследника — открыть вкладку и активировать её.
      if (message.event.type === 'handoff_created') {
        useTabsStore.getState().setActiveProject(parentTabKey(message.event.project))
        useTabsStore.getState().activateSession(message.event.project)
        useSessionsStore.getState().setActive(message.hostId)
      }
      if (message.event.type !== 'turn_end') return
      const watching = useSessionsStore.getState().activeHostId === message.hostId && atBottomMap.get(message.hostId) === true
      if (!watching) useChatStore.getState().markUnread(message.hostId)
      const row = useSessionsStore.getState().active.find((r) => r.hostId === message.hostId)
      if (row !== undefined) {
        void useGitStore.getState().refreshStatus(row.project, true)
        // Деплой (auto + events): изменения хода агента уходят на внешний хост по git status.
        void window.piwright.deploySyncStatus(row.project).catch(() => {})
      }
    })
    const offStatus = window.piwright.onPiStatus((status) => {
      applyChatStatus(status)
      applySessionsStatus(status)
    })
    const offFilesChanged = window.piwright.onFilesChanged((message) => {
      void useFilesStore.getState().applyFileChanged(message.project, message.path)
    })
    const offDeployJournal = window.piwright.onDeployJournal((entry) => {
      useTransferLogStore.getState().addEntry(entry)
    })
    const offTermData = window.piwright.onTermData((message) => termWrite(message.id, message.data))
    const offTermExit = window.piwright.onTermExit((message) => {
      termWriteExit(message.id, message.code)
      useTerminalStore.getState().applyExit(message.id, message.code)
    })
    const offMenuSettings = window.piwright.onMenuSettings(() => useSessionsStore.getState().openSettings())
    const offMenuStats = window.piwright.onMenuStats(() => useStatsStore.getState().openModal())
    const offScheduled = window.piwright.onScheduledChanged(() => void useScheduledStore.getState().refresh())
    void useScheduledStore.getState().refresh()
    void load()
    void window.piwright.getPendingDialogs().then((pending) => {
      for (const p of pending) applyEvent({ hostId: p.hostId, event: { type: 'dialog_open', id: p.id, dialog: p.dialog } })
    })
    // Состояния петель, восстановленных до создания окна (recovery-вкладки при старте):
    // их loop_state ушел в пустоту — дотягиваем снимком на маунте, как pending-диалоги.
    void window.piwright.loopsSnapshot().then((loops) => {
      for (const { hostId, info } of loops) applyEvent({ hostId, event: { type: 'loop_state', info, previousHostId: null } })
    })
    const offReconnect = window.piwright.onRpcReconnected(() => {
      void load()
      void window.piwright.getPendingDialogs().then((pending) => {
        for (const p of pending) applyEvent({ hostId: p.hostId, event: { type: 'dialog_open', id: p.id, dialog: p.dialog } })
      })
      void window.piwright.loopsSnapshot().then((loops) => {
        for (const { hostId, info } of loops) applyEvent({ hostId, event: { type: 'loop_state', info, previousHostId: null } })
      })
      void useScheduledStore.getState().refresh()
      const st = useSessionsStore.getState()
      const key = useTabsStore.getState().activeProjectKey
      const project =
        key === null
          ? undefined
          : (st.projects.find((p) => projectKey(p.project) === key)?.project ??
            st.active.find((r) => parentTabKey(r.project) === key)?.project)
      if (project !== undefined) {
        void useKanbanStore.getState().refresh(project)
        void useGitStore.getState().refreshStatus(project, true)
      }
    })
    return () => {
      offEvent()
      offStatus()
      offFilesChanged()
      offDeployJournal()
      offTermData()
      offTermExit()
      offMenuSettings()
      offMenuStats()
      offScheduled()
      offReconnect()
    }
  }, [applyEvent, applyChatStatus, applySessionsStatus, load])

  const backToSession = (): void => {
    setPhoneBoards(false)
    const st = useSessionsStore.getState()
    const row = st.active.find((r) => r.hostId === st.activeHostId) ?? st.active[0]
    if (row !== undefined) {
      useTabsStore.getState().setActiveProject(parentTabKey(row.project))
      useTabsStore.getState().activateSession(row.project)
      st.setActive(row.hostId)
      return
    }
    if (activeTab !== null) useTabsStore.getState().activateSession(activeTab.project)
  }

  return (
    <div className={isPhone ? 'app phone' : 'app'}>
      {!isPhone && <AppHeader />}
      <GitLabPipelineWatch />
      <ConfirmDialogHost />
      <CheckoutProblemDialog />
      <ResolveConflictsDialog />
      <PushDialog />
      {gitlabEnabled && <CreateMrDialog />}
      <RenameDialogHost />
      <TabSwitcherHost />
      <SearchEverywhereHost />
      <ErrorToasts />
      {!isPhone && settingsOpen && <SettingsView />}
      {!isPhone && statsOpen && <StatsView />}
      {(
        <div className="layout">
          {!isPhone && (
            <>
          <div className="left-bar">
            <button
              className={leftRail === 'projects' && !sidebarCollapsed ? 'active' : ''}
              title={t('Projects')}
              onClick={openProjectsPanel}
            >
              <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
                <path
                  d="M1.5 4c0-.6.4-1 1-1h3.2l1.5 1.6h6.3c.6 0 1 .4 1 1v6.9c0 .6-.4 1-1 1h-11c-.6 0-1-.4-1-1z"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
            {unreadCount + busyCount + attentionCount > 0 && (
              <div className="sidebar-badges">
                {unreadCount > 0 && <span className="proj-badge green" title={t('Unread turns')}>{unreadCount}</span>}
                {busyCount > 0 && <span className="proj-badge busy" title={t('Working')}>{busyCount}</span>}
                {attentionCount > 0 && <span className="proj-badge attention" title={t('Need your answer')}>{attentionCount}</span>}
              </div>
            )}
            <button className={leftRail === 'status' ? 'active' : ''} title={t('Sessions by status')} onClick={() => toggleLeftRail('status')}>
              <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
                <circle cx="3" cy="3.5" r="1.3" fill="currentColor" />
                <circle cx="3" cy="8" r="1.3" fill="currentColor" />
                <circle cx="3" cy="12.5" r="1.3" fill="currentColor" />
                <line x1="6.2" y1="3.5" x2="14" y2="3.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                <line x1="6.2" y1="8" x2="14" y2="8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                <line x1="6.2" y1="12.5" x2="14" y2="12.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
              </svg>
            </button>
            <button className="settings-btn" title={t('Settings')} onClick={() => useSessionsStore.getState().openSettings()}>
              <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
                <path
                  d="M9.405 1.05c-.413-1.4-2.397-1.4-2.81 0l-.1.34a1.464 1.464 0 0 1-2.105.872l-.31-.17c-1.283-.698-2.686.705-1.987 1.987l.169.311c.446.82.023 1.841-.872 2.105l-.34.1c-1.4.413-1.4 2.397 0 2.81l.34.1a1.464 1.464 0 0 1 .872 2.105l-.17.31c-.698 1.283.705 2.686 1.987 1.987l.311-.169a1.464 1.464 0 0 1 2.105.872l.1.34c.413 1.4 2.397 1.4 2.81 0l.1-.34a1.464 1.464 0 0 1 2.105-.872l.31.17c1.283.698 2.686-.705 1.987-1.987l-.169-.311a1.464 1.464 0 0 1 .872-2.105l.34-.1c1.4-.413 1.4-2.397 0-2.81l-.34-.1a1.464 1.464 0 0 1-.872-2.105l.17-.31c.698-1.283-.705-2.686-1.987-1.987l-.311.169a1.464 1.464 0 0 1-2.105-.872l-.1-.34zM8 10.93a2.929 2.929 0 1 1 0-5.86 2.929 2.929 0 0 1 0 5.858z"
                  fill="currentColor"
                />
              </svg>
            </button>
          </div>
          {leftRail === 'projects' && !sidebarCollapsed && <SessionsPanel />}
          {leftRail === 'status' && <StatusSessionsPanel />}
            </>
          )}
          <div className="workspace">
            <div className="content-row">
              <div className="chat-column">
                <TabBar
                  phoneBoards={phoneBoards}
                  onPhoneShowBoards={() => setPhoneBoards(true)}
                  onPhoneHideBoards={() => setPhoneBoards(false)}
                  onPhoneBack={backToSession}
                />
                {isPhone && phoneBoards ? (
                  <KanbanPanel fill onOpen={() => setPhoneBoards(false)} />
                ) : sessionActive || (isPhone && activeHostId !== null && activeTab !== null && activeTab.kind !== 'task') ? (
                  <ChatView key={activeHostId ?? 'none'} chat={chat ?? null} />
                ) : activeTab === null || (isPhone && activeTab.kind !== 'task') ? (
                  <div className="center-empty" />
                ) : activeTab.kind === 'file' ? (
                  <FileViewer key={activeTab.path} tab={activeTab} />
                ) : activeTab.kind === 'diff' ? (
                  <DiffOverlay key={tabId(activeTab)} tab={activeTab} />
                ) : activeTab.kind === 'blame' ? (
                  <BlameView key={tabId(activeTab)} tab={activeTab} />
                ) : activeTab.kind === 'tool-diff' ? (
                  <ToolDiffOverlay key={tabId(activeTab)} tab={activeTab} />
                ) : activeTab.kind === 'kanban' ? (
                  <BoardView key={tabId(activeTab)} tab={activeTab} />
                ) : activeTab.kind === 'task' ? (
                  <TaskView key={tabId(activeTab)} tab={activeTab} />
                ) : activeTab.kind === 'mcp' ? (
                  <McpView key={tabId(activeTab)} tab={activeTab} onClose={closeActiveTab} />
                ) : activeTab.kind === 'skills' ? (
                  <SkillsView key={tabId(activeTab)} tab={activeTab} onClose={closeActiveTab} />
                ) : activeTab.kind === 'db-table' ? (
                  <DbTableTab key={tabId(activeTab)} tab={activeTab} />
                ) : activeTab.kind === 'db-console' ? (
                  <DbConsoleTab key={tabId(activeTab)} tab={activeTab} />
                ) : activeTab.kind === 'db-settings' ? (
                  <DbSettingsTab key={tabId(activeTab)} tab={activeTab} />
                ) : activeTab.kind === 'deploy-settings' ? (
                  <DeploySettingsTab key={tabId(activeTab)} tab={activeTab} />
                ) : activeTab.kind === 'remote-file' ? (
                  <RemoteFileViewer key={tabId(activeTab)} tab={activeTab} />
                ) : activeTab.kind === 'remote-diff' ? (
                  <RemoteDiffTab key={tabId(activeTab)} tab={activeTab} />
                ) : activeTab.kind === 'deploy-sync' ? (
                  <DeploySyncTab key={tabId(activeTab)} tab={activeTab} />
                ) : activeTab.kind === 'gitlab-mr' ? (
                  <GitLabMrTab key={tabId(activeTab)} tab={activeTab} />
                ) : activeTab.kind === 'gitlab-pipeline' ? (
                  <GitLabPipelineTab key={tabId(activeTab)} tab={activeTab} />
                ) : (
                  <TranscriptView key={activeTab.path} project={activeTab.project} summary={activeTab.summary!} />
                )}
              </div>
              {!isPhone && <div className="right-side">
                {gitOpen && <GitPanel />}
                {filesOpen && <FilesPanel />}
                {kanbanEnabled && kanbanOpen && <KanbanPanel />}
                {dbOpen && <DBPanel />}
                {deployOpen && <DeployPanel />}
                {gitlabEnabled && gitlabOpen && <GitLabPanel />}
              </div>}
            </div>
            {!isPhone && termOpen && <TerminalPanel />}
            {!isPhone && gitLogOpen && <GitLogPanel />}
            {!isPhone && transferLogOpen && <TransferLogPanel />}
            {!isPhone && <FindHost />}
          </div>
          {!isPhone && <div className="right-bar">
            <button className={gitOpen ? 'active' : ''} title={t('Git')} onClick={toggleGit}>
              <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
                <line x1="1" y1="8" x2="15" y2="8" stroke="currentColor" strokeWidth="1.4" />
                <circle cx="8" cy="8" r="3.2" fill="var(--panel-bg)" stroke="currentColor" strokeWidth="1.4" />
              </svg>
            </button>
            {gitlabEnabled && (
              <button
                className={`gitlab-toggle${gitlabOpen ? ' active' : ''}`}
                title={t('GitLab')}
                onClick={toggleGitLab}
                data-testid="gitlab-toggle"
              >
                <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
                  <path
                    fill="currentColor"
                    transform="translate(1.16 1.16) scale(0.57)"
                    d="M23.955 13.587l-1.342-4.135-2.664-8.189a.455.455 0 0 0-.867 0L16.418 9.45H7.582L4.918 1.263a.455.455 0 0 0-.867 0L1.386 9.452.044 13.587a.924.924 0 0 0 .331 1.023L12 23.054l11.625-8.443a.92.92 0 0 0 .33-1.024z"
                  />
                </svg>
              </button>
            )}
            <button className={filesOpen ? 'active' : ''} title={t('Files')} onClick={toggleFiles}>
              <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
                <path
                  d="M1.5 3.5h4.6l1.4 1.8h7v7.2h-13z"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
            {kanbanEnabled && (
              <button className={kanbanOpen ? 'active' : ''} title={t('Kanban')} onClick={toggleKanban}>
                <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
                  <rect x="1.5" y="2.5" width="3.6" height="11" rx="1" fill="none" stroke="currentColor" strokeWidth="1.3" />
                  <rect x="6.2" y="2.5" width="3.6" height="8" rx="1" fill="none" stroke="currentColor" strokeWidth="1.3" />
                  <rect x="10.9" y="2.5" width="3.6" height="11" rx="1" fill="none" stroke="currentColor" strokeWidth="1.3" />
                </svg>
              </button>
            )}
            <button className={dbOpen ? 'active' : ''} title={t('Databases')} onClick={toggleDb} data-testid="db-toggle">
              <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
                <ellipse cx="8" cy="3.8" rx="5.5" ry="2" fill="none" stroke="currentColor" strokeWidth="1.3" />
                <path d="M2.5 3.8v8.4c0 1.1 2.46 2 5.5 2s5.5-.9 5.5-2V3.8" fill="none" stroke="currentColor" strokeWidth="1.3" />
                <path d="M2.5 8c0 1.1 2.46 2 5.5 2s5.5-.9 5.5-2" fill="none" stroke="currentColor" strokeWidth="1.3" />
              </svg>
            </button>
            <button className={deployOpen ? 'active' : ''} title={t('Remote host')} onClick={toggleDeploy} data-testid="deploy-toggle">
              <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M8 10.5V2.5M4.8 5.7 8 2.5l3.2 3.2" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
                <path d="M2.5 9.5v3c0 .6.4 1 1 1h9c.6 0 1-.4 1-1v-3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
              </svg>
            </button>
            <button
              className={activeTab?.kind === 'mcp' ? 'active' : ''}
              title={t('MCP servers')}
              onClick={() => toggleCenterTab('mcp')}
            >
              <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
                <rect x="1.5" y="1.5" width="13" height="5" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.3" />
                <rect x="1.5" y="9.5" width="13" height="5" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.3" />
                <circle cx="4.2" cy="4" r="0.9" fill="currentColor" />
                <circle cx="4.2" cy="12" r="0.9" fill="currentColor" />
              </svg>
            </button>
            <button
              className={activeTab?.kind === 'skills' ? 'active' : ''}
              title={t('Skills')}
              onClick={() => toggleCenterTab('skills')}
            >
              <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
                <path
                  d="M8 1.5l1.6 3.6 3.9.4-2.9 2.6.8 3.9L8 10.1l-3.4 1.9.8-3.9L2.5 5.5l3.9-.4z"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
            <button
              className={`find-toggle${findOpen ? ' active' : ''}`}
              title={t('Find in Files')}
              onClick={() => useFindStore.getState().toggle()}
            >
              <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
                <circle cx="6.5" cy="6.5" r="4" fill="none" stroke="currentColor" strokeWidth="1.3" />
                <line x1="9.4" y1="9.4" x2="13.2" y2="13.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
              </svg>
            </button>
            <button
              className={`gitlog-toggle${gitLogOpen ? ' active' : ''}`}
              title={t('Git Log')}
              onClick={toggleGitLog}
            >
              <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
                <circle cx="5" cy="3.5" r="2" fill="none" stroke="currentColor" strokeWidth="1.3" />
                <circle cx="11.5" cy="12.5" r="2" fill="none" stroke="currentColor" strokeWidth="1.3" />
                <path d="M5 5.5v3.5a3.5 3.5 0 0 0 3.5 3.5h1" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                <line x1="5" y1="9" x2="5" y2="14.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
              </svg>
            </button>
            <button
              className={`tlog-toggle${transferLogOpen ? ' active' : ''}`}
              title={t('File Transfer')}
              onClick={() => {
                useTransferLogStore.getState().toggleOpen()
                if (useTransferLogStore.getState().open) useFindStore.getState().hide()
              }}
              data-testid="tlog-toggle"
            >
              <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M5.5 13.5v-11M3 5 5.5 2.5 8 5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
                <path d="M10.5 2.5v11M8 11l2.5 2.5L13 11" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
            <button className={`term-toggle${termOpen ? ' active' : ''}`} title={t('Terminal')} onClick={toggleTerm}>
              <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
                <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.3" />
                <path
                  d="M4 6l3 2.5L4 11"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <line x1="8.5" y1="11" x2="12" y2="11" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
              </svg>
            </button>
          </div>}
        </div>
      )}
    </div>
  )
}
