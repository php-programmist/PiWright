/** Панель «Внешний хост» (правый рельс): деплой-цели проекта (SFTP-автозагрузка изменений).
 *  Цели хранятся на проект (settings.projectDeployTargets[projectKey]); «+» открывает вкладку
 *  настроек новой цели, контекстное меню — Edit / Test / Delete. Раскрытая цель показывает
 *  дерево файлов хоста от корня выбранного маппинга (селектор при нескольких маппингах),
 *  контекстное меню файла/папки — Rename / Delete / Copy path / Refresh. */
import { useEffect, useRef, useState } from 'react'
import { useCenterProject, parentTabKey, useTabsStore } from '../../stores/tabs'
import { useDeployStore, defaultRoot } from '../../stores/deploy'
import { reverseMapDeployPath } from '../../../../shared/deploy-paths'
import { persistPanel } from '../../stores/panels-prefs'
import { useSessionsStore } from '../../stores/sessions'
import { confirmDialog } from '../../components/ConfirmDialog'
import { useT } from '../../lib/i18n'
import type { DeployMode, DeployTargetEntry } from '../../../../shared/ipc-contracts'

type T = (key: string, params?: Record<string, string | number>) => string

const CHEVRON_CLOSED = '▸'
const CHEVRON_OPEN = '▾'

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

function joinRemote(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir}/${name}`
}

function basename(path: string): string {
  return path === '/' ? '/' : path.slice(path.lastIndexOf('/') + 1)
}

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    // буфер обмена недоступен — молча
  }
}

interface EntryMenuState {
  x: number
  y: number
  target: DeployTargetEntry
  path: string
  isDir: boolean
  isRoot: boolean
}

interface RenameDialogState {
  target: DeployTargetEntry
  path: string
  value: string
}

interface ChmodDialogState {
  target: DeployTargetEntry
  path: string
  value: string
}

function RemoteDirRow({ target, dir, depth, onMenu }: {
  target: DeployTargetEntry
  dir: string
  depth: number
  onMenu: (state: EntryMenuState) => void
}): React.JSX.Element {
  const t = useT()
  const isOpen = useDeployStore((s) => s.expanded[target.id]?.[dir] === true)
  const dirState = useDeployStore((s) => s.tree[target.id]?.[dir])
  const toggle = (): void => {
    void useDeployStore.getState().toggleDir(target, dir)
  }
  return (
    <>
      <div
        className="tree-row"
        style={{ paddingLeft: 6 + depth * 14 }}
        title={dir}
        onClick={toggle}
        onContextMenu={(e) => {
          e.preventDefault()
          onMenu({ x: e.clientX, y: e.clientY, target, path: dir, isDir: true, isRoot: depth === 0 })
        }}
      >
        <span className="tree-caret">{isOpen ? CHEVRON_OPEN : CHEVRON_CLOSED}</span>
        <span className="tree-name">{basename(dir)}</span>
      </div>
      {isOpen && (
        <>
          {dirState?.loading === true && <div className="db-tree-hint" style={{ paddingLeft: 22 + depth * 14 }}>{t('loading…')}</div>}
          {dirState?.error != null && <div className="db-tree-hint" style={{ paddingLeft: 22 + depth * 14 }}>{dirState.error}</div>}
          {dirState?.entries.map((entry) =>
            entry.isDir ? (
              <RemoteDirRow key={joinRemote(dir, entry.name)} target={target} dir={joinRemote(dir, entry.name)} depth={depth + 1} onMenu={onMenu} />
            ) : (
              <RemoteFileRow key={joinRemote(dir, entry.name)} target={target} dir={dir} name={entry.name} depth={depth + 1} onMenu={onMenu} />
            )
          )}
        </>
      )}
    </>
  )
}

function RemoteFileRow({ target, dir, name, depth, onMenu }: {
  target: DeployTargetEntry
  dir: string
  name: string
  depth: number
  onMenu: (state: EntryMenuState) => void
}): React.JSX.Element {
  const path = joinRemote(dir, name)
  const project = useCenterProject()
  const open = (): void => {
    if (project === null) return
    useTabsStore.getState().openTab(project, { kind: 'remote-file', path, connectionId: target.id, title: name })
    void useDeployStore.getState().openRemoteFile(target, path)
  }
  return (
    <div
      className="tree-row file"
      style={{ paddingLeft: 6 + depth * 14 + 16 }}
      title={path}
      onClick={open}
      onContextMenu={(e) => {
        e.preventDefault()
        onMenu({ x: e.clientX, y: e.clientY, target, path, isDir: false, isRoot: false })
      }}
    >
      <span className="tree-name">{name}</span>
    </div>
  )
}

/** Дерево файлов хоста от корня выбранного маппинга; селектор маппинга при нескольких. */
function RemoteTree({ target }: { target: DeployTargetEntry }): React.JSX.Element | null {
  const t = useT()
  const project = useCenterProject()
  const root = useDeployStore((s) => s.roots[target.id] ?? defaultRoot(target.mappings))
  const clipboard = useDeployStore((s) => s.clipboard)
  const [menu, setMenu] = useState<EntryMenuState | null>(null)
  const [dialog, setDialog] = useState<RenameDialogState | null>(null)
  const [chmod, setChmod] = useState<ChmodDialogState | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)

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

  if (root === null) return null

  const submitRename = (): void => {
    if (dialog === null) return
    const name = dialog.value.trim()
    const to = joinRemote(dialog.path.slice(0, dialog.path.lastIndexOf('/')) || '/', name)
    setDialog(null)
    if (name.length === 0 || to === dialog.path) return
    void useDeployStore.getState().renameEntry(dialog.target, dialog.path, to)
  }

  const removeEntry = (state: EntryMenuState): void => {
    const name = basename(state.path)
    void confirmDialog({ message: t('Delete "{name}"?', { name }), confirmLabel: t('Delete'), danger: true }).then((ok) => {
      if (ok) void useDeployStore.getState().deleteEntry(state.target, state.path)
    })
  }

  const openChmod = async (state: EntryMenuState): Promise<void> => {
    const st = await window.piwright.deployStat(state.target, state.path)
    if (!st.ok) {
      useDeployStore.getState().setError(st.error ?? 'Failed to read permissions')
      return
    }
    setChmod({ target: state.target, path: state.path, value: st.mode.toString(8) })
  }

  const submitChmod = (): void => {
    if (chmod === null) return
    const mode = parseInt(chmod.value, 8)
    const state = chmod
    setChmod(null)
    if (Number.isNaN(mode) || mode < 0 || mode > 0o7777) return
    void useDeployStore.getState().chmodEntry(state.target, state.path, mode)
  }

  const compareWithLocal = (state: EntryMenuState): void => {
    if (project === null) return
    useTabsStore.getState().openTab(project, { kind: 'remote-diff', path: state.path, connectionId: state.target.id, title: basename(state.path) })
  }

  const canPaste =
    menu !== null &&
    menu.isDir &&
    clipboard !== null &&
    clipboard.targetId === menu.target.id &&
    clipboard.path !== menu.path &&
    !menu.path.startsWith(`${clipboard.path}/`)

  return (
    <>
      {target.mappings.length > 1 && (
        <div className="deploy-root-select" style={{ paddingLeft: 26 }}>
          <select
            value={root}
            onChange={(e) => useDeployStore.getState().setRoot(target, e.target.value)}
          >
            {target.mappings.map((m) => (
              <option key={m.remote} value={m.remote}>{m.remote}</option>
            ))}
          </select>
        </div>
      )}
      <RemoteDirRow target={target} dir={root} depth={0} onMenu={setMenu} />
      {menu !== null && (
        <div className="files-menu" style={{ left: menu.x, top: menu.y }} ref={menuRef}>
          <button
            className="project-menu-item"
            onClick={() => {
              if (project !== null) void useDeployStore.getState().uploadHere(project, menu.target, menu.path)
              setMenu(null)
            }}
          >
            {t('Upload Here')}
          </button>
          <button
            className="project-menu-item"
            onClick={() => {
              if (project !== null) void useDeployStore.getState().downloadHere(project, menu.target, menu.path)
              setMenu(null)
            }}
          >
            {t('Download from Here')}
          </button>
          <button
            className="project-menu-item"
            onClick={() => {
              const state = menu
              setMenu(null)
              void openChmod(state)
            }}
          >
            {t('Change Permissions')}
          </button>
          {!menu.isRoot && (
            <button
              className="project-menu-item"
              onClick={() => {
                useDeployStore.getState().setClipboard({ targetId: menu.target.id, path: menu.path, mode: 'cut' })
                setMenu(null)
              }}
            >
              {t('Cut')}
            </button>
          )}
          {!menu.isRoot && (
            <button
              className="project-menu-item"
              onClick={() => {
                useDeployStore.getState().setClipboard({ targetId: menu.target.id, path: menu.path, mode: 'copy' })
                setMenu(null)
              }}
            >
              {t('Copy')}
            </button>
          )}
          {canPaste && (
            <button
              className="project-menu-item"
              onClick={() => {
                void useDeployStore.getState().pasteEntry(menu.target, menu.path)
                setMenu(null)
              }}
            >
              {t('Paste')}
            </button>
          )}
          {!menu.isDir && reverseMapDeployPath(menu.target.mappings, menu.path) !== null && (
            <button
              className="project-menu-item"
              onClick={() => {
                const state = menu
                setMenu(null)
                compareWithLocal(state)
              }}
            >
              {t('Compare With Local Version')}
            </button>
          )}
          {!menu.isRoot && (
            <button
              className="project-menu-item"
              onClick={() => {
                setDialog({ target: menu.target, path: menu.path, value: basename(menu.path) })
                setMenu(null)
              }}
            >
              {t('Rename')}
            </button>
          )}
          {!menu.isRoot && (
            <button
              className="project-menu-item danger"
              onClick={() => {
                const state = menu
                setMenu(null)
                removeEntry(state)
              }}
            >
              {t('Delete')}
            </button>
          )}
          {!menu.isRoot && (
            <button
              className="project-menu-item"
              onClick={() => {
                void copyText(menu.path)
                setMenu(null)
              }}
            >
              {t('Copy Absolute Path')}
            </button>
          )}
          <button
            className="project-menu-item"
            onClick={() => {
              void useDeployStore.getState().reloadDir(menu.target, menu.path)
              setMenu(null)
            }}
          >
            {t('Refresh')}
          </button>
        </div>
      )}
      {dialog !== null && (
        <div
          className="files-rename-overlay"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setDialog(null)
          }}
        >
          <div className="files-rename-box">
            <div className="files-rename-title">{t('Rename')}</div>
            <input
              autoFocus
              value={dialog.value}
              onChange={(e) => setDialog({ ...dialog, value: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') submitRename()
                if (e.key === 'Escape') setDialog(null)
              }}
              onFocus={(e) => e.target.select()}
            />
            <div className="files-rename-actions">
              <button onClick={() => setDialog(null)}>{t('Cancel')}</button>
              <button className="primary" onClick={submitRename}>{t('Rename')}</button>
            </div>
          </div>
        </div>
      )}
      {chmod !== null && (
        <div
          className="files-rename-overlay"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setChmod(null)
          }}
        >
          <div className="files-rename-box">
            <div className="files-rename-title">{t('Change Permissions')}</div>
            <input
              autoFocus
              value={chmod.value}
              onChange={(e) => setChmod({ ...chmod, value: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') submitChmod()
                if (e.key === 'Escape') setChmod(null)
              }}
              onFocus={(e) => e.target.select()}
            />
            <div className="files-rename-actions">
              <button onClick={() => setChmod(null)}>{t('Cancel')}</button>
              <button className="primary" onClick={submitChmod}>{t('Apply')}</button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

function TargetNode({ target, serverName, onMenu }: {
  target: DeployTargetEntry
  serverName: string
  onMenu: (target: DeployTargetEntry, x: number, y: number) => void
}): React.JSX.Element {
  const t = useT()
  const project = useCenterProject()
  const testResult = useDeployStore((s) => s.panelTests[target.id])
  const open = useDeployStore((s) => s.openTargets[target.id] === true)
  const root = useDeployStore((s) => s.roots[target.id] ?? defaultRoot(target.mappings))
  const toggleOpen = (): void => {
    const next = !open
    useDeployStore.getState().setTargetOpen(target.id, next)
    if (next && root !== null && useDeployStore.getState().tree[target.id]?.[root] === undefined) {
      void useDeployStore.getState().reloadDir(target, root)
    }
  }
  return (
    <>
      <div
        className="db-tree-connection"
        onContextMenu={(e) => {
          e.preventDefault()
          onMenu(target, e.clientX, e.clientY)
        }}
      >
        <button className="db-tree-chevron" onClick={toggleOpen} title={t('Remote host')}>
          {open ? CHEVRON_OPEN : CHEVRON_CLOSED}
        </button>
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
      {open && <RemoteTree target={target} />}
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
