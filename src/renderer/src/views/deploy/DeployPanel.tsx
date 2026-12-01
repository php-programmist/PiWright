/** Панель «Внешний хост» (правый рельс): деплой-цели проекта (SFTP-автозагрузка изменений).
 *  Цели хранятся на проект (settings.projectDeployTargets[projectKey]); «+» открывает вкладку
 *  настроек новой цели, контекстное меню — Edit / Test / Delete. */
import { useEffect, useRef, useState } from 'react'
import { useCenterProject, parentTabKey, useTabsStore } from '../../stores/tabs'
import { useDeployStore } from '../../stores/deploy'
import { persistPanel } from '../../stores/panels-prefs'
import { useSessionsStore } from '../../stores/sessions'
import { useT } from '../../lib/i18n'
import type { DeployMode, DeployTargetEntry } from '../../../../shared/ipc-contracts'

type T = (key: string, params?: Record<string, string | number>) => string

export function deployModeLabel(mode: DeployMode, t: T): string {
  if (mode === 'save') return t('Upload on save (Ctrl+S)')
  if (mode === 'auto') return t('Upload automatically')
  return t('Do not upload')
}

/** «Проверить» из контекстного меню панели: коннект + существование папок маппинга. */
async function runTargetTest(target: DeployTargetEntry, t: T): Promise<void> {
  useDeployStore.getState().setPanelTest(target.id, { running: true, ok: false, text: '' })
  try {
    const result = await window.piwright.deployTest(target)
    useDeployStore.getState().setPanelTest(target.id, { running: false, ok: result.ok, text: result.ok ? t('Connected') : (result.error ?? t('Connection failed')) })
  } catch (err) {
    useDeployStore.getState().setPanelTest(target.id, { running: false, ok: false, text: err instanceof Error ? err.message : String(err) })
  }
}

function TargetNode({ target, serverName, onMenu }: {
  target: DeployTargetEntry
  serverName: string
  onMenu: (target: DeployTargetEntry, x: number, y: number) => void
}): React.JSX.Element {
  const t = useT()
  const project = useCenterProject()
  const testResult = useDeployStore((s) => s.panelTests[target.id])
  return (
    <>
      <div
        className="db-tree-connection"
        onContextMenu={(e) => {
          e.preventDefault()
          onMenu(target, e.clientX, e.clientY)
        }}
      >
        <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M8 10.5V2.5M4.8 5.7 8 2.5l3.2 3.2" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M2.5 9.5v3c0 .6.4 1 1 1h9c.6 0 1-.4 1-1v-3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
        </svg>
        <span className="db-tree-name">{target.name}</span>
        <span className="db-tree-meta">{serverName} · {deployModeLabel(target.deployMode, t)}</span>
        <span className="spacer" />
        <button
          className="icon"
          title={t('Edit')}
          onClick={(e) => {
            e.stopPropagation()
            if (project === null) return
            useTabsStore.getState().openTab(project, {
              kind: 'deploy-settings',
              connectionId: target.id,
              title: target.name
            })
          }}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
            <path
              d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinejoin="round"
            />
            <circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" strokeWidth="1.6" />
          </svg>
        </button>
      </div>
      {testResult?.running === true && <div className="db-tree-hint" style={{ paddingLeft: 34 }}>{t('loading…')}</div>}
      {testResult !== undefined && !testResult.running && (
        <div className={`ssh-test-result ${testResult.ok ? 'ok' : 'err'}`} style={{ paddingLeft: 26 }}>{testResult.text}</div>
      )}
    </>
  )
}

export function DeployPanel(): React.JSX.Element {
  const t = useT()
  const width = useDeployStore((s) => s.width)
  const setWidth = useDeployStore((s) => s.setWidth)
  const targets = useDeployStore((s) => s.targets)
  const loaded = useDeployStore((s) => s.targetsLoaded)
  const loading = useDeployStore((s) => s.targetsLoading)
  const project = useCenterProject()
  const key = project !== null ? parentTabKey(project) : null
  const servers = useSessionsStore((s) => s.settings?.sshServers ?? [])
  const [menu, setMenu] = useState<{ x: number; y: number; target: DeployTargetEntry } | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (key !== null) void useDeployStore.getState().load(key)
  }, [key])

  useEffect(() => {
    if (menu === null) return
    const onDown = (e: MouseEvent): void => {
      if (menuRef.current !== null && !menuRef.current.contains(e.target as Node)) setMenu(null)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setMenu(null)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [menu])

  const openEditor = (target: DeployTargetEntry): void => {
    setMenu(null)
    if (project === null) return
    useTabsStore.getState().openTab(project, { kind: 'deploy-settings', connectionId: target.id, title: target.name })
  }

  const removeTarget = (target: DeployTargetEntry): void => {
    setMenu(null)
    if (project === null || key === null) return
    void (async () => {
      const current = useSessionsStore.getState().settings
      if (current === null) return
      const next = await window.piwright.setSettings({
        projectDeployTargets: {
          ...current.projectDeployTargets,
          [key]: (current.projectDeployTargets[key] ?? []).filter((x) => x.id !== target.id)
        }
      })
      useSessionsStore.getState().setSettings(next)
      useDeployStore.getState().setPanelTest(target.id, undefined)
      void useDeployStore.getState().refresh(key)
    })()
  }

  const startResize = (down: React.MouseEvent): void => {
    down.preventDefault()
    const move = (e: MouseEvent): void => setWidth(window.innerWidth - e.clientX)
    const up = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
      persistPanel('deploy', { width: useDeployStore.getState().width })
    }
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'col-resize'
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  return (
    <aside className="git-panel db-panel" style={{ width }} data-testid="deploy-panel">
      <div className="git-resizer" onMouseDown={startResize} />
      <div className="git-head">
        <span>{t('Remote host')}</span>
        <span className="spacer" />
        <button
          className="icon"
          title={t('Add connection')}
          disabled={project === null}
          onClick={() => {
            if (project === null) return
            useDeployStore.getState().requestAddEditor(parentTabKey(project))
            useTabsStore.getState().openTab(project, { kind: 'deploy-settings' })
          }}
        >
          <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 3v10M3 8h10" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
        </button>
        <button
          className="icon"
          title={t('Collapse panel')}
          onClick={() => {
            useDeployStore.getState().toggleOpen()
            persistPanel('deploy', { open: false })
          }}
        >
          <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3 8h10" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
        </button>
      </div>
      <div className="git-body">
        {project?.kind === 'ssh' && <div className="panel-hint">{t('Deployment is not available for SSH projects — the files are already on the server')}</div>}
        {project?.kind !== 'ssh' && !loaded && loading && <div className="panel-hint">{t('loading…')}</div>}
        {project?.kind !== 'ssh' && loaded && targets.length === 0 && (
          <div className="panel-hint">{t('No targets yet — add one with the + button above')}</div>
        )}
        {targets.map((target) => (
          <TargetNode
            key={target.id}
            target={target}
            serverName={servers.find((s) => s.id === target.serverId)?.name ?? target.serverId}
            onMenu={(target, x, y) => setMenu({ x, y, target })}
          />
        ))}
      </div>
      {menu !== null && (
        <div className="tab-menu" style={{ left: menu.x, top: menu.y }} ref={menuRef}>
          <button className="tab-menu-item" onClick={() => openEditor(menu.target)}>{t('Edit')}</button>
          <button
            className="tab-menu-item"
            onClick={() => {
              setMenu(null)
              void runTargetTest(menu.target, t)
            }}
          >
            {t('Test')}
          </button>
          <button className="tab-menu-item" onClick={() => removeTarget(menu.target)}>{t('Delete')}</button>
        </div>
      )}
    </aside>
  )
}
