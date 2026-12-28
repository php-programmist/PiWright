/** Терминальный док — горизонтальная область внизу экрана (референс PHPStudio/PHPStorm):
 *  теснит чат и правые панели, проекты и вертикальный тулбар не трогает. */
import { useEffect, useMemo, useRef, useState } from 'react'
import '@xterm/xterm/css/xterm.css'
import { useTerminalStore } from '../../stores/terminal'
import { useSessionsStore } from '../../stores/sessions'
import { useCenterProject } from '../../stores/tabs'
import { persistPanel } from '../../stores/panels-prefs'
import { useT } from '../../lib/i18n'
import { useEscape } from '../../lib/escape'
import { attach, detach, fit } from './term-registry'
import type { SshServerEntry, TerminalProfileId } from '../../../../shared/ipc-contracts'

const NO_SSH_SERVERS: SshServerEntry[] = []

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

function TermMount({ id }: { id: string }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = ref.current
    if (el === null) return
    attach(id, el)
    const observer = new ResizeObserver(() => fit(id))
    observer.observe(el)
    return () => {
      observer.disconnect()
      detach(id)
    }
  }, [id])
  return <div className="term-mount" ref={ref} />
}

function TerminalError(): React.JSX.Element | null {
  const error = useTerminalStore((s) => s.error)
  const setError = useTerminalStore((s) => s.setError)
  if (error === null) return null
  return (
    <div className="files-error">
      <span>{error}</span>
      <button className="icon" onClick={() => setError(null)}>×</button>
    </div>
  )
}

export function TerminalPanel(): React.JSX.Element {
  const project = useCenterProject()
  const height = useTerminalStore((s) => s.height)
  const setHeight = useTerminalStore((s) => s.setHeight)
  const projectKey = useTerminalStore((s) => s.projectKey)
  const current = useTerminalStore((s) => (s.projectKey !== null ? s.projects[s.projectKey] : undefined))
  const terms = useTerminalStore((s) => s.terms)
  const profiles = useTerminalStore((s) => s.profiles)
  const defaultProfileId = useTerminalStore((s) => s.defaultProfileId)
  const spawn = useTerminalStore((s) => s.spawn)
  const closeTab = useTerminalStore((s) => s.close)
  const activate = useTerminalStore((s) => s.activate)
  const rename = useTerminalStore((s) => s.rename)
  const t = useT()
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameText, setRenameText] = useState('')
  const [profileMenu, setProfileMenu] = useState<{ x: number; y: number } | null>(null)
  const profileMenuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (profileMenu === null) return
    const onDown = (e: MouseEvent): void => {
      if (profileMenuRef.current !== null && !profileMenuRef.current.contains(e.target as Node)) setProfileMenu(null)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [profileMenu])

  useEscape(() => setProfileMenu(null), profileMenu !== null)

  const startRename = (id: string, current: string): void => {
    setRenamingId(id)
    setRenameText(current)
  }
  const submitRename = (): void => {
    if (renamingId !== null) rename(renamingId, renameText)
    setRenamingId(null)
  }

  useEffect(() => {
    useTerminalStore.getState().setProject(project)
  }, [project])

  const startResize = (down: React.MouseEvent): void => {
    down.preventDefault()
    const move = (e: MouseEvent): void => setHeight(window.innerHeight - e.clientY)
    const up = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
      persistPanel('terminal', { height: useTerminalStore.getState().height })
    }
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'row-resize'
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  const sshServers = useSessionsStore((s) => s.settings?.sshServers) ?? NO_SSH_SERVERS
  const shellProfiles = useMemo(() => profiles.filter((p) => p.id !== 'ssh'), [profiles])
  const ids = useMemo(() => current?.ids ?? [], [current])
  const activeId = current?.activeId ?? null
  const tabLabels = useMemo(() => {
    const counters = new Map<string, number>()
    return ids.map((id) => {
      const tab = terms[id]
      if (tab === undefined) return id
      if (tab.customLabel !== undefined) return tab.customLabel
      const counterKey = tab.serverId ?? tab.profileId
      const n = counters.get(counterKey) ?? 0
      counters.set(counterKey, n + 1)
      return n === 0 ? tab.label : `${tab.label} ${n + 1}`
    })
  }, [ids, terms])

  if (project === null) {
    return (
      <aside className="terminal-dock" style={{ height }}>
        <div className="terminal-resizer" onMouseDown={startResize} />
        <div className="panel-hint">{t('Pick a project to open a terminal')}</div>
      </aside>
    )
  }

  return (
    <aside className="terminal-dock" style={{ height }}>
      <div className="terminal-resizer" onMouseDown={startResize} />
      <div className="terminal-head">
        {ids.map((id, index) => {
          const tab = terms[id]
          return (
            <div
              key={id}
              className={`term-tab${id === activeId ? ' active' : ''}${tab?.dead === true ? ' dead' : ''}`}
              onClick={() => activate(id)}
              onMouseDown={(e) => middleClickClosesTab(e, () => { void closeTab(id) })}
              onAuxClick={(e) => middleClickClosesTab(e, () => { void closeTab(id) })}
            >
              {renamingId === id ? (
                <input
                  className="term-rename"
                  value={renameText}
                  autoFocus
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') submitRename()
                    if (e.key === 'Escape') {
                      e.stopPropagation()
                      setRenamingId(null)
                    }
                  }}
                  onChange={(e) => setRenameText(e.target.value)}
                  onBlur={submitRename}
                />
              ) : (
                <span
                  className="term-tab-name"
                  title={t('Rename terminal')}
                  onDoubleClick={(e) => {
                    e.stopPropagation()
                    startRename(id, tabLabels[index])
                  }}
                >
                  {tabLabels[index]}
                </span>
              )}
              <button
                className="icon term-close"
                title={t('Close terminal')}
                onClick={(e) => {
                  e.stopPropagation()
                  void closeTab(id)
                }}
              >
                ×
              </button>
            </div>
          )
        })}
        <button className="term-new" title={t('New terminal (default profile)')} onClick={() => void spawn(project)}>
          +
        </button>
        <button
          className="term-new term-profile-arrow"
          title={t('Profile for new terminal')}
          disabled={shellProfiles.length === 0 && sshServers.length === 0}
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect()
            setProfileMenu((prev) => (prev !== null ? null : { x: rect.left, y: rect.bottom + 4 }))
          }}
        >
          <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <span className="spacer" />
        <button
          className="term-new term-collapse"
          title={t('Collapse terminal')}
          onClick={() => {
            useTerminalStore.getState().toggleOpen()
            persistPanel('terminal', { open: false })
          }}
        >
          <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3 8h10" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
        </button>
      </div>
      {profileMenu !== null && (
        <div className="tab-menu term-profile-menu" style={{ left: profileMenu.x, top: profileMenu.y }} ref={profileMenuRef}>
          {shellProfiles.map((p) => (
            <button
              key={p.id}
              className={`tab-menu-item${p.id === defaultProfileId ? ' current' : ''}`}
              onClick={() => {
                setProfileMenu(null)
                void spawn(project, p.id as TerminalProfileId)
              }}
            >
              {p.label}
            </button>
          ))}
          {sshServers.length > 0 && <div className="tab-menu-label">{t('SSH servers')}</div>}
          {sshServers.map((server) => (
            <button
              key={server.id}
              className={`tab-menu-item${defaultProfileId === 'ssh' && project.kind === 'ssh' && project.serverId === server.id ? ' current' : ''}`}
              title={`${server.user}@${server.host}:${server.port}`}
              onClick={() => {
                setProfileMenu(null)
                void spawn(project, 'ssh', { serverId: server.id })
              }}
            >
              {server.name}
            </button>
          ))}
        </div>
      )}
      <TerminalError />
      <div className="term-body">
        {activeId !== null && projectKey !== null && <TermMount key={activeId} id={activeId} />}
        {activeId === null && <div className="panel-hint">{t('No terminals — press + or pick a profile')}</div>}
      </div>
    </aside>
  )
}
