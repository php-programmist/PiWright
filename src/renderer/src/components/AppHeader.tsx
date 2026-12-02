/** Шапка приложения (референс PHPStorm): переключатель проекта, ветка с попапом,
 *  стрелки ahead/behind. Активный проект автоматически забирает изменения с remote
 *  (git fetch) — при переключении и раз в минуту. */
import { useEffect, useState } from 'react'
import { useGitStore } from '../stores/git'
import { useSessionsStore } from '../stores/sessions'
import { parentTabKey, useCenterProject, useTabsStore } from '../stores/tabs'
import { splitWorktreeHostDir } from '../../../shared/worktree'
import { useT } from '../lib/i18n'
import { useStatsStore } from '../stores/stats'
import { canonicalProject } from '../../../shared/stats'
import { normalizeDir } from '../../../shared/worktree'
import { BranchSelect } from './BranchSelect'
import { ChangelogModal } from './ChangelogModal'
import { kindLabel } from './SessionsPanel'
import type { UpdateStatus } from '../../../shared/ipc-contracts'

function dirName(dir: string): string {
  const parts = dir.replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || dir
}

const FETCH_INTERVAL_MS = 60_000

/** Селектор репозитория в шапке (между проектом и веткой); синхронизирован с git-панелью
 *  через один стор, виден только когда репозиториев больше одного. */
function HeaderRepoSelect(): React.JSX.Element | null {
  const project = useCenterProject()
  const repos = useGitStore((s) => s.repos)
  const repo = useGitStore((s) => s.repo)
  const t = useT()
  if (repos.length <= 1) return null
  return (
    <select
      className="hdr-repo-select"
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
  )
}

export function AppHeader(): React.JSX.Element | null {
  const project = useCenterProject()
  const projects = useSessionsStore((s) => s.projects)
  const status = useGitStore((s) => s.status)
  const t = useT()
  const [open, setOpen] = useState(false)
  const [version, setVersion] = useState('')
  const [changelogOpen, setChangelogOpen] = useState(false)
  const [updateFrom, setUpdateFrom] = useState<string | null>(null)
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus>({ availableVersion: null, phase: 'idle' })

  useEffect(() => {
    void window.piwright.appVersion().then(setVersion)
    void window.piwright.updateInfo().then((info) => {
      if (info.updatedFrom !== null) setUpdateFrom(info.updatedFrom)
    })
    void window.piwright.updateStatus().then(setUpdateStatus)
    return window.piwright.onUpdateEvent(setUpdateStatus)
  }, [])

  // Git-стор держит данные центрального проекта даже при закрытой панели Git.
  useEffect(() => {
    useGitStore.getState().setProject(project)
  }, [project])

  // Автоматический fetch активного проекта: при переключении/смене репозитория и по интервалу.
  // Ошибки fetch (нет сети/remote) молча игнорируются — стрелки просто не обновляются.
  const repo = useGitStore((s) => s.repo)
  useEffect(() => {
    if (project === null) return
    let cancelled = false
    const run = (): void => {
      const repoArg = useGitStore.getState().repo.length > 0 ? useGitStore.getState().repo : undefined
      void window.piwright.gitFetch(project, repoArg).then(() => {
        if (!cancelled) {
          void useGitStore.getState().refreshStatus(project, true)
          void useGitStore.getState().refreshBranchSync(project)
        }
      })
    }
    run()
    const timer = setInterval(run, FETCH_INTERVAL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [project, repo])

  const availableVersion = updateStatus.availableVersion
  const downloading = updateStatus.phase === 'downloading'
  const downloaded = updateStatus.phase === 'downloaded'

  const versionArea = (
    <>
      {updateFrom !== null && version !== '' && !changelogOpen && (
        <div className="update-popup" onClick={() => {
          setUpdateFrom(null)
          setChangelogOpen(true)
        }}>
          <div className="update-popup-text">
            <b>{t('PiWright updated to {version}', { version })}</b>
            <span>{t('Click the version to see what changed')}</span>
          </div>
          <button
            className="update-popup-close"
            title={t('Close')}
            onClick={(e) => {
              e.stopPropagation()
              setUpdateFrom(null)
            }}
          >
            ×
          </button>
        </div>
      )}
      {availableVersion !== null && (
        <div className="update-offer">
          <span className="update-offer-text">
            {t('Update available to version {version}', { version: availableVersion })}
          </span>
          <div className="update-offer-buttons">
            <button
              className="update-offer-install"
              disabled={downloading}
              onClick={() => void (downloaded ? window.piwright.installUpdate() : window.piwright.downloadUpdate()).then(setUpdateStatus)}
            >
              {downloading ? t('Downloading…') : downloaded ? t('Restart to update') : t('Download')}
            </button>
            <button
              className="update-offer-dismiss"
              disabled={downloading}
              title={t('Hide until the next version is released')}
              onClick={() => void window.piwright.dismissUpdate().then(setUpdateStatus)}
            >
              {t("Don't suggest this version")}
            </button>
          </div>
        </div>
      )}
      {version.length > 0 && (
        <span
          className="app-version clickable"
          title={t('Changelog')}
          onClick={() => {
            setUpdateFrom(null)
            setChangelogOpen(true)
          }}
        >
          v{version}
        </span>
      )}
      {changelogOpen && <ChangelogModal onClose={() => setChangelogOpen(false)} />}
    </>
  )

  if (project === null) {
    return (
      <header className="app-header">
        <span className="spacer" />
        {versionArea}
      </header>
    )
  }

  const activeKey = parentTabKey(project)
  const hostDir = splitWorktreeHostDir(project.dir)?.root ?? project.dir
  const hostRow = projects.find((p) => parentTabKey(p.project) === activeKey)
  const projectName = hostRow?.project.name ?? dirName(hostDir)
  const ahead = status?.ahead ?? 0
  const behind = status?.behind ?? 0

  return (
    <header className="app-header">
      <div className="menu-wrap">
        <button className={`hdr-project${open ? ' raised' : ''}`} title={hostDir} onClick={() => setOpen((v) => !v)}>
          <span className="hdr-project-name">{projectName}</span>
          <span className="branch-chevron">▾</span>
        </button>
        {open && <div className="popup-overlay" onClick={() => setOpen(false)} />}
        {open && (
          <div className="project-menu">
            {projects.map((row) => {
              const key = parentTabKey(row.project)
              return (
                <button
                  key={key}
                  className={`project-menu-item${key === activeKey ? ' current' : ''}`}
                  onClick={() => {
                    setOpen(false)
                    useTabsStore.getState().setActiveProject(key)
                  }}
                >
                  <span className="hdr-item-name">{row.project.name ?? dirName(row.project.dir)}</span>
                  <span className="kind-badge">{kindLabel(row.project.kind)}</span>
                </button>
              )
            })}
          </div>
        )}
      </div>
      <HeaderRepoSelect />
      <BranchSelect project={project} branch={status?.branch ?? null} detached={status?.detached ?? false} />
      {ahead > 0 && (
        <span className="hdr-arrow up" title={t('Ahead: {count}', { count: ahead })}>
          ↑{ahead}
        </span>
      )}
      {behind > 0 && (
        <span className="hdr-arrow down" title={t('Behind: {count}', { count: behind })}>
          ↓{behind}
        </span>
      )}
      <button
        className="icon"
        title={t('Statistics')}
        style={{ color: 'var(--yellow)' }}
        onClick={() => {
          useStatsStore.setState({ project: canonicalProject(normalizeDir(project.dir)) })
          useStatsStore.getState().openModal()
        }}
      >
        <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M14.14 10.59A6.67 6.67 0 1 1 5.33 1.89" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          <path d="M14.67 8A6.67 6.67 0 0 0 8 1.33V8Z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
        </svg>
      </button>
      <span className="spacer" />
      {versionArea}
    </header>
  )
}
