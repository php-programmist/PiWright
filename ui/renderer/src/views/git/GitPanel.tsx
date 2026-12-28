import { useEffect, useMemo, useRef, useState } from 'react'
import { useGitStore } from '../../stores/git'
import { useTabsStore, useCenterProject, parentTabKey, tabId } from '../../stores/tabs'
import { useSessionsStore } from '../../stores/sessions'
import { useDeploySyncStore } from '../../stores/deploy-sync'
import { useGitLogStore } from '../../stores/gitlog'
import { persistPanel } from '../../stores/panels-prefs'
import { useLang, useT } from '../../lib/i18n'
import { BADGE_CLASS } from '../../lib/git-file-class'
import { useEscape } from '../../lib/escape'
import { isWindows } from '../../lib/platform'
import { canReveal } from '../../api/web'
import { injectIntoPrompt } from '../../lib/prompt-inject'
import { copyText } from '../../components/LinkChips'
import { mapDeployPath } from '../../../../shared/deploy-paths'
import { toHostAbsolute } from '../../../../shared/file-paths'
import { confirmDialog } from '../../components/ConfirmDialog'
import type { DeployTargetEntry, GitFileEntry, ProjectEntry, UiLanguage } from '../../../../shared/ipc-contracts'

export function baseName(path: string): string {
  const parts = path.split('/')
  return parts[parts.length - 1] || path
}

/** «N файлов» с плюрализацией (en/ru). */
function filesLabel(lang: UiLanguage, count: number): string {
  if (lang === 'ru') {
    const mod10 = count % 10
    const mod100 = count % 100
    const word =
      mod10 === 1 && mod100 !== 11
        ? 'файл'
        : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)
          ? 'файла'
          : 'файлов'
    return `${count} ${word}`
  }
  return `${count} ${count === 1 ? 'file' : 'files'}`
}

interface GitFileNode {
  name: string
  dirs: Map<string, GitFileNode>
  files: GitFileEntry[]
}

/** Дерево папок из плоских путей (фича 41): группировка списка изменений по папкам.
 *  strip — префикс вложенного репозитория: при построении папок он снимается, пути записей
 *  остаются полными (стад/дифф ищутся по ним). */
export function buildFileTree(entries: GitFileEntry[], strip = ''): GitFileNode {
  const root: GitFileNode = { name: '', dirs: new Map(), files: [] }
  for (const entry of entries) {
    const rel = strip.length > 0 && entry.path.startsWith(`${strip}/`) ? entry.path.slice(strip.length + 1) : entry.path
    const parts = rel.split('/')
    let node = root
    for (let i = 0; i < parts.length - 1; i++) {
      const name = parts[i]
      let child = node.dirs.get(name)
      if (child === undefined) {
        child = { name, dirs: new Map(), files: [] }
        node.dirs.set(name, child)
      }
      node = child
    }
    node.files.push(entry)
  }
  return root
}

/** Группа изменений одного репозитория: rel — путь от корня проекта ('' — сам проект). */
function subtreeCount(node: GitFileNode): number {
  let total = node.files.length
  for (const child of node.dirs.values()) total += subtreeCount(child)
  return total
}

function subtreePaths(node: GitFileNode): string[] {
  const paths = node.files.map((f) => f.path)
  for (const child of node.dirs.values()) paths.push(...subtreePaths(child))
  return paths
}

/** Чекбокс с третьим состоянием; клик не всплывает (строка — открытие диффа/сворачивание). */
function Check({
  checked,
  indeterminate = false,
  onChange
}: {
  checked: boolean
  indeterminate?: boolean
  onChange: () => void
}): React.JSX.Element {
  const ref = useRef<HTMLInputElement | null>(null)
  useEffect(() => {
    if (ref.current !== null) ref.current.indeterminate = indeterminate
  }, [indeterminate])
  return (
    <input
      ref={ref}
      type="checkbox"
      className="git-check"
      checked={checked}
      onClick={(e) => e.stopPropagation()}
      onChange={onChange}
    />
  )
}

function FileRow({
  entry,
  badge,
  action,
  depth,
  checked,
  onCheck,
  onOpen,
  onToggle,
  onMenu
}: {
  entry: GitFileEntry
  badge: string
  action: string
  depth: number
  checked: boolean
  onCheck: () => void
  onOpen: () => void
  onToggle: () => void
  onMenu: (x: number, y: number) => void
}): React.JSX.Element {
  const t = useT()
  const statusClass = BADGE_CLASS[badge] ?? 'mod'
  return (
    <div
      className="git-file"
      style={depth > 0 ? { paddingLeft: 10 + depth * 14 } : undefined}
      onClick={onOpen}
      onContextMenu={(e) => {
        e.preventDefault()
        onMenu(e.clientX, e.clientY)
      }}
    >
      <Check checked={checked} onChange={onCheck} />
      <span className={`git-badge ${statusClass}`}>{badge}</span>
      <span
        className={`git-file-name ${statusClass}`}
        title={entry.origPath !== null ? `${entry.origPath} → ${entry.path}` : entry.path}
      >
        {baseName(entry.path)}
      </span>
      <button
        className="icon"
        title={action === '+' ? t('Stage') : t('Unstage')}
        onClick={(e) => {
          e.stopPropagation()
          onToggle()
        }}
      >
        {action}
      </button>
    </div>
  )
}

/** Рекурсивное дерево папок; свёрнутость — Set ключей-путей в GitPanel. */
function FileTree({
  root,
  badgeOf,
  action,
  collapsed,
  toggleCollapsed,
  selected,
  onCheck,
  onSelectMany,
  onOpen,
  onToggle,
  onMenu,
  section,
  repo,
  lang
}: {
  root: GitFileNode
  badgeOf: (entry: GitFileEntry) => string
  action: string
  collapsed: Set<string>
  toggleCollapsed: (key: string) => void
  selected: Set<string>
  onCheck: (path: string) => void
  onSelectMany: (paths: string[], select: boolean) => void
  onOpen: (path: string) => void
  onToggle: (path: string) => void
  onMenu: (path: string, kind: 'file' | 'dir', section: 'staged' | 'changes', subtree: string[], x: number, y: number) => void
  section: 'staged' | 'changes'
  repo: string
  lang: UiLanguage
}): React.JSX.Element {
  const render = (node: GitFileNode, prefix: string, depth: number): React.JSX.Element[] => {
    const rows: React.JSX.Element[] = []
    const dirs = [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name))
    for (const dir of dirs) {
      const key = prefix + dir.name
      const open = !collapsed.has(key)
      const paths = subtreePaths(dir)
      const allChecked = paths.length > 0 && paths.every((p) => selected.has(p))
      const fullPath = repo.length > 0 ? `${repo}/${key}` : key
      rows.push(
        <div
          key={`d:${key}`}
          className="git-folder"
          style={{ paddingLeft: 10 + depth * 14 }}
          onClick={() => toggleCollapsed(key)}
          onContextMenu={(e) => {
            e.preventDefault()
            onMenu(fullPath, 'dir', section, paths, e.clientX, e.clientY)
          }}
        >
          <Check checked={allChecked} indeterminate={!allChecked && paths.some((p) => selected.has(p))} onChange={() => onSelectMany(paths, !allChecked)} />
          <span className="git-folder-chevron">{open ? '▾' : '▸'}</span>
          <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
            <path
              d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6z"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinejoin="round"
            />
          </svg>
          <span className="git-folder-name">{dir.name}</span>
          <span className="git-folder-count">{filesLabel(lang, subtreeCount(dir))}</span>
        </div>
      )
      if (open) rows.push(...render(dir, `${key}/`, depth + 1))
    }
    const files = [...node.files].sort((a, b) => baseName(a.path).localeCompare(baseName(b.path)))
    for (const entry of files) {
      rows.push(
        <FileRow
          key={`f:${entry.path}`}
          entry={entry}
          badge={badgeOf(entry)}
          action={action}
          depth={depth}
          checked={selected.has(entry.path)}
          onCheck={() => onCheck(entry.path)}
          onOpen={() => onOpen(entry.path)}
          onToggle={() => onToggle(entry.path)}
          onMenu={(x, y) => onMenu(entry.path, 'file', section, [entry.path], x, y)}
        />
      )
    }
    return rows
  }
  return <>{render(root, '', 0)}</>
}

function ErrorBanner(): React.JSX.Element | null {
  const error = useGitStore((s) => s.error)
  const setError = useGitStore((s) => s.setError)
  if (error === null) return null
  return (
    <div className="git-error">
      <span>{error}</span>
      <button className="icon" onClick={() => setError(null)}>×</button>
    </div>
  )
}

export function GitPanel(): React.JSX.Element {
  const project = useCenterProject()
  const width = useGitStore((s) => s.width)
  const setWidth = useGitStore((s) => s.setWidth)
  const t = useT()

  useEffect(() => {
    useGitStore.getState().setProject(project)
  }, [project])

  useEffect(() => {
    if (project === null) return
    const timer = setInterval(() => {
      const git = useGitStore.getState()
      if (!git.busy && !git.generating && !git.loading) void git.refreshStatus(project, true)
    }, 10_000)
    return () => clearInterval(timer)
  }, [project])

  const startResize = (down: React.MouseEvent): void => {
    down.preventDefault()
    const move = (e: MouseEvent): void => setWidth(window.innerWidth - e.clientX)
    const up = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
      persistPanel('git', { width: useGitStore.getState().width })
    }
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'col-resize'
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  const status = useGitStore((s) => s.status)
  const loading = useGitStore((s) => s.loading)
  const message = useGitStore((s) => s.message)
  const generating = useGitStore((s) => s.generating)
  const busy = useGitStore((s) => s.busy)
  const conflict = useGitStore((s) => s.conflict)
  const refresh = useGitStore((s) => s.refresh)
  const stage = useGitStore((s) => s.stage)
  const unstage = useGitStore((s) => s.unstage)
  const commit = useGitStore((s) => s.commit)
  const amend = useGitStore((s) => s.amend)
  const setAmend = useGitStore((s) => s.setAmend)
  const push = useGitStore((s) => s.push)
  const generate = useGitStore((s) => s.generate)
  const setMessage = useGitStore((s) => s.setMessage)
  const repos = useGitStore((s) => s.repos)
  const repo = useGitStore((s) => s.repo)
  const entries = useMemo(() => status?.entries ?? [], [status])
  const staged = useMemo(() => entries.filter((e) => e.index !== '.'), [entries])
  const changes = useMemo(() => entries.filter((e) => e.worktree !== '.' || e.untracked), [entries])
  // У вложенного репо пути записей с префиксом имени — в дереве он снимается (операции — по полному пути).
  const stagedTree = useMemo(() => buildFileTree(staged, repo), [staged, repo])
  const changesTree = useMemo(() => buildFileTree(changes, repo), [changes, repo])
  const lang = useLang()
  const [menu, setMenu] = useState<{
    x: number
    y: number
    path: string
    kind: 'file' | 'dir'
    section: 'staged' | 'changes'
    subtree: string[]
  } | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const settings = useSessionsStore((s) => s.settings)

  useEscape(() => setMenu(null), menu !== null)

  useEffect(() => {
    if (menu === null) return
    const onDown = (e: MouseEvent): void => {
      if (menuRef.current !== null && !menuRef.current.contains(e.target as Node)) setMenu(null)
    }
    window.addEventListener('mousedown', onDown)
    return () => {
      window.removeEventListener('mousedown', onDown)
    }
  }, [menu])

  // Свёрнутые папки дерева; смена проекта/репозитория сбрасывает без эффекта (ключ привязан к ним).
  const [collapsedState, setCollapsedState] = useState<{ project: ProjectEntry | null; repo: string; keys: Set<string> }>({
    project: null,
    repo: '',
    keys: new Set()
  })
  const collapsed = collapsedState.project === project && collapsedState.repo === repo ? collapsedState.keys : new Set<string>()
  const toggleCollapsed = (key: string): void => {
    setCollapsedState((prev) => {
      const keys = new Set(prev.project === project && prev.repo === repo ? prev.keys : new Set<string>())
      if (keys.has(key)) keys.delete(key)
      else keys.add(key)
      return { project, repo, keys }
    })
  }
  // Выбранные для массовых действий файлы; смена проекта/репозитория сбрасывает без эффекта.
  const [selectionState, setSelectionState] = useState<{ project: ProjectEntry | null; repo: string; paths: Set<string> }>({
    project: null,
    repo: '',
    paths: new Set()
  })
  const selected = selectionState.project === project && selectionState.repo === repo ? selectionState.paths : new Set<string>()
  const toggleSelected = (path: string): void => {
    setSelectionState((prev) => {
      const paths = new Set(prev.project === project && prev.repo === repo ? prev.paths : new Set<string>())
      if (paths.has(path)) paths.delete(path)
      else paths.add(path)
      return { project, repo, paths }
    })
  }
  const selectMany = (paths: string[], select: boolean): void => {
    setSelectionState((prev) => {
      const next = new Set(prev.project === project && prev.repo === repo ? prev.paths : new Set<string>())
      for (const path of paths) {
        if (select) next.add(path)
        else next.delete(path)
      }
      return { project, repo, paths: next }
    })
  }
  const clearSelection = (): void => setSelectionState({ project, repo, paths: new Set() })
  const runMass = async (op: (paths: string[]) => Promise<void>): Promise<void> => {
    if (project === null) return
    const paths = [...selected]
    if (paths.length === 0) return
    await op(paths)
    clearSelection()
  }
  const massStage = (): void => {
    if (project === null) return
    void runMass((paths) => stage(project, paths))
  }
  const massUnstage = (): void => {
    if (project === null) return
    void runMass((paths) => unstage(project, paths))
  }
  const massDiscard = async (): Promise<void> => {
    if (project === null) return
    const paths = [...selected]
    if (paths.length === 0) return
    const ok = await confirmDialog({
      message: `${t('Rollback')} ${filesLabel(lang, paths.length)}?`,
      confirmLabel: t('Rollback')
    })
    if (!ok) return
    await runMass((p) => useGitStore.getState().discard(project, p))
  }
  const massDelete = async (): Promise<void> => {
    if (project === null) return
    const paths = [...selected]
    if (paths.length === 0) return
    const ok = await confirmDialog({
      message: `${t('Delete')} ${filesLabel(lang, paths.length)}?`,
      confirmLabel: t('Delete'),
      danger: true
    })
    if (!ok) return
    await runMass((p) => useGitStore.getState().deleteFiles(project, p))
  }
  if (project === null) {
    return (
      <aside className="git-panel" style={{ width }}>
        <div className="git-resizer" onMouseDown={startResize} />
        <div className="panel-hint">{t('Pick a session to see its git status')}</div>
      </aside>
    )
  }

  const openDiff = (path: string): void => {
    useTabsStore.getState().openTab(project, { kind: 'diff', path, repo: repo.length > 0 ? repo : undefined })
    void useGitStore.getState().openFile(project, path)
  }

  const openSync = (target: DeployTargetEntry, path: string): void => {
    useTabsStore.getState().openTab(project, { kind: 'deploy-sync', path, connectionId: target.id, title: target.name })
    void useDeploySyncStore.getState().start(project, target, path, tabId({ kind: 'deploy-sync', path, connectionId: target.id }))
  }

  const renderMenu = (m: NonNullable<typeof menu>): React.JSX.Element => {
    const targets = m.kind === 'dir' ? m.subtree : selected.has(m.path) ? [...selected] : [m.path]
    const close = (fn: () => void): void => {
      setMenu(null)
      fn()
    }
    const rollback = (): void => {
      setMenu(null)
      void confirmDialog({ message: `${t('Rollback')} ${filesLabel(lang, targets.length)}?`, confirmLabel: t('Rollback') }).then((ok) => {
        if (ok) void useGitStore.getState().discard(project, targets)
      })
    }
    const remove = (): void => {
      setMenu(null)
      void confirmDialog({ message: `${t('Delete')} ${filesLabel(lang, targets.length)}?`, confirmLabel: t('Delete'), danger: true }).then((ok) => {
        if (ok) void useGitStore.getState().deleteFiles(project, targets)
      })
    }
    const ignore = (): void => {
      setMenu(null)
      void window.piwright
        .gitIgnore(project, m.kind === 'dir' ? [m.path] : targets, repo.length > 0 ? repo : undefined)
        .then(() => useGitStore.getState().refresh(project))
    }
    const history = (): void => {
      setMenu(null)
      const rel = repo.length > 0 && m.path.startsWith(`${repo}/`) ? m.path.slice(repo.length + 1) : m.path
      const log = useGitLogStore.getState()
      log.setProject(project)
      if (!log.open) log.toggleOpen()
      void (async () => {
        if (useGitLogStore.getState().repo !== repo) await useGitLogStore.getState().setRepo(project, repo)
        await useGitLogStore.getState().setPathFilter(project, rel)
      })()
    }
    const entry = entries.find((e) => e.path === m.path)
    const conflict = entry !== undefined && (entry.index === 'U' || entry.worktree === 'U')
    const syncTargets =
      project.kind !== 'ssh'
        ? (settings?.projectDeployTargets[parentTabKey(project)] ?? []).filter((target) => mapDeployPath(target.mappings, m.path) !== null)
        : []
    return (
      <div
        className="files-menu"
        ref={menuRef}
        style={{ left: Math.min(m.x, window.innerWidth - 220), top: Math.min(m.y, window.innerHeight - 420) }}
      >
        {m.kind === 'file' && (
          <button className="project-menu-item" onClick={() => close(() => openDiff(m.path))}>
            {t('Open Diff')}
          </button>
        )}
        {m.kind === 'file' && (
          <button
            className="project-menu-item"
            onClick={() => close(() => useTabsStore.getState().openTab(project, { kind: 'file', path: m.path }))}
          >
            {t('Open in Editor')}
          </button>
        )}
        <button
          className="project-menu-item"
          onClick={() =>
            close(() =>
              void (m.section === 'changes'
                ? useGitStore.getState().stage(project, targets)
                : useGitStore.getState().unstage(project, targets))
            )
          }
        >
          {m.section === 'changes' ? t('Stage') : t('Unstage')}
        </button>
        <button className="project-menu-item danger" onClick={rollback}>
          {t('Rollback')}
        </button>
        <button className="project-menu-item danger" onClick={remove}>
          {t('Delete')}
        </button>
        {m.section === 'changes' && (
          <button className="project-menu-item" onClick={ignore}>
            {t('Add to .gitignore')}
          </button>
        )}
        {m.kind === 'file' && (
          <button className="project-menu-item" onClick={history}>
            {t('Show history')}
          </button>
        )}
        {m.kind === 'file' && (
          <button
            className="project-menu-item"
            onClick={() =>
              close(() =>
                useTabsStore.getState().openTab(project, { kind: 'blame', path: m.path, ...(repo.length > 0 ? { repo } : {}) })
              )
            }
          >
            {t('Annotate with Git Blame')}
          </button>
        )}
        {m.kind === 'file' && conflict && (
          <button
            className="project-menu-item"
            onClick={() => close(() => void useGitStore.getState().resolveConflictSide(project, m.path, 'ours'))}
          >
            {t('Resolve: Yours')}
          </button>
        )}
        {m.kind === 'file' && conflict && (
          <button
            className="project-menu-item"
            onClick={() => close(() => void useGitStore.getState().resolveConflictSide(project, m.path, 'theirs'))}
          >
            {t('Resolve: Theirs')}
          </button>
        )}
        <button className="project-menu-item" onClick={() => close(() => copyText(toHostAbsolute(project.dir, m.path, isWindows)))}>
          {t('Copy path')}
        </button>
        <button className="project-menu-item" onClick={() => close(() => copyText(m.path))}>
          {t('Copy relative path')}
        </button>
        {project.kind !== 'ssh' && canReveal && (
          <button className="project-menu-item" onClick={() => close(() => void window.piwright.filesReveal(project, m.path))}>
            {t('Show in folder')}
          </button>
        )}
        {m.kind === 'file' && (
          <button className="project-menu-item" onClick={() => close(() => injectIntoPrompt(`@${m.path}`))}>
            {t('Add to chat context')}
          </button>
        )}
        {syncTargets.map((target) => (
          <button key={target.id} className="project-menu-item" onClick={() => close(() => openSync(target, m.path))}>
            {t('Sync with {name}', { name: target.name })}
          </button>
        ))}
      </div>
    )
  }

  return (
    <aside className="git-panel" style={{ width }}>
      <div className="git-resizer" onMouseDown={startResize} />
      <div className="git-head">
        {conflict !== null && (
          <button
            className="icon git-conflict-btn"
            title={t('Resolve Conflicts')}
            onClick={() => useGitStore.getState().openConflicts()}
          >
            ⚠
          </button>
        )}
        {(status?.ahead ?? 0) > 0 && <span className="git-ab">↑{status?.ahead}</span>}
        {(status?.behind ?? 0) > 0 && <span className="git-ab">↓{status?.behind}</span>}
        <span className="spacer" />
        {repos.length > 1 && (
          <select
            className="git-repo-select"
            value={repo}
            title={t('Repository')}
            onChange={(e) => {
              if (project !== null) void useGitStore.getState().setRepo(project, e.target.value)
            }}
          >
            {repos.map((r) => (
              <option key={r.rel} value={r.rel}>
                {r.name}
              </option>
            ))}
          </select>
        )}
        {selected.size > 0 && (
          <>
            <span className="git-sel-count">{selected.size}</span>
            <button className="icon" title={`${t('Stage')} (${selected.size})`} onClick={massStage}>
              <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M8 3.5v9M3.5 8h9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" fill="none" />
              </svg>
            </button>
            <button className="icon" title={`${t('Unstage')} (${selected.size})`} onClick={massUnstage}>
              <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M3.5 8h9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" fill="none" />
              </svg>
            </button>
            <button className="icon" title={`${t('Rollback')} (${selected.size})`} onClick={() => void massDiscard()}>
              <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M6.5 3.5 3 7l3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
                <path d="M3 7h6a4 4 0 0 1 0 8H7" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
              </svg>
            </button>
            <button className="icon" title={`${t('Delete')} (${selected.size})`} onClick={() => void massDelete()}>
              <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M3 4.5h10M6.5 4.5v-2h3v2M4.5 4.5l.6 9h5.8l.6-9" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          </>
        )}
        <button className="icon" title={t('Refresh')} onClick={() => void refresh(project)}>
          <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M13.2 8A5.2 5.2 0 1 1 11.5 4.3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            <path d="M13.5 2.5v3h-3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <button
          className="icon"
          title={t('Collapse panel')}
          onClick={() => {
            useGitStore.getState().toggleOpen()
            persistPanel('git', { open: false })
          }}
        >
          <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3 8h10" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
        </button>
      </div>
      <ErrorBanner />
      <div className="git-body">
        {loading && status === null && <div className="panel-hint">{t('loading…')}</div>}
        {!loading && status === null && <div className="panel-hint">{t('Not a git repository')}</div>}
        {status !== null && (
          <>
            <div className="git-section-title">
              <Check
                checked={staged.length > 0 && staged.every((e) => selected.has(e.path))}
                indeterminate={staged.some((e) => selected.has(e.path)) && !staged.every((e) => selected.has(e.path))}
                onChange={() => selectMany(staged.map((e) => e.path), !staged.every((e) => selected.has(e.path)))}
              />
              {t('staged ({count})', { count: staged.length })}
            </div>
            {staged.length === 0 && <div className="panel-hint">{t('nothing staged')}</div>}
            <FileTree
              root={stagedTree}
              badgeOf={(e) => e.index}
              action="−"
              collapsed={collapsed}
              toggleCollapsed={toggleCollapsed}
              selected={selected}
              onCheck={toggleSelected}
              onSelectMany={selectMany}
              onOpen={openDiff}
              onToggle={(path) => void unstage(project, [path])}
              onMenu={(path, kind, section, subtree, x, y) => setMenu({ x, y, path, kind, section, subtree })}
              section="staged"
              repo={repo}
              lang={lang}
            />
            <div className="git-section-title">
              <Check
                checked={changes.length > 0 && changes.every((e) => selected.has(e.path))}
                indeterminate={changes.some((e) => selected.has(e.path)) && !changes.every((e) => selected.has(e.path))}
                onChange={() => selectMany(changes.map((e) => e.path), !changes.every((e) => selected.has(e.path)))}
              />
              {t('changes ({count})', { count: changes.length })}
            </div>
            {changes.length === 0 && <div className="panel-hint">{t('working tree clean')}</div>}
            <FileTree
              root={changesTree}
              badgeOf={(e) => (e.untracked ? '?' : e.worktree)}
              action="+"
              collapsed={collapsed}
              toggleCollapsed={toggleCollapsed}
              selected={selected}
              onCheck={toggleSelected}
              onSelectMany={selectMany}
              onOpen={openDiff}
              onToggle={(path) => void stage(project, [path])}
              onMenu={(path, kind, section, subtree, x, y) => setMenu({ x, y, path, kind, section, subtree })}
              section="changes"
              repo={repo}
              lang={lang}
            />
            <div className="git-commit">
              <label className="git-amend" title={t('Amend last commit (staged changes go into HEAD)')}>
                <input
                  type="checkbox"
                  checked={amend}
                  disabled={busy}
                  onChange={(e) => {
                    if (project !== null) void setAmend(project, e.target.checked)
                  }}
                />
                <span>{t('Amend')}</span>
              </label>
              <textarea
                value={message}
                placeholder={t('Commit message…')}
                rows={3}
                onChange={(e) => setMessage(e.target.value)}
              />
              <div className="git-buttons">
                <button className="gen" title={t('Generate commit message with pi')} disabled={generating || busy} onClick={() => void generate(project)}>
                  {generating ? '…' : '✨'}
                </button>
                <button
                  className="commit"
                  disabled={busy || message.trim().length === 0 || staged.length === 0}
                  onClick={() => void commit(project)}
                >
                  {amend ? t('Amend') : t('Commit')}
                </button>
                <button className="push" title="Ctrl+Shift+K" disabled={busy} onClick={() => void push(project)}>Push</button>
              </div>
            </div>
          </>
        )}
      </div>
      {menu !== null && renderMenu(menu)}
    </aside>
  )
}
