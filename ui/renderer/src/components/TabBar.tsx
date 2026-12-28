/** Таб-бар workspace: вкладки активного проекта. Канбан-вкладки — самые левые, затем
 *  обычные сессии, кнопка «новая сессия», worktree-сессии и кнопка «новый worktree»,
 *  затем файлы/диффы/MCP/навыки/транскрипты. Контекстное меню: закрыть, закрыть другие,
 *  закрыть все: <тип>, слева/справа; для сессий сверху «Переименовать»;
 *  для вкладок с путём — копировать абсолютный и, если путь от корня проекта, относительный. */
import { useEffect, useMemo, useRef, useState } from 'react'
import { projectKey, useSessionsStore, type SessionRow } from '../stores/sessions'
import { useChatStore } from '../stores/chat'
import { parentTabKey, tabId, useCenterProject, useTabsStore, type ProjectTab, type TabKind } from '../stores/tabs'
import { advancedFlag } from '../../../shared/advanced'
import { isPhone } from '../api/web'
import { useFilesStore } from '../stores/files'
import { useDeployStore } from '../stores/deploy'
import { useDeploySyncStore } from '../stores/deploy-sync'
import { useGitStore } from '../stores/git'
import { useGitLabTabLoadStore } from '../stores/gitlab-tab-load'
import { useMrDiffStore } from '../stores/mr-diff'
import { useT } from '../lib/i18n'
import { useEscape } from '../lib/escape'
import { useErrorToastsStore } from '../stores/error-toasts'
import { closeSessionAndSweepWorktree } from '../lib/worktree-cleanup'
import { splitWorktreeHostDir } from '../../../shared/worktree'
import { WORKTREE_ICON, dirName } from './SessionsPanel'
import { renameDialog } from './RenameDialog'
import { copyText } from './LinkChips'
import { baseName } from '../views/git/GitPanel'
import { isWindows } from '../lib/platform'
import { tabClipboardPaths } from '../../../shared/file-paths'

const DOT_CLASS: Record<string, string> = { confirm: 'confirm', question: 'question', busy: 'busy', waiting: 'waiting', idle: 'idle', error: 'error' }

interface MenuState {
  x: number
  y: number
  /** id вкладки: hostId для сессии, tabId для остальных. */
  id: string
  isSession: boolean
  kind: TabKind | 'session'
}

type T = (key: string, params?: Record<string, string | number>) => string

const NEW_SESSION_ICON = (
  <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
    <path
      d="M2 3.5A1.5 1.5 0 0 1 3.5 2h9A1.5 1.5 0 0 1 14 3.5v6a1.5 1.5 0 0 1-1.5 1.5H8.4L5 13.6V11H3.5A1.5 1.5 0 0 1 2 9.5v-6Z"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinejoin="round"
    />
    <path d="M8 4.8v3.4M6.3 6.5h3.4" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
  </svg>
)

export const TAB_ICONS: Record<TabKind, React.JSX.Element> = {
  file: (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3.5 1.5h6L13 5v9.5h-9.5Z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M9.5 1.5V5H13" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    </svg>
  ),
  diff: (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2 2.5h12v11H2Z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M8 2.5v11" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path d="M3.8 8h2.4M10.8 6.8v2.4M9.6 8h2.4" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  ),
  'tool-diff': (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2 2.5h12v11H2Z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M8 2.5v11" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path d="M3.8 8h2.4M10.8 6.8v2.4M9.6 8h2.4" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  ),
  blame: (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3.5 1.5h6L13 5v9.5h-9.5Z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <circle cx="6.4" cy="7.8" r="1.4" fill="none" stroke="currentColor" strokeWidth="1.2" />
      <path d="M4.2 12.4c0-1.2 1-2 2.2-2s2.2.8 2.2 2" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
      <path d="M9.8 7.2h1.6M9.8 9.6h1.6" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  ),
  kanban: (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3.5 2.5v9M8 2.5v5.5M12.5 2.5v11" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  ),
  task: (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3 2.5h10v11H3Z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M5.5 5.5h5M5.5 8h5M5.5 10.5h3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  ),
  mcp: (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2.5 2h11v4.5h-11ZM2.5 9.5h11V14h-11Z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <circle cx="4.7" cy="4.25" r="0.9" fill="currentColor" />
      <circle cx="4.7" cy="11.75" r="0.9" fill="currentColor" />
    </svg>
  ),
  skills: (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M8 1.8l1.6 4.6L14.2 8l-4.6 1.6L8 14.2 6.4 9.6 1.8 8l4.6-1.6Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
    </svg>
  ),
  transcript: (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M2 3.5A1.5 1.5 0 0 1 3.5 2h9A1.5 1.5 0 0 1 14 3.5v6a1.5 1.5 0 0 1-1.5 1.5H8.4L5 13.6V11H3.5A1.5 1.5 0 0 1 2 9.5v-6Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <path d="M5 5.5h6M5 8h4" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  ),
  'db-table': (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <rect x="1.5" y="2.5" width="13" height="11" rx="1" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <line x1="1.5" y1="6" x2="14.5" y2="6" stroke="currentColor" strokeWidth="1.3" />
      <line x1="6" y1="6" x2="6" y2="13.5" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  ),
  'db-console': (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <rect x="1.5" y="2.5" width="13" height="11" rx="1" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path d="M4 6l2.4 2L4 10M8 10.2h4" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  'db-settings': (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <ellipse cx="8" cy="3.8" rx="5.5" ry="2" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path d="M2.5 3.8v8.4c0 1.1 2.46 2 5.5 2s5.5-.9 5.5-2V3.8" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path d="M2.5 8c0 1.1 2.46 2 5.5 2s5.5-.9 5.5-2" fill="none" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  ),
  'deploy-settings': (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 10.5V2.5M4.8 5.7 8 2.5l3.2 3.2" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M2.5 9.5v3c0 .6.4 1 1 1h9c.6 0 1-.4 1-1v-3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  ),
  'remote-file': (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3.5 1.5h6L13 5v9.5h-9.5Z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M8 11.5V7M6.3 8.7 8 7l1.7 1.7" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  'remote-diff': (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2 2.5h12v11H2Z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M8 2.5v11" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path d="M3.8 8h2.4M10.8 6.8v2.4M9.6 8h2.4" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  ),
  'deploy-sync': (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4.5 6.5 2 4l2.5-2.5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M2 4h9.5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <path d="M11.5 9.5 14 12l-2.5 2.5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M14 12H4.5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  ),
  'gitlab-mr': (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="4" cy="3" r="1.5" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="4" cy="13" r="1.5" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="12" cy="8" r="1.5" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path d="M4 4.5v7M4 8h6.4" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  ),
  'gitlab-pipeline': (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="3" cy="8" r="1.5" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="8" cy="8" r="1.5" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="13" cy="8" r="1.5" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path d="M4.5 8h2M9.5 8h2" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  ),
}

export function tabLabel(tab: ProjectTab, t: T): string {
  if (tab.kind === 'file' || tab.kind === 'diff' || tab.kind === 'blame' || tab.kind === 'tool-diff' || tab.kind === 'remote-file' || tab.kind === 'remote-diff' || tab.kind === 'deploy-sync') return tab.title ?? baseName(tab.path ?? '')
  if (tab.kind === 'transcript') return tab.title ?? baseName(tab.path ?? '')
  if (tab.kind === 'kanban') return tab.title ?? t('Kanban')
  if (tab.kind === 'task') return tab.title ?? t('Task')
  if (tab.kind === 'db-table') return tab.title ?? `${tab.schema}.${tab.table}`
  if (tab.kind === 'db-console') return tab.title ?? t('Console')
  if (tab.kind === 'db-settings') return tab.title ?? t('Databases')
  if (tab.kind === 'deploy-settings') return tab.title ?? t('Remote host')
  if (tab.kind === 'gitlab-mr') return tab.iid !== undefined ? `!${tab.iid}${tab.title !== undefined ? ` ${tab.title}` : ''}` : t('Merge request')
  if (tab.kind === 'gitlab-pipeline') return tab.pipelineId !== undefined ? `#${tab.pipelineId}${tab.title !== undefined ? ` ${tab.title}` : ''}` : t('Pipeline')
  return tab.kind === 'mcp' ? t('MCP servers') : t('Skills')
}

function typeLabel(kind: MenuState['kind'], t: T): string {
  switch (kind) {
    case 'session': return t('Sessions')
    case 'file': return t('Files')
    case 'diff': return t('Diffs')
    case 'blame': return t('Blame')
    case 'tool-diff': return t('Diffs')
    case 'mcp': return t('MCP servers')
    case 'skills': return t('Skills')
    case 'kanban': return t('Kanban')
    case 'task': return t('Tasks')
    case 'db-table': return t('Tables')
    case 'db-console': return t('Console')
    case 'db-settings': return t('Databases')
    case 'deploy-settings': return t('Remote host')
    case 'remote-file': return t('Remote files')
    case 'remote-diff': return t('Diffs')
    case 'deploy-sync': return t('Sync')
    case 'gitlab-mr': return t('Merge requests')
    case 'gitlab-pipeline': return t('Pipelines')
    case 'transcript': return t('Transcripts')
  }
}

interface PhoneProjectOption {
  key: string
  name: string
  dir: string
  project: SessionRow['project']
}

function presentName(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? ''
  return trimmed.length > 0 ? trimmed : undefined
}

function phoneSharedProjects(rows: SessionRow[], catalog: readonly SessionRow['project'][] | undefined): PhoneProjectOption[] {
  const order: string[] = []
  const groups = new Map<string, SessionRow[]>()
  for (const row of rows) {
    if (!row.shared) continue
    const key = parentTabKey(row.project)
    const group = groups.get(key)
    if (group === undefined) {
      order.push(key)
      groups.set(key, [row])
    } else {
      group.push(row)
    }
  }
  const named = catalog ?? []
  const out: PhoneProjectOption[] = []
  for (const key of order) {
    const group = groups.get(key)
    if (group === undefined || group.length === 0) continue
    const root = group.find((row) => splitWorktreeHostDir(row.project.dir) === null)?.project
    const first = group[0].project
    let project: SessionRow['project']
    if (root !== undefined) {
      project = root
    } else {
      const wt = splitWorktreeHostDir(first.dir)
      if (wt === null) project = first
      else project = first.name !== undefined ? { kind: first.kind, dir: wt.root, name: first.name } : { kind: first.kind, dir: wt.root }
    }
    const name = presentName(named.find((entry) => projectKey(entry) === key)?.name) ?? presentName(project.name) ?? dirName(project.dir)
    out.push({ key, name, dir: project.dir, project })
  }
  return out
}

function middleClickClosesTab(e: React.MouseEvent, close: () => void): void {
  if (e.button !== 1) return
  const target = e.target
  if (target instanceof Element && target.closest('input, textarea, [contenteditable="true"]') !== null) return
  // Chromium starts middle-button autoscroll on mousedown, not auxclick.
  e.preventDefault()
  if (e.type !== 'auxclick') return
  e.stopPropagation()
  close()
}

export function TabBar({
  phoneBoards = false,
  onPhoneShowBoards,
  onPhoneHideBoards,
  onPhoneBack,
}: {
  phoneBoards?: boolean
  onPhoneShowBoards?: () => void
  onPhoneHideBoards?: () => void
  onPhoneBack?: () => void
} = {}): React.JSX.Element | null {
  const t = useT()
  const activeProjectKey = useTabsStore((s) => s.activeProjectKey)
  const activeHostId = useSessionsStore((s) => s.activeHostId)
  const activeAll = useSessionsStore((s) => s.active)
  const settings = useSessionsStore((s) => s.settings)
  const chatHosts = useChatStore((s) => s.hosts)
  const deploySyncStates = useDeploySyncStore((s) => s.byTab)
  const gitlabLoading = useGitLabTabLoadStore((s) => s.loadingIds)
  const entry = useTabsStore((s) => (s.activeProjectKey !== null ? s.byProject[s.activeProjectKey] : undefined))
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [phoneProjectsOpen, setPhoneProjectsOpen] = useState(false)
  const [wtCreating, setWtCreating] = useState(false)
  const [wtName, setWtName] = useState('')
  const menuRef = useRef<HTMLDivElement | null>(null)
  const centerProject = useCenterProject()

  const phoneProjects = useMemo(() => phoneSharedProjects(activeAll, settings?.projects), [activeAll, settings?.projects])
  const phoneCurrent = isPhone ? (phoneProjects.find((p) => p.key === activeProjectKey) ?? null) : null

  // Фоновые сессии (вкладка закрыта, агент работает) не рисуются вкладками — только строка в панели.
  const sessionRows = activeProjectKey !== null
    ? activeAll.filter((r) => parentTabKey(r.project) === activeProjectKey)
    : []
  const regularRows = sessionRows.filter((r) => splitWorktreeHostDir(r.project.dir) === null)
  const wtRows = sessionRows.filter((r) => splitWorktreeHostDir(r.project.dir) !== null)
  const sessionActive = sessionRows.some((r) => r.hostId === activeHostId) && (entry?.activeId ?? null) === null
  const activeTab = !sessionActive && entry !== undefined ? (entry.tabs.find((tab) => tabId(tab) === entry.activeId) ?? null) : null

  useEffect(() => {
    if (!isPhone || phoneProjects.length === 0) return
    if (activeProjectKey !== null && phoneProjects.some((p) => p.key === activeProjectKey)) return
    const first = phoneProjects[0]
    if (first === undefined) return
    useTabsStore.getState().setActiveProject(first.key)
  }, [activeProjectKey, phoneProjects])

  useEffect(() => {
    if (menu === null) return
    const onDown = (e: MouseEvent): void => {
      if (menuRef.current !== null && !menuRef.current.contains(e.target as Node)) setMenu(null)
    }
    document.addEventListener('mousedown', onDown)
    return () => {
      document.removeEventListener('mousedown', onDown)
    }
  }, [menu])

  useEscape(() => setMenu(null), menu !== null)

  if (!isPhone && activeProjectKey === null) return null

  const closeSession = async (hostId: string, askCleanup = true): Promise<void> => {
    await closeSessionAndSweepWorktree(hostId, askCleanup)
  }

  const baseProject = centerProject === null
    ? null
    : (() => {
        const wt = splitWorktreeHostDir(centerProject.dir)
        return wt !== null ? { kind: centerProject.kind, dir: wt.root } : centerProject
      })()

  const newSession = async (): Promise<void> => {
    const project = isPhone
      ? (phoneProjects.find((p) => p.key === activeProjectKey)?.project ?? null)
      : baseProject
    if (project === null) return
    const ref = await window.piwright.newSession(project)
    useTabsStore.getState().setActiveProject(parentTabKey(project))
    useTabsStore.getState().activateSession(project)
    useSessionsStore.getState().setActive(ref.hostId)
    if (isPhone) onPhoneHideBoards?.()
  }

  const createWorktree = async (): Promise<void> => {
    const name = wtName.trim()
    setWtCreating(false)
    setWtName('')
    if (name.length === 0 || baseProject === null) return
    const result = await window.piwright.worktreeCreate(baseProject, name)
    if (!result.ok || result.dir === null) {
      if (result.error !== null) useErrorToastsStore.getState().push(result.error)
      return
    }
    const project = { kind: baseProject.kind, dir: result.dir }
    const ref = await window.piwright.newSession(project)
    useTabsStore.getState().setActiveProject(parentTabKey(project))
    useTabsStore.getState().activateSession(project)
    useSessionsStore.getState().setActive(ref.hostId)
  }

  const startRename = async (hostId: string, title: string): Promise<void> => {
    setMenu(null)
    const name = await renameDialog({ title: t('Rename session'), initial: title })
    if (name === null) return
    const result = await window.piwright.renameSession(hostId, name)
    if (!result.ok && result.error !== null) useErrorToastsStore.getState().push(result.error)
  }

  const activateTab = (tab: ProjectTab): void => {
    useTabsStore.getState().setActive(tab.project, tabId(tab))
    if (isPhone && (tab.kind === 'kanban' || tab.kind === 'task')) onPhoneHideBoards?.()
    if (tab.kind === 'file') void useFilesStore.getState().openFile(tab.project, tab.path ?? '')
    if (tab.kind === 'diff' && tab.hash === undefined && tab.iid === undefined) void useGitStore.getState().openFile(tab.project, tab.path ?? '')
  }

  const closeTabById = (tab: ProjectTab): void => {
    if (tab.kind === 'file') useFilesStore.getState().closeContent(tab.project, tab.path ?? '')
    if (tab.kind === 'remote-file') useDeployStore.getState().closeRemoteFile(tab.connectionId ?? '', tab.path ?? '')
    if (tab.kind === 'deploy-sync') useDeploySyncStore.getState().reset(tabId(tab))
    if (tab.kind === 'diff' && tab.iid !== undefined) useMrDiffStore.getState().drop(tabId(tab))
    if (tab.kind === 'diff' && tab.hash === undefined && tab.iid === undefined) {
      const git = useGitStore.getState()
      if (git.selectedPath === tab.path) git.closeFile()
    }
    useTabsStore.getState().closeTab(tab.project, tabId(tab))
  }

  const allTabs = entry?.tabs ?? []
  const kanbanTabs = allTabs.filter((tab) => tab.kind === 'task' || (tab.kind === 'kanban' && !isPhone))
  const otherTabs = allTabs.filter((tab) => tab.kind !== 'kanban' && tab.kind !== 'task')

  // Порядок для «слева/справа»: канбан, обычные сессии, worktree-сессии, затем остальные вкладки.
  const orderedIds: string[] = kanbanTabs
    .map(tabId)
    .concat([...regularRows, ...wtRows].map((r) => r.hostId))
    .concat(otherTabs.map(tabId))
  const menuIndex = menu !== null ? orderedIds.indexOf(menu.id) : -1
  const menuTab = menu !== null && !menu.isSession ? entry?.tabs.find((x) => tabId(x) === menu.id) : undefined
  const copyPaths =
    menuTab !== undefined ? tabClipboardPaths(menuTab.project, menuTab.kind, menuTab.path, isWindows) : { absolute: null, relative: null }
  const absoluteCopy = copyPaths.absolute
  const relativeCopy = copyPaths.relative

  const menuAction = (action: 'close' | 'others' | 'type' | 'left' | 'right'): void => {
    if (menu === null) return
    setMenu(null)
    const closeOne = (id: string, askCleanup: boolean): void => {
      if (sessionRows.some((r) => r.hostId === id)) {
        void closeSession(id, askCleanup)
        return
      }
      const tab = entry?.tabs.find((x) => tabId(x) === id)
      if (tab !== undefined) closeTabById(tab)
    }
    if (action === 'close') {
      closeOne(menu.id, true)
      return
    }
    if (action === 'others') {
      for (const id of orderedIds) if (id !== menu.id) closeOne(id, false)
      if (sessionRows.some((r) => r.hostId === menu.id)) useSessionsStore.getState().setActive(menu.id)
      else if (activeTab !== null || entry !== undefined) {
        const tab = entry?.tabs.find((x) => tabId(x) === menu.id)
        if (tab !== undefined) useTabsStore.getState().setActive(tab.project, menu.id)
      }
      return
    }
    if (action === 'type') {
      for (const id of orderedIds) {
        if (menu.kind === 'session') {
          if (sessionRows.some((r) => r.hostId === id)) void closeSession(id, false)
        } else {
          const tab = entry?.tabs.find((x) => tabId(x) === id)
          if (tab !== undefined && tab.kind === menu.kind) closeTabById(tab)
        }
      }
      return
    }
    const range = action === 'left' ? orderedIds.slice(0, menuIndex) : orderedIds.slice(menuIndex + 1)
    for (const id of range) closeOne(id, false)
  }

  const renderProjectTab = (tab: ProjectTab): React.JSX.Element => (
    <div
      key={tabId(tab)}
      className={`tab ${tab.kind}${activeTab !== null && tabId(tab) === tabId(activeTab) ? ' active' : ''}`}
      title={tab.path ?? tabLabel(tab, t)}
      onClick={() => activateTab(tab)}
      onMouseDown={(e) => middleClickClosesTab(e, () => closeTabById(tab))}
      onAuxClick={(e) => middleClickClosesTab(e, () => closeTabById(tab))}
      onContextMenu={(e) => {
        e.preventDefault()
        setMenu({ x: e.clientX, y: e.clientY, id: tabId(tab), isSession: false, kind: tab.kind })
      }}
    >
      <span className="tab-icon">{TAB_ICONS[tab.kind]}</span>
      {tab.kind === 'deploy-sync' && deploySyncStates[tabId(tab)] !== undefined && (
        <span className={`tab-dot sync-${deploySyncStates[tabId(tab)].phase}`} title={deploySyncStates[tabId(tab)].phase} />
      )}
      <span className="tab-name">{tabLabel(tab, t)}</span>
      {(tab.kind === 'gitlab-mr' || tab.kind === 'gitlab-pipeline') && gitlabLoading[tabId(tab)] === true && (
        <span className="tab-loader" data-testid="tab-loader" aria-hidden="true">
          <svg width="12" height="12" viewBox="0 0 16 16">
            <path d="M8 2.2a5.8 5.8 0 1 1-5.2 3.2" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
        </span>
      )}
      <button
        className="icon tab-close"
        title={t('Close tab')}
        onClick={(e) => {
          e.stopPropagation()
          closeTabById(tab)
        }}
      >
        ×
      </button>
    </div>
  )

  const renderSessionTab = (r: (typeof sessionRows)[number]): React.JSX.Element => {
        const unread = chatHosts[r.hostId]?.unread ?? false
        const cls = DOT_CLASS[r.dot] ?? 'idle'
        const off = r.dot === 'idle' && !unread
        return (
          <div
            key={r.hostId}
            className={`tab session${r.hostId === activeHostId && (entry?.activeId ?? null) === null && (!isPhone || activeProjectKey === parentTabKey(r.project)) ? ' active' : ''}`}
            title={r.title}
            onClick={() => {
              if (isPhone) {
                onPhoneHideBoards?.()
                useTabsStore.getState().setActiveProject(parentTabKey(r.project))
                useTabsStore.getState().activateSession(r.project)
                useSessionsStore.getState().setActive(r.hostId)
                return
              }
              useTabsStore.getState().activateSession(r.project)
              useSessionsStore.getState().setActive(r.hostId)
            }}
            onMouseDown={(e) => middleClickClosesTab(e, () => { void closeSession(r.hostId) })}
            onAuxClick={(e) => middleClickClosesTab(e, () => { void closeSession(r.hostId) })}
            onContextMenu={(e) => {
              e.preventDefault()
              setMenu({ x: e.clientX, y: e.clientY, id: r.hostId, isSession: true, kind: 'session' })
            }}
          >
            <span className={`dot ${cls}${off ? ' dot-off' : ''}`} />
            <span className="tab-name">{r.title}</span>
            <button
              className="icon tab-close"
              title={t('Close session')}
              onClick={(e) => {
                e.stopPropagation()
                void closeSession(r.hostId)
              }}
            >
              ×
            </button>
          </div>
        )
  }

  const kanbanOn = settings !== null && advancedFlag(settings, centerProject, 'kanbanEnabled')
  const showPhoneBack = isPhone && (phoneBoards || activeTab?.kind === 'kanban' || activeTab?.kind === 'task')

  return (
    <div className="tab-bar">
      {isPhone && phoneCurrent !== null && (
        <div className="menu-wrap phone-project-wrap">
          <button
            type="button"
            className={`phone-project${phoneProjectsOpen ? ' raised' : ''}`}
            title={phoneProjects.length > 1 ? t('Switch project') : phoneCurrent.dir}
            onClick={() => {
              if (phoneProjects.length > 1) setPhoneProjectsOpen((v) => !v)
            }}
          >
            <span className="phone-project-name">{phoneCurrent.name}</span>
            {phoneProjects.length > 1 && <span className="branch-chevron">▾</span>}
          </button>
          {phoneProjectsOpen && phoneProjects.length > 1 && <div className="popup-overlay" onClick={() => setPhoneProjectsOpen(false)} />}
          {phoneProjectsOpen && phoneProjects.length > 1 && (
            <div className="project-menu phone-project-menu">
              {phoneProjects.map((p) => (
                <button
                  key={p.key}
                  type="button"
                  className={`project-menu-item${p.key === activeProjectKey ? ' current' : ''}`}
                  onClick={() => {
                    setPhoneProjectsOpen(false)
                    useTabsStore.getState().setActiveProject(p.key)
                    onPhoneHideBoards?.()
                  }}
                >
                  <span className="hdr-item-name">{p.name}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {showPhoneBack && (
        <button type="button" className="icon tab-add" title={t('Back to chat')} onClick={() => onPhoneBack?.()}>
          <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M10.5 3.5 6 8l4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      )}
      {kanbanTabs.map(renderProjectTab)}
      {(isPhone ? sessionRows : regularRows).map(renderSessionTab)}
      <button className="icon tab-add" title={t('New session')} onClick={() => void newSession()}>
        {NEW_SESSION_ICON}
      </button>
      {isPhone && kanbanOn && (
        <button
          type="button"
          className={`icon tab-add${phoneBoards ? ' active' : ''}`}
          title={t('Kanban')}
          onClick={() => (phoneBoards ? onPhoneHideBoards?.() : onPhoneShowBoards?.())}
        >
          <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
            <rect x="1.5" y="2.5" width="3.6" height="11" rx="1" fill="none" stroke="currentColor" strokeWidth="1.3" />
            <rect x="6.2" y="2.5" width="3.6" height="8" rx="1" fill="none" stroke="currentColor" strokeWidth="1.3" />
            <rect x="10.9" y="2.5" width="3.6" height="11" rx="1" fill="none" stroke="currentColor" strokeWidth="1.3" />
          </svg>
        </button>
      )}
      {!isPhone && wtRows.map(renderSessionTab)}
      {!isPhone && (wtCreating ? (
        <input
          autoFocus
          className="tab-add-input"
          value={wtName}
          placeholder={t('worktree name')}
          onChange={(e) => setWtName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void createWorktree()
            if (e.key === 'Escape') {
              e.stopPropagation()
              setWtCreating(false)
              setWtName('')
            }
          }}
        />
      ) : (
        <button className="icon tab-add" title={t('New worktree')} onClick={() => setWtCreating(true)}>
          {WORKTREE_ICON}
        </button>
      ))}
      {!isPhone && otherTabs.map(renderProjectTab)}
      {menu !== null && (
        <div className="tab-menu" style={{ left: menu.x, top: menu.y }} ref={menuRef}>
          {menu.isSession && (
            <button
              className="tab-menu-item"
              onClick={() => void startRename(menu.id, sessionRows.find((r) => r.hostId === menu.id)?.title ?? '')}
            >
              {t('Rename')}
            </button>
          )}
          {menu.isSession && (
            <button
              className="tab-menu-item"
              onClick={() => {
                setMenu(null)
                const row = sessionRows.find((r) => r.hostId === menu.id)
                if (row !== undefined && row.sessionId !== '') copyText(`session:${row.sessionId}`)
              }}
            >
              {t('Copy session link')}
            </button>
          )}
          {absoluteCopy !== null && (
            <button
              className="tab-menu-item"
              onClick={() => {
                void copyText(absoluteCopy)
                setMenu(null)
              }}
            >
              {t('Copy path')}
            </button>
          )}
          {relativeCopy !== null && (
            <button
              className="tab-menu-item"
              onClick={() => {
                void copyText(relativeCopy)
                setMenu(null)
              }}
            >
              {t('Copy relative path')}
            </button>
          )}
          <button className="tab-menu-item" onClick={() => menuAction('close')}>{t('Close')}</button>
          <button className="tab-menu-item" onClick={() => menuAction('others')}>{t('Close others')}</button>
          <button className="tab-menu-item" onClick={() => menuAction('type')}>
            {t('Close all: {type}', { type: typeLabel(menu.kind, t) })}
          </button>
          <button className="tab-menu-item" onClick={() => menuAction('left')}>{t('Close all left')}</button>
          <button className="tab-menu-item" onClick={() => menuAction('right')}>{t('Close all right')}</button>
        </div>
      )}
    </div>
  )
}
