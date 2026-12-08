/** Просмотр диффа — контент вкладки проекта (вкладками управляет TabBar): стрелки (кнопки
 *  и клавиши ↑/↓) листают файлы контекста — у коммита файлы коммита, у рабочей копии изменённые
 *  файлы статуса — открывая недостающие вкладки; кнопка и F4 открывают сам файл;
 *  переключение unified/side-by-side. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { DiffEditor } from '../../components/DiffEditor'
import { useGitStore } from '../../stores/git'
import { useMrDiffStore } from '../../stores/mr-diff'
import { tabId, useTabsStore } from '../../stores/tabs'
import { useT } from '../../lib/i18n'
import { baseName } from './GitPanel'
import type { ProjectTab } from '../../stores/tabs'

export function DiffOverlay({ tab }: { tab: ProjectTab }): React.JSX.Element | null {
  const t = useT()
  const path = tab.path ?? ''
  const commitHash = tab.hash
  const repo = tab.repo
  const isMr = tab.iid !== undefined
  const mrEntry = useMrDiffStore((s) => (isMr ? s.contents[tabId(tab)] : undefined))
  const selectedPath = useGitStore((s) => s.selectedPath)
  const diff = useGitStore((s) => s.diff)
  const diffLoading = useGitStore((s) => s.diffLoading)
  const [sideBySide, setSideBySide] = useState(true)
  const [contextFiles, setContextFiles] = useState<string[] | null>(null)
  const loadedRef = useRef(false)

  useEffect(() => {
    if (isMr) return
    const git = useGitStore.getState()
    if (commitHash !== undefined) {
      if (git.selectedPath !== path || git.commitHash !== commitHash || (git.diff === null && !git.diffLoading)) {
        void git.openCommitFile(tab.project, commitHash, path, repo)
      }
      return
    }
    if (git.selectedPath !== path || (git.diff === null && !git.diffLoading)) void git.openFile(tab.project, path)
  }, [tab.project, path, commitHash, repo, isMr])

  // Дифф файла исчез из статуса (закоммичен/откачен) — закрываем его вкладку (только рабочая копия).
  useEffect(() => {
    if (commitHash !== undefined || isMr) return
    if (selectedPath === path) loadedRef.current = true
    if (loadedRef.current && selectedPath === null && !diffLoading) {
      loadedRef.current = false
      useTabsStore.getState().closeTab(tab.project, tabId(tab))
    }
  }, [selectedPath, diffLoading, tab, path, commitHash, isMr])

  // Список файлов контекста для листания стрелками: у коммита — файлы коммита,
  // у рабочей копии — изменённые файлы статуса.
  useEffect(() => {
    if (isMr) return
    let cancelled = false
    if (commitHash !== undefined) {
      void window.piwright.gitCommitFiles(tab.project, commitHash, repo).then((r) => {
        if (!cancelled) setContextFiles(r.ok ? r.files.map((f) => f.path) : null)
      })
    } else {
      void window.piwright.gitStatus(tab.project, repo ?? undefined).then((r) => {
        if (!cancelled) setContextFiles(r.ok && r.status !== null ? r.status.entries.map((e) => e.path) : null)
      })
    }
    return () => {
      cancelled = true
    }
  }, [tab.project, commitHash, repo, isMr])

  const step = useCallback(
    (delta: number): void => {
      if (isMr) {
        const entry = useMrDiffStore.getState().contents[tabId(tab)]
        if (entry === undefined || entry.paths.length < 2) return
        const index = entry.paths.indexOf(path)
        if (index < 0) return
        const nextPath = entry.paths[(index + delta + entry.paths.length) % entry.paths.length]
        useTabsStore.getState().openTab(tab.project, {
          kind: 'diff',
          path: nextPath,
          iid: tab.iid,
          ...(repo !== undefined && repo.length > 0 ? { repo } : {})
        })
        return
      }
      if (contextFiles === null || contextFiles.length < 2) return
      const index = contextFiles.indexOf(path)
      if (index < 0) return
      const nextPath = contextFiles[(index + delta + contextFiles.length) % contextFiles.length]
      const git = useGitStore.getState()
      if (commitHash !== undefined) {
        useTabsStore.getState().openTab(tab.project, { kind: 'diff', path: nextPath, hash: commitHash, repo })
        void git.openCommitFile(tab.project, commitHash, nextPath, repo)
      } else {
        useTabsStore.getState().openTab(tab.project, { kind: 'diff', path: nextPath })
        void git.openFile(tab.project, nextPath)
      }
    },
    [contextFiles, path, commitHash, repo, tab, isMr]
  )

  // Клавиши ↑/↓ листают диффы, пока фокус не внутри Monaco/поля ввода (там стрелки — курсор).
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
      if (e.target instanceof Element && e.target.closest('.monaco-editor, input, textarea, select')) return
      e.preventDefault()
      step(e.key === 'ArrowDown' ? 1 : -1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [step])

  const openFile = useCallback((): void => {
    useTabsStore.getState().openTab(tab.project, { kind: 'file', path })
  }, [tab.project, path])

  // F4 открывает сам файл — работает и при фокусе в Monaco (у Monaco нет своей привязки F4).
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return
      if (e.key !== 'F4') return
      e.preventDefault()
      openFile()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [openFile])

  return (
    <div className="diff-overlay">
      <div className="diff-head">
        <button className="icon" title={t('Previous file')} onClick={() => step(-1)}>↑</button>
        <button className="icon" title={t('Next file')} onClick={() => step(1)}>↓</button>
        <span className="diff-title" title={path}>{baseName(path)}</span>
        <span className="spacer" />
        <button className="icon" title={t('Open file')} onClick={openFile}>
          <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M4 1.5h5l3 3v10H4z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
            <path d="M9 1.5v3h3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
          </svg>
        </button>
        <button className={`diff-mode${sideBySide ? '' : ' active'}`} title={t('Unified diff')} onClick={() => setSideBySide(false)}>
          {t('Unified')}
        </button>
        <button className={`diff-mode${sideBySide ? ' active' : ''}`} title={t('Side-by-side diff')} onClick={() => setSideBySide(true)}>
          {t('Split')}
        </button>
      </div>
      <div className="diff-body">
        {isMr && mrEntry === undefined && <div className="panel-hint">{t('No diff')}</div>}
        {isMr && mrEntry?.binary === true && <div className="panel-hint" data-testid="gitlab-mr-binary">{t('Binary file')}</div>}
        {isMr && mrEntry !== undefined && !mrEntry.binary && (
          <DiffEditor path={path} original={mrEntry.original} modified={mrEntry.modified} sideBySide={sideBySide} />
        )}
        {!isMr && diffLoading && <div className="panel-hint">{t('loading…')}</div>}
        {!isMr && !diffLoading && diff !== null && (
          <DiffEditor path={path} original={diff.original} modified={diff.modified} sideBySide={sideBySide} />
        )}
      </div>
    </div>
  )
}
