import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { useChatStore } from '../stores/chat'
import { HISTORY_PREVIEW_LIMIT, projectKey, useSessionsStore } from '../stores/sessions'
import { parentTabKey, useTabsStore } from '../stores/tabs'
import { useLang, useT } from '../lib/i18n'
import { isWindows } from '../lib/platform'
import { canReveal, isWeb } from '../api/web'
import { closeSessionAndSweepWorktree } from '../lib/worktree-cleanup'
import { persistPanel } from '../stores/panels-prefs'
import { grantProjectTrust } from '../lib/project-trust'
import { useErrorToastsStore } from '../stores/error-toasts'
import { confirmDialog } from './ConfirmDialog'
import { SshProjectDialog } from './SshProjectDialog'
import { LocalDirDialog } from './LocalDirDialog'
import { renameDialog } from './RenameDialog'
import { sameProjectDir, splitWorktreeHostDir } from '../../../shared/worktree'
import type { BackendMode, ProjectEntry, SessionSummary } from '../../../shared/ipc-contracts'

const DOT_CLASS: Record<string, string> = {
  confirm: 'confirm',
  question: 'question',
  busy: 'busy',
  waiting: 'waiting',
  idle: 'idle',
  error: 'error'
}

export function dirName(dir: string): string {
  const parts = dir.replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || dir
}

export function kindLabel(kind: BackendMode): string {
  return kind === 'wsl' ? 'WSL' : kind === 'ssh' ? 'SSH' : isWindows ? 'Win' : 'Local'
}

function AddProjectControl({ onDone }: { onDone: () => void }): React.JSX.Element {
  const t = useT()
  const addProject = useSessionsStore((s) => s.addProject)
  const settings = useSessionsStore((s) => s.settings)
  const [busy, setBusy] = useState(false)
  const [sshOpen, setSshOpen] = useState(false)
  const [localOpen, setLocalOpen] = useState(false)
  const [trust, setTrust] = useState(false)

  const pick = async (kind: BackendMode): Promise<void> => {
    // Веб-режим: нативного диалога нет — папка на сервере выбирается обзором по RPC.
    if (isWeb) {
      setLocalOpen(true)
      return
    }
    const wantTrust = trust
    setBusy(true)
    const result = await window.piwright.chooseProjectDir(kind)
    setBusy(false)
    onDone()
    if (result.ok && result.dir !== null) {
      if (wantTrust && (kind === 'native' || kind === 'wsl')) await grantProjectTrust(kind, result.dir)
      await addProject({ kind, dir: result.dir })
    }
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onDone()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onDone])

  const servers = settings?.sshServers ?? []

  return (
    <div className="files-rename-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onDone() }}>
      <div className="files-rename-box">
        <div className="files-rename-title">{t('Add project')}</div>
        <div className="add-project">
          <button disabled={busy} onClick={() => void pick('native')}>{isWindows ? 'Win' : 'Local'}</button>
          {isWindows && !isWeb && <button disabled={busy} onClick={() => void pick('wsl')}>WSL</button>}
          <button disabled={busy} onClick={() => setSshOpen(true)}>SSH</button>
        </div>
        {!isWeb && (
          <label className="add-project-trust">
            <input type="checkbox" checked={trust} disabled={busy} onChange={(e) => setTrust(e.target.checked)} />
            {t('Trust the project')}
          </label>
        )}
        <div className="files-rename-actions">
          <button onClick={onDone}>{t('Cancel')}</button>
        </div>
        {sshOpen && (
          <SshProjectDialog
            servers={servers}
            onDone={onDone}
            onClose={() => setSshOpen(false)}
          />
        )}
        {localOpen && <LocalDirDialog kind="native" onDone={onDone} onClose={() => setLocalOpen(false)} />}
      </div>
    </div>
  )
}

function HistoryItem({
  project,
  summary,
  children,
  subOpen,
  onToggleSub,
  onDelete
}: {
  project: ProjectEntry
  summary: SessionSummary
  children: SessionSummary[]
  subOpen: boolean
  onToggleSub: () => void
  onDelete: () => void
}): React.JSX.Element {
  const t = useT()
  const lang = useLang()
  const openSession = async (): Promise<void> => {
    const result = await window.piwright.openSession(project, summary.path, summary.title)
    if (!result.ok) {
      if (result.error !== null) useErrorToastsStore.getState().push(result.error)
      return
    }
    useTabsStore.getState().setActiveProject(parentTabKey(project))
    useTabsStore.getState().activateSession(project)
    useSessionsStore.getState().setActive(result.hostId)
  }
  return (
    <div className="history-item" title={summary.title} onClick={() => void openSession()}>
      {children.length > 0 ? (
        <button
          className="icon sub-toggle"
          title={t('Subagent sessions')}
          onClick={(e) => {
            e.stopPropagation()
            onToggleSub()
          }}
        >
          {subOpen ? '▾' : '▸'}
        </button>
      ) : (
        <span className="sub-toggle" />
      )}
      <span className="history-title">{summary.title}</span>
      <span className="history-date">
        {new Date(summary.lastActivityEpochMs).toLocaleString(lang === 'ru' ? 'ru-RU' : 'en-US', {
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit'
        })}
      </span>
      <button
        className="icon remove"
        title={t('Delete session from disk')}
        onClick={(e) => {
          e.stopPropagation()
          onDelete()
        }}
      >
        ×
      </button>
    </div>
  )
}

function TranscriptItem({ project, summary, onOpen }: { project: ProjectEntry; summary: SessionSummary; onOpen: (summary: SessionSummary) => void }): React.JSX.Element {
  const lang = useLang()
  const t = useT()
  const openChat = async (): Promise<void> => {
    const result = await window.piwright.openSession(project, summary.path, summary.title)
    if (!result.ok) {
      if (result.error !== null) useErrorToastsStore.getState().push(result.error)
      return
    }
    useTabsStore.getState().setActiveProject(parentTabKey(project))
    useTabsStore.getState().activateSession(project)
    useSessionsStore.getState().setActive(result.hostId)
  }
  return (
    <div className="history-item sub" title={summary.title} onClick={() => onOpen(summary)}>
      <span className="history-title">{summary.title}</span>
      <span className="history-date">
        {new Date(summary.lastActivityEpochMs).toLocaleString(lang === 'ru' ? 'ru-RU' : 'en-US', {
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit'
        })}
      </span>
      <button
        className="icon chat-open"
        title={t('Open in chat')}
        onClick={(e) => {
          e.stopPropagation()
          void openChat()
        }}
      >
        <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M7 4.5v15l13-7.5z" fill="currentColor" />
        </svg>
      </button>
    </div>
  )
}

export function SessionDot({ hostId, dot }: { hostId: string; dot: import('../../../shared/ipc-contracts').SessionDot }): React.JSX.Element {
  const unread = useChatStore((s) => s.hosts[hostId]?.unread ?? false)
  const cls = DOT_CLASS[dot] ?? 'idle'
  const off = dot === 'idle' && !unread
  return <span className={`dot ${cls}${off ? ' dot-off' : ''}`} />
}

export const WORKTREE_ICON = (
  <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="4.5" cy="3.5" r="2" fill="none" stroke="currentColor" strokeWidth="1.3" />
    <circle cx="11.5" cy="4.5" r="2" fill="none" stroke="currentColor" strokeWidth="1.3" />
    <path
      d="M4.5 5.5v9M11.5 6.5v.9c0 1.6-1.2 2.6-2.8 2.6H4.5"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
    />
  </svg>
)

function ProjectRow({
  row,
  query,
  index,
  dragging,
  canDrag,
  onDragStart,
  onDragEnd
}: {
  row: import('../stores/sessions').ProjectRow
  query: string
  index: number
  dragging: boolean
  canDrag: boolean
  onDragStart: (e: React.DragEvent) => void
  onDragEnd: () => void
}): React.JSX.Element {
  const key = projectKey(row.project)
  const expanded = useSessionsStore((s) => s.expanded[key] ?? false)
  const isActiveProject = useTabsStore((s) => s.activeProjectKey === key)
  const activeHostId = useSessionsStore((s) => s.activeHostId)
  const activeAll = useSessionsStore((s) => s.active)
  const active = useMemo(
    () =>
      activeAll.filter((r) => {
        if (projectKey(r.project) === key) return true
        const wt = splitWorktreeHostDir(r.project.dir)
        return wt !== null && sameProjectDir(wt.root, row.project.dir)
      }),
    [activeAll, key, row.project.dir]
  )
  const unreadCount = useChatStore((s) =>
    active.reduce((n, r) => (r.dot === 'idle' && (s.hosts[r.hostId]?.unread ?? false) ? n + 1 : n), 0)
  )
  const busyCount = useMemo(() => active.filter((r) => r.dot === 'busy').length, [active])
  const attentionCount = useMemo(() => active.filter((r) => r.dot === 'confirm' || r.dot === 'question').length, [active])
  const toggleExpanded = useSessionsStore((s) => s.toggleExpanded)
  const removeProject = useSessionsStore((s) => s.removeProject)
  const renameProject = useSessionsStore((s) => s.renameProject)
  const refreshHistory = useSessionsStore((s) => s.refreshHistory)
  const setShowAll = useSessionsStore((s) => s.setShowAll)
  const t = useT()
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useRef<HTMLSpanElement | null>(null)
  const [subOpen, setSubOpen] = useState<Record<string, boolean>>({})
  const [wtCreating, setWtCreating] = useState(false)
  const [wtName, setWtName] = useState('')

  const openTranscript = (summary: SessionSummary): void => {
    useTabsStore.getState().openTranscript(row.project, summary)
  }

  const newSession = async (): Promise<void> => {
    const ref = await window.piwright.newSession(row.project)
    useTabsStore.getState().setActiveProject(parentTabKey(row.project))
    useTabsStore.getState().activateSession(row.project)
    useSessionsStore.getState().setActive(ref.hostId)
    if (!expanded) toggleExpanded(key)
  }

  const createWorktree = async (): Promise<void> => {
    const name = wtName.trim()
    setWtCreating(false)
    setWtName('')
    if (name.length === 0) return
    const result = await window.piwright.worktreeCreate(row.project, name)
    if (!result.ok || result.dir === null) {
      if (result.error !== null) useErrorToastsStore.getState().push(result.error)
      return
    }
    const ref = await window.piwright.newSession({ kind: row.project.kind, dir: result.dir })
    useTabsStore.getState().setActiveProject(parentTabKey({ kind: row.project.kind, dir: result.dir }))
    useTabsStore.getState().activateSession({ kind: row.project.kind, dir: result.dir })
    useSessionsStore.getState().setActive(ref.hostId)
    if (!expanded) toggleExpanded(key)
  }

  const closeSession = async (hostId: string): Promise<void> => {
    await closeSessionAndSweepWorktree(hostId)
  }

  const deleteHistory = async (summary: SessionSummary): Promise<void> => {
    const answer = await confirmDialog({
      message: t('Delete session "{title}" from disk?\n\nIts session file will be removed permanently.', { title: summary.title }),
      confirmLabel: t('Delete'),
      danger: true
    })
    if (!answer) return
    const result = await window.piwright.deleteHistorySession(row.project, summary.path)
    if (!result.ok && result.error !== null) useErrorToastsStore.getState().push(result.error)
    void refreshHistory(row.project)
  }

  const startSessionRename = async (hostId: string, title: string): Promise<void> => {
    const name = await renameDialog({ title: t('Rename session'), initial: title })
    if (name === null) return
    const result = await window.piwright.renameSession(hostId, name)
    if (!result.ok && result.error !== null) useErrorToastsStore.getState().push(result.error)
  }

  const toggleSub = (path: string): void => {
    setSubOpen((prev) => ({ ...prev, [path]: !prev[path] }))
    void refreshHistory(row.project)
  }

  const activeIds = useMemo(() => new Set(active.map((r) => r.sessionId).filter((id): id is string => id !== null)), [active])

  /** Открыть вкладку сессии (клик по строке и play-иконка фоновой сессии — одно и то же). */
  const openSessionRow = (s: (typeof active)[number]): void => {
    useTabsStore.getState().setActiveProject(parentTabKey(s.project))
    useTabsStore.getState().activateSession(s.project)
    useSessionsStore.getState().setActive(s.hostId)
  }

  const q = query.trim().toLowerCase()
  const matches = (title: string): boolean => q === '' || title.toLowerCase().includes(q)
  const activeFiltered = q === '' ? active : active.filter((r) => r.title.toLowerCase().includes(q))
  const topLevel = row.history.filter(
    (h) => h.parentSession === null && !activeIds.has(h.id) && (q === '' || h.title.toLowerCase().includes(q))
  )
  const childrenOf = useMemo(() => {
    const map = new Map<string, SessionSummary[]>()
    for (const h of row.history) {
      if (h.parentSession === null) continue
      const list = map.get(h.parentSession)
      if (list !== undefined) list.push(h)
      else map.set(h.parentSession, [h])
    }
    return map
  }, [row.history])
  const visible = q !== '' || (row.showAllHistory && row.historyComplete) ? topLevel : topLevel.slice(0, HISTORY_PREVIEW_LIMIT)
  const collapseVisible = q === '' && row.showAllHistory && (row.historyTruncated || topLevel.length > HISTORY_PREVIEW_LIMIT)

  const projectName = row.project.name ?? dirName(row.project.dir)

  const startProjRename = async (): Promise<void> => {
    const name = await renameDialog({ title: t('Rename'), initial: projectName })
    if (name === null || name === projectName) return
    await renameProject(row.project, name)
  }

  const removeProjectWithConfirm = async (): Promise<void> => {
    const answer = await confirmDialog({
      message: t('Remove project "{name}" from the list?\n\nThe folder and its sessions stay on disk. You can add it back anytime.', {
        name: projectName
      }),
      confirmLabel: t('Remove project'),
      danger: true
    })
    if (!answer) return
    useTabsStore.getState().forgetProject(projectKey(row.project))
    await removeProject(row.project)
  }

  useEffect(() => {
    if (!menuOpen) return
    const onDown = (e: MouseEvent): void => {
      if (menuRef.current !== null && !menuRef.current.contains(e.target as Node)) setMenuOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setMenuOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [menuOpen])

  if (q !== '' && activeFiltered.length === 0 && topLevel.length === 0) return <></>

  return (
    <div className={`project${isActiveProject ? ' active' : ''}${dragging ? ' dragging' : ''}`} data-project-index={index}>
      <div
        className="project-row"
        draggable={canDrag}
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
      >
        <button className="expand" onClick={() => toggleExpanded(key)}>{expanded ? '▾' : '▸'}</button>
        <span className="project-name" title={row.project.dir} onClick={() => useTabsStore.getState().setActiveProject(key)}>{projectName}</span>
        <span className="kind-badge">{kindLabel(row.project.kind)}</span>
        <span className="spacer" />
        <button className="icon" title={t('New worktree')} onClick={() => setWtCreating(true)}>{WORKTREE_ICON}</button>
        <button className="icon" title={t('New session')} onClick={() => void newSession()}>+</button>
        <span className="menu-wrap" ref={menuRef}>
          <button className="icon" title={t('Project menu')} onClick={() => setMenuOpen((v) => !v)}>⋯</button>
          {menuOpen && (
            <div className="project-menu">
              {(row.project.kind === 'native' || row.project.kind === 'wsl') && (
                <button
                  className="project-menu-item"
                  onClick={() => {
                    setMenuOpen(false)
                    useSessionsStore.getState().openProjectSettings(row.project)
                  }}
                >
                  <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
                    <path
                      d="M9.4 1.1c-.4-1.4-2.4-1.4-2.8 0l-.1.3a1.5 1.5 0 0 1-2.1.9l-.3-.2c-1.3-.7-2.7.7-2 2l.2.3a1.5 1.5 0 0 1-.9 2.1l-.3.1c-1.4.4-1.4 2.4 0 2.8l.3.1a1.5 1.5 0 0 1 .9 2.1l-.2.3c-.7 1.3.7 2.7 2 2l.3-.2a1.5 1.5 0 0 1 2.1.9l.1.3c.4 1.4 2.4 1.4 2.8 0l.1-.3a1.5 1.5 0 0 1 2.1-.9l.3.2c1.3.7 2.7-.7 2-2l-.2-.3a1.5 1.5 0 0 1 .9-2.1l.3-.1c1.4-.4 1.4-2.4 0-2.8l-.3-.1a1.5 1.5 0 0 1-.9-2.1l.2-.3c.7-1.3-.7-2.7-2-2l-.3.2a1.5 1.5 0 0 1-2.1-.9l-.1-.3zM8 10.9a2.9 2.9 0 1 1 0-5.8 2.9 2.9 0 0 1 0 5.8z"
                      fill="currentColor"
                    />
                  </svg>
                  {t('Settings')}
                </button>
              )}
              <button
                className="project-menu-item"
                onClick={() => {
                  setMenuOpen(false)
                  void startProjRename()
                }}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M11.2 2.3l2.5 2.5L5.5 13H3v-2.5z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
                </svg>
                {t('Rename')}
              </button>
              {canReveal && (
              <button
                className="project-menu-item"
                onClick={() => {
                  setMenuOpen(false)
                  void window.piwright.revealProject(row.project)
                }}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
                  <path
                    d="M2 4.5c0-.6.4-1 1-1h3l1.5 1.5H13c.6 0 1 .4 1 1v6c0 .6-.4 1-1 1H3c-.6 0-1-.4-1-1z"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.3"
                  />
                </svg>
                {t('Show in folder')}
              </button>
              )}
              <div className="project-menu-sep" />
              <button
                className="project-menu-item danger"
                onClick={() => {
                  setMenuOpen(false)
                  void removeProjectWithConfirm()
                }}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
                  <path
                    d="M3 4.5h10M6.5 4.5V3h3v1.5M5 4.5l.6 8.5h4.8l.6-8.5M6.8 7v3.5M9.2 7v3.5"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.3"
                    strokeLinecap="round"
                  />
                </svg>
                {t('Remove project')}
              </button>
            </div>
          )}
        </span>
      </div>
      {!expanded && unreadCount + busyCount + attentionCount > 0 && (
        <div className="project-badges" onClick={() => toggleExpanded(key)}>
          {unreadCount > 0 && <span className="proj-badge green" title={t('Unread turns')}>{unreadCount}</span>}
          {busyCount > 0 && <span className="proj-badge busy" title={t('Working')}>{busyCount}</span>}
          {attentionCount > 0 && <span className="proj-badge attention" title={t('Need your answer')}>{attentionCount}</span>}
        </div>
      )}
      {(expanded || q !== '') && (
        <div className="project-children">
          {wtCreating && (
            <div className="session-row">
              <input
                autoFocus
                value={wtName}
                placeholder={t('worktree name')}
                onChange={(e) => setWtName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void createWorktree()
                  if (e.key === 'Escape') {
                    setWtCreating(false)
                    setWtName('')
                  }
                }}
                onBlur={() => {
                  setWtCreating(false)
                  setWtName('')
                }}
              />
            </div>
          )}
          {activeFiltered.map((s) => {
            const wt = splitWorktreeHostDir(s.project.dir)
            const sub = s.sessionFile !== null ? (childrenOf.get(s.sessionFile) ?? []) : []
            return (
              <div key={s.hostId}>
                <div
                  className={`session-row${s.hostId === activeHostId ? ' current' : ''}`}
                  onClick={() => openSessionRow(s)}
                >
                  <SessionDot hostId={s.hostId} dot={s.dot} />
                  {sub.length > 0 ? (
                    <button
                      className="icon sub-toggle"
                      title={t('Subagent sessions')}
                      onClick={(e) => {
                        e.stopPropagation()
                        toggleSub(s.sessionFile!)
                      }}
                    >
                      {subOpen[s.sessionFile!] ? '▾' : '▸'}
                    </button>
                  ) : (
                    <span className="sub-toggle" />
                  )}
                  <span className="session-title" onDoubleClick={() => void startSessionRename(s.hostId, s.title)}>{s.title}</span>
                  {wt !== null && <span className="kind-badge" title={s.project.dir}>{wt.name}</span>}
                  <span className="spacer" />
                  <button className="icon" title={t('Rename (or double-click title)')} onClick={() => void startSessionRename(s.hostId, s.title)}>✎</button>
                  <button className="icon remove" title={t('Close session')} onClick={() => void closeSession(s.hostId)}>×</button>
                </div>
                {sub.length > 0 && subOpen[s.sessionFile!] &&
                  sub.filter((c) => matches(c.title)).map((c) => <TranscriptItem key={c.path} project={row.project} summary={c} onOpen={openTranscript} />)}
              </div>
            )
          })}
          {q === '' && active.length === 0 && <div className="panel-hint">{t('no active sessions')}</div>}
          <div className="history-head">
            {t('History')}
            {collapseVisible && (
              <button className="show-all" onClick={() => setShowAll(key, false)}>{t('Show less')}</button>
            )}
          </div>
          {row.historyLoading && visible.length === 0 && <div className="panel-hint">{t('loading…')}</div>}
          {!row.historyLoading && topLevel.length === 0 && <div className="panel-hint">{t('no past sessions')}</div>}
          {visible.map((h) => (
            <div key={h.path}>
              <HistoryItem
                project={row.project}
                summary={h}
                children={childrenOf.get(h.path) ?? []}
                subOpen={subOpen[h.path] ?? false}
                onToggleSub={() => toggleSub(h.path)}
                onDelete={() => void deleteHistory(h)}
              />
              {subOpen[h.path] &&
                (childrenOf.get(h.path) ?? []).filter((c) => matches(c.title)).map((c) => <TranscriptItem key={c.path} project={row.project} summary={c} onOpen={openTranscript} />)}
            </div>
          ))}
          {row.historyLoading && visible.length > 0 && <div className="panel-hint">{t('loading…')}</div>}
          {q === '' && (row.historyTruncated || topLevel.length > HISTORY_PREVIEW_LIMIT) && (
            <button className="show-all" onClick={() => setShowAll(key, !row.showAllHistory)}>
              {row.showAllHistory
                ? t('Show less')
                : row.historyComplete
                  ? t('Show all ({count})', { count: topLevel.length })
                  : t('Show all')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

export function SessionsPanel(): React.JSX.Element {
  const projects = useSessionsStore((s) => s.projects)
  const width = useSessionsStore((s) => s.sidebarWidth)
  const setSidebarWidth = useSessionsStore((s) => s.setSidebarWidth)
  const setSidebarCollapsed = useSessionsStore((s) => s.setSidebarCollapsed)
  const t = useT()
  const [adding, setAdding] = useState(false)
  const [query, setQuery] = useState('')
  // Panel search must see history of collapsed projects, so load every full catalog.
  useEffect(() => {
    if (query.trim() === '') return
    for (const row of projects) useSessionsStore.getState().ensureFullHistory(projectKey(row.project))
  }, [query, projects])
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const [dragKey, setDragKey] = useState<string | null>(null)
  const [dropIndex, setDropIndex] = useState<number | null>(null)
  const dragKeyRef = useRef<string | null>(null)
  const dropIndexRef = useRef<number | null>(null)

  const projectDragStart = (key: string) => (e: React.DragEvent): void => {
    e.dataTransfer.setData('text/plain', key)
    e.dataTransfer.effectAllowed = 'move'
    dragKeyRef.current = key
    setDragKey(key)
  }

  const projectDragEnd = (): void => {
    dragKeyRef.current = null
    dropIndexRef.current = null
    setDragKey(null)
    setDropIndex(null)
  }

  const bodyDragOver = (e: React.DragEvent): void => {
    if (dragKeyRef.current === null || bodyRef.current === null) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    const els = Array.from(bodyRef.current.querySelectorAll<HTMLElement>('[data-project-index]'))
    let index = els.length
    for (let i = 0; i < els.length; i += 1) {
      const rect = els[i].getBoundingClientRect()
      if (e.clientY < rect.top + rect.height / 2) {
        index = Number(els[i].dataset.projectIndex)
        break
      }
    }
    dropIndexRef.current = index
    setDropIndex(index)
  }

  const bodyDragLeave = (e: React.DragEvent): void => {
    const body = e.currentTarget as HTMLElement
    if (e.relatedTarget instanceof Node && body.contains(e.relatedTarget)) return
    dropIndexRef.current = null
    setDropIndex(null)
  }

  const bodyDrop = (e: React.DragEvent): void => {
    e.preventDefault()
    const key = dragKeyRef.current ?? e.dataTransfer.getData('text/plain')
    const index = dropIndexRef.current
    projectDragEnd()
    if (key.length === 0 || index === null) return
    useSessionsStore.getState().moveProject(key, index)
  }

  const collapse = (): void => {
    setSidebarCollapsed(true)
    persistPanel('sessions', { open: false })
  }

  const startResize = (down: React.MouseEvent): void => {
    down.preventDefault()
    const move = (e: MouseEvent): void => setSidebarWidth(e.clientX)
    const up = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
      persistPanel('sessions', { width: useSessionsStore.getState().sidebarWidth })
    }
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'col-resize'
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  return (
    <aside className="sessions-panel" style={{ width, minWidth: width }}>
      <div className="sessions-resizer" onMouseDown={startResize} />
      <div className="panel-head">
        <span>{t('Projects')}</span>
        <span className="spacer" />
        <button className="icon" title={t('Add project')} onClick={() => setAdding(true)}>+</button>
        {adding && <AddProjectControl onDone={() => setAdding(false)} />}
        <button className="icon" title={t('Collapse panel')} onClick={collapse}>−</button>
      </div>
      <div className="panel-search">
        <input
          value={query}
          placeholder={t('Search sessions…')}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setQuery('')
          }}
        />
      </div>
      <div className="panel-body" ref={bodyRef} onDragOver={bodyDragOver} onDragLeave={bodyDragLeave} onDrop={bodyDrop}>
        {projects.length === 0 && <div className="panel-hint">{t('Add a project to start')}</div>}
        {projects.map((row, i) => {
          const key = projectKey(row.project)
          return (
            <Fragment key={key}>
              {dropIndex === i && <div className="project-drop-line" />}
              <ProjectRow
                row={row}
                query={query}
                index={i}
                dragging={dragKey === key}
                canDrag={query === ''}
                onDragStart={projectDragStart(key)}
                onDragEnd={projectDragEnd}
              />
            </Fragment>
          )
        })}
        {dropIndex === projects.length && <div className="project-drop-line" />}
      </div>
    </aside>
  )
}
