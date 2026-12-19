import { Fragment, useMemo, useRef, useState } from 'react'
import { useChatStore } from '../stores/chat'
import { useSessionsStore, type SessionRow } from '../stores/sessions'
import { parentTabKey, useTabsStore } from '../stores/tabs'
import { useT } from '../lib/i18n'
import { persistPanel } from '../stores/panels-prefs'
import { useLeftRailStore } from '../stores/left-rail'
import { SessionDot } from './SessionsPanel'
import { STATUS_GROUP_BADGE, STATUS_GROUP_IDS, orderedStatusGroups, statusGroupOf, type StatusGroupId } from '../lib/status-groups'
import { closeSessionAndSweepWorktree } from '../lib/worktree-cleanup'
import type { ProjectEntry } from '../../../shared/ipc-contracts'

const GROUP_LABEL: Record<StatusGroupId, string> = {
  error: 'Errors',
  active: 'Active',
  waiting: 'Waiting for subagents',
  unread: 'Unread',
  read: 'Read'
}

function dirName(dir: string): string {
  const parts = dir.replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || dir
}

function projectNameOf(project: ProjectEntry): string {
  return project.name ?? dirName(project.dir)
}

/** Панель «Сессии по статусам»: все активные сессии, сгруппированные по статусу.
 *  Группы сворачиваются (в свёрнутом виде — цветной бейдж со счётчиком) и
 *  переставляются вертикально drag-and-drop; порядок и свёрнутость — в настройках. */
export function StatusSessionsPanel(): React.JSX.Element {
  const t = useT()
  const activeAll = useSessionsStore((s) => s.active)
  const activeHostId = useSessionsStore((s) => s.activeHostId)
  const hosts = useChatStore((s) => s.hosts)
  const width = useSessionsStore((s) => s.sidebarWidth)
  const setSidebarWidth = useSessionsStore((s) => s.setSidebarWidth)
  const settings = useSessionsStore((s) => s.settings)

  const groups = useMemo(() => {
    const map = new Map<StatusGroupId, SessionRow[]>(STATUS_GROUP_IDS.map((id) => [id, []]))
    for (const row of activeAll) {
      const unread = hosts[row.hostId]?.unread ?? false
      map.get(statusGroupOf(row, unread))!.push(row)
    }
    return map
  }, [activeAll, hosts])

  const order = useMemo(() => orderedStatusGroups(settings?.statusGroupOrder), [settings?.statusGroupOrder])
  const collapsed = settings?.statusGroupsCollapsed ?? {}

  const saveSettings = (patch: Parameters<typeof window.piwright.setSettings>[0]): void => {
    void window.piwright.setSettings(patch).then((saved) => useSessionsStore.getState().setSettings(saved))
  }

  const toggleGroup = (id: StatusGroupId): void => {
    saveSettings({ statusGroupsCollapsed: { ...collapsed, [id]: !(collapsed[id] ?? false) } })
  }

  const openSessionRow = (s: SessionRow): void => {
    useTabsStore.getState().setActiveProject(parentTabKey(s.project))
    useTabsStore.getState().activateSession(s.project)
    useSessionsStore.getState().setActive(s.hostId)
  }

  const bodyRef = useRef<HTMLDivElement | null>(null)
  const [dragKey, setDragKey] = useState<StatusGroupId | null>(null)
  const [dropIndex, setDropIndex] = useState<number | null>(null)
  const dragKeyRef = useRef<StatusGroupId | null>(null)
  const dropIndexRef = useRef<number | null>(null)

  const dragStart = (id: StatusGroupId) => (e: React.DragEvent): void => {
    e.dataTransfer.setData('text/plain', id)
    e.dataTransfer.effectAllowed = 'move'
    dragKeyRef.current = id
    setDragKey(id)
  }

  const dragEnd = (): void => {
    dragKeyRef.current = null
    dropIndexRef.current = null
    setDragKey(null)
    setDropIndex(null)
  }

  const bodyDragOver = (e: React.DragEvent): void => {
    if (dragKeyRef.current === null || bodyRef.current === null) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    const els = Array.from(bodyRef.current.querySelectorAll<HTMLElement>('[data-group-index]'))
    let index = els.length
    for (let i = 0; i < els.length; i += 1) {
      const rect = els[i].getBoundingClientRect()
      if (e.clientY < rect.top + rect.height / 2) {
        index = Number(els[i].dataset.groupIndex)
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
    const key = dragKeyRef.current ?? (e.dataTransfer.getData('text/plain') as StatusGroupId)
    const index = dropIndexRef.current
    dragEnd()
    if (key === undefined || index === null) return
    const next = order.filter((id) => id !== key)
    next.splice(Math.max(0, Math.min(index, next.length)), 0, key)
    saveSettings({ statusGroupOrder: next })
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
        <span>{t('Sessions by status')}</span>
        <span className="spacer" />
        <button
          className="icon"
          title={t('Collapse panel')}
          onClick={() => {
            useLeftRailStore.getState().setActive(null)
            saveSettings({ leftRailPanel: null })
          }}
        >
          −
        </button>
      </div>
      <div className="panel-body" ref={bodyRef} onDragOver={bodyDragOver} onDragLeave={bodyDragLeave} onDrop={bodyDrop}>
        {order.map((id, i) => {
          const rows = groups.get(id) ?? []
          const isCollapsed = collapsed[id] ?? false
          return (
            <Fragment key={id}>
              {dropIndex === i && <div className="project-drop-line" />}
              <div className={`status-group${isCollapsed ? ' collapsed' : ''}${dragKey === id ? ' dragging' : ''}`} data-group-index={i}>
                <div
                  className="status-group-head"
                  draggable={dragKey === null}
                  onDragStart={dragStart(id)}
                  onDragEnd={dragEnd}
                  onClick={() => toggleGroup(id)}
                >
                  <button className="expand" tabIndex={-1}>{isCollapsed ? '▸' : '▾'}</button>
                  <span className="status-group-title">{t(GROUP_LABEL[id])}</span>
                  <span className="spacer" />
                  {isCollapsed && rows.length > 0 ? (
                    <span className={`proj-badge ${STATUS_GROUP_BADGE[id]}`}>{rows.length}</span>
                  ) : (
                    <span className="status-group-count">{rows.length}</span>
                  )}
                </div>
                {!isCollapsed && (
                  <>
                    {rows.map((s) => (
                      <div
                        key={s.hostId}
                        className={`session-row${s.hostId === activeHostId ? ' current' : ''}`}
                        onClick={() => openSessionRow(s)}
                      >
                        <SessionDot hostId={s.hostId} dot={s.dot} />
                        <span className="session-title" title={s.title}>{s.title}</span>
                        <span className="kind-badge" title={s.project.dir}>{projectNameOf(s.project)}</span>
                        {id === 'read' && (
                          <>
                            <span className="spacer" />
                            <button
                              className="icon remove"
                              title={t('Close session')}
                              onClick={(e) => {
                                e.stopPropagation()
                                void closeSessionAndSweepWorktree(s.hostId)
                              }}
                            >
                              ×
                            </button>
                          </>
                        )}
                      </div>
                    ))}
                    {rows.length === 0 && <div className="panel-hint">{t('no sessions')}</div>}
                  </>
                )}
              </div>
            </Fragment>
          )
        })}
        {dropIndex === order.length && <div className="project-drop-line" />}
      </div>
    </aside>
  )
}
