import { create } from 'zustand'
import type {
  GitBranchSync,
  GitCheckoutMode,
  GitRepoInfo,
  GitSequencerState,
  GitStatus,
  ProjectEntry
} from '../../../shared/ipc-contracts'
import { setProjectGitRepo } from '../../../shared/git-repos'
import { parseCheckoutBlockedFiles } from '../../../shared/checkout-problem'
import { confirmDialog } from '../lib/confirm'
import { refreshOpenGitLog } from './refresh-open-git-log'
import { projectKey, useSessionsStore } from './sessions'

/** Диалог «Git Checkout Problem»: чекаут name заблокирован локальными изменениями файлов. */
interface CheckoutProblemState {
  project: ProjectEntry
  name: string
  files: string[]
  error: string
  /** Репозиторий операции ('' — корень проекта). */
  repo: string
}

/** Состояние git-панели для активного проекта; смена проекта сбрасывает всё, кроме open/width. */
type GitData = Pick<
  GitState,
  | 'projectKey'
  | 'status'
  | 'loading'
  | 'error'
  | 'selectedPath'
  | 'commitHash'
  | 'diff'
  | 'diffLoading'
  | 'message'
  | 'amend'
  | 'generating'
  | 'busy'
  | 'branches'
  | 'branchSync'
  | 'conflict'
  | 'conflictOpen'
  | 'repos'
  | 'repo'
  | 'pushDialog'
  | 'checkoutProblem'
>

interface GitState {
  /** Панель видима (кнопка в вертикальной панели справа). */
  open: boolean
  /** Ширина панели, тянется за левую границу. */
  width: number
  projectKey: string | null
  status: GitStatus | null
  loading: boolean
  error: string | null
  selectedPath: string | null
  /** Хеш коммита открытого диффа (null — дифф рабочей копии). */
  commitHash: string | null
  diff: { original: string; modified: string } | null
  diffLoading: boolean
  message: string
  /** Режим amend: кнопка коммита вливает staged в HEAD (`commit --amend`). */
  amend: boolean
  generating: boolean
  busy: boolean
  branches: string[]
  /** Ahead/behind по локальным веткам (для стрелок в селекторе); обновляется после fetch/push/pull. */
  branchSync: GitBranchSync[]
  /** Sequencer в процессе (rebase/merge с конфликтами); null — конфликтов нет. */
  conflict: { state: GitSequencerState; repoRoot: string | null } | null
  /** Открыт диалог Resolve Conflicts. */
  conflictOpen: boolean
  /** Репозитории проекта (селектор виден, когда их больше одного; '' — корень проекта). */
  repos: GitRepoInfo[]
  /** Выбранный репозиторий: rel от корня проекта, '' — сам проект. Персистится в настройках проекта. */
  repo: string
  /** Диалог push: ветка, которую подтвердили, но ещё не отправили. branch null — detached HEAD. */
  pushDialog: { project: ProjectEntry; repo: string; branch: string | null; forceWithLease: boolean } | null
  /** Неблочный чекаут отклонён локальными изменениями — открыт диалог «Git Checkout Problem». */
  checkoutProblem: CheckoutProblemState | null
  setProject: (project: ProjectEntry | null) => void
  refresh: (project: ProjectEntry) => Promise<void>
  /** Только статус; silent — не трогать error/status при сбое (поллинг, конец хода). */
  refreshStatus: (project: ProjectEntry, silent?: boolean) => Promise<void>
  /** Только ahead/behind веток; при сбое данные остаются старыми (стрелки просто не обновляются). */
  refreshBranchSync: (project: ProjectEntry) => Promise<void>
  openFile: (project: ProjectEntry, path: string) => Promise<void>
  /** Дифф файла в коммите (из истории Git); repo — вложенный репозиторий. */
  openCommitFile: (project: ProjectEntry, hash: string, path: string, repo?: string) => Promise<void>
  closeFile: () => void
  stage: (project: ProjectEntry, paths: string[]) => Promise<void>
  unstage: (project: ProjectEntry, paths: string[]) => Promise<void>
  /** Откатить изменения выбранных файлов к HEAD (untracked — удалить с диска). */
  discard: (project: ProjectEntry, paths: string[]) => Promise<void>
  /** Удалить файлы с диска (массовое действие панели Git). */
  deleteFiles: (project: ProjectEntry, paths: string[]) => Promise<void>
  commit: (project: ProjectEntry) => Promise<void>
  /** Включить/выключить режим amend; включение префиллит поле сообщением HEAD. */
  setAmend: (project: ProjectEntry, value: boolean) => Promise<void>
  push: (project: ProjectEntry) => Promise<void>
  /** Открыть диалог push конкретной ветки (кнопки в подменю селектора веток). */
  pushBranch: (project: ProjectEntry, branch: string, forceWithLease: boolean) => Promise<void>
  /** Отправить то, что открыто в диалоге. `tags` — имена тегов из превью, если галка включена. */
  confirmPush: (tags: string[], tagsOnly?: boolean, forceWithLease?: boolean) => Promise<void>
  /** Pull ветки: rebase/merge — текущая, ff — не текущая. */
  pullBranch: (project: ProjectEntry, branch: string, mode: 'rebase' | 'merge' | 'ff') => Promise<void>
  /** Перебазировать текущую ветку на onto (пункт подменю ветки). */
  rebase: (project: ProjectEntry, onto: string) => Promise<void>
  /** Чекаут branch и перебазировать её на onto (пункт подменю ветки). */
  checkoutRebase: (project: ProjectEntry, branch: string, onto: string) => Promise<void>
  /** Состояние sequencer'а (rebase/merge в процессе); при конфликте — открыть диалог. */
  refreshConflict: (project: ProjectEntry) => Promise<void>
  openConflicts: () => void
  closeConflicts: () => void
  /** Разрешить конфликт одной стороной (Yours/Theirs) — checkout + add. */
  resolveConflictSide: (project: ProjectEntry, path: string, side: 'ours' | 'theirs') => Promise<void>
  /** Завершить rebase/merge после разрешения конфликтов. */
  continueConflict: (project: ProjectEntry) => Promise<void>
  /** Отменить rebase/merge. */
  abortConflict: (project: ProjectEntry) => Promise<void>
  checkout: (project: ProjectEntry, name: string, create: boolean, startPoint?: string) => Promise<void>
  /** Выбор в диалоге «Git Checkout Problem»: force/smart — повторить чекаут, cancel — закрыть. */
  checkoutResolve: (mode: GitCheckoutMode | 'cancel') => Promise<void>
  renameBranch: (project: ProjectEntry, oldName: string, newName: string) => Promise<void>
  deleteBranch: (project: ProjectEntry, name: string) => Promise<void>
  generate: (project: ProjectEntry) => Promise<void>
  setMessage: (message: string) => void
  setError: (error: string | null) => void
  toggleOpen: () => void
  setWidth: (width: number) => void
  /** Подгрузить список репозиториев и дефолт (персист → корень → первый). */
  loadRepos: (project: ProjectEntry) => Promise<void>
  /** Выбрать репозиторий: персист в настройках проекта, сброс выбора, перезагрузка. */
  setRepo: (project: ProjectEntry, repo: string) => Promise<void>
}

function resetState(): GitData {
  return {
    projectKey: null,
    status: null,
    loading: false,
    error: null,
    selectedPath: null,
    commitHash: null,
    diff: null,
    diffLoading: false,
    message: '',
    amend: false,
    generating: false,
    busy: false,
    branches: [],
    branchSync: [],
    conflict: null,
    conflictOpen: false,
    repos: [],
    repo: '',
    pushDialog: null,
    checkoutProblem: null
  }
}

export const useGitStore = create<GitState>((set, get) => {
  /** После неудачной операции: обновить статус (конфликтные файлы) + sequencer-состояние,
   *  открыть диалог, если rebase/merge в процессе. */
  const afterOpFailure = async (project: ProjectEntry): Promise<void> => {
    await Promise.all([get().refreshStatus(project, true), get().refreshConflict(project)])
    if (get().conflict !== null) set({ conflictOpen: true })
  }

  /** Провал чекаута: блокировка локальными изменениями — диалог «Git Checkout Problem»,
   *  прочие ошибки — модальный диалог с ошибкой (виден при закрытой Git-панели). */
  const reportCheckoutFailure = (project: ProjectEntry, name: string, error: string | null, repo: string): void => {
    const message = error ?? 'Checkout failed'
    const files = parseCheckoutBlockedFiles(message)
    if (files !== null) {
      set({ checkoutProblem: { project, name, files, error: message, repo } })
      return
    }
    void confirmDialog({ message, okOnly: true })
  }

  return {
  open: true,
  width: 340,
  ...resetState(),

  setProject: (project) => {
    const key = project === null ? null : projectKey(project)
    if (get().projectKey === key) return
    set({ ...resetState(), projectKey: key })
    if (project !== null) void get().refresh(project)
  },

  refresh: async (project) => {
    if (projectKey(project) !== get().projectKey) return
    set({ loading: true })
    // Репозитории ещё не известны (смена проекта) — сначала список + дефолт выбора,
    // иначе статус уйдёт в корень, которого может не быть.
    if (get().repos.length === 0) await get().loadRepos(project)
    if (projectKey(project) !== get().projectKey) return
    const repo = get().repo.length > 0 ? get().repo : undefined
    const [statusResult, branchesResult, syncResult, conflictResult] = await Promise.all([
      window.piwright.gitStatus(project, repo),
      window.piwright.gitBranches(project, false, repo),
      window.piwright.gitBranchSync(project, repo),
      window.piwright.gitConflictState(project)
    ])
    set((state) => ({
      loading: false,
      status: statusResult.ok ? statusResult.status : state.status,
      error: statusResult.ok ? state.error : statusResult.error,
      branches: branchesResult.branches,
      branchSync: syncResult.ok ? syncResult.branches : state.branchSync,
      conflict:
        conflictResult.ok && conflictResult.state !== 'none'
          ? { state: conflictResult.state, repoRoot: conflictResult.repoRoot }
          : null
    }))
  },

  loadRepos: async (project) => {
    if (projectKey(project) !== get().projectKey) return
    const result = await window.piwright.gitRepos(project)
    if (projectKey(project) !== get().projectKey || !result.ok) return
    const repos = result.repos
    // Дефолт выбора (repos пуст → выбор сброшен): сохранённый в настройках проекта →
    // корень (если он репозиторий) → первый из списка.
    const saved = useSessionsStore.getState().settings?.projectGitRepos[projectKey(project)]
    const repo =
      saved !== undefined && repos.some((r) => r.rel === saved)
        ? saved
        : (repos.find((r) => r.rel === '') ?? repos[0])?.rel ?? ''
    set({ repos, repo })
  },

  setRepo: async (project, repo) => {
    if (projectKey(project) !== get().projectKey || get().repo === repo) return
    set({ repo, status: null, selectedPath: null, diff: null, commitHash: null, pushDialog: null })
    // Персист в настройках проекта (переживает перезапуск; панель и шапка читают один стор).
    const sessions = useSessionsStore.getState()
    if (sessions.settings !== null) {
      const saved = await window.piwright
        .setSettings(setProjectGitRepo(sessions.settings, projectKey(project), repo.length > 0 ? repo : null))
        .catch(() => null)
      if (saved !== null) sessions.setSettings(saved)
    }
    await get().refresh(project)
  },

  refreshStatus: async (project, silent = false) => {
    if (projectKey(project) !== get().projectKey) return
    const result = await window.piwright.gitStatus(project, get().repo.length > 0 ? get().repo : undefined)
    set((state) => {
      if (!result.ok) return silent ? state : { error: result.error }
      return { status: result.status }
    })
  },

  refreshBranchSync: async (project) => {
    if (projectKey(project) !== get().projectKey) return
    const result = await window.piwright.gitBranchSync(project, get().repo.length > 0 ? get().repo : undefined)
    if (result.ok) set({ branchSync: result.branches })
  },

  openFile: async (project, path) => {
    set({ selectedPath: path, commitHash: null, diff: null, diffLoading: true, error: null })
    const result = await window.piwright.gitFileDiff(project, path)
    set((state) =>
      state.selectedPath === path && state.commitHash === null
        ? { diffLoading: false, diff: result.ok ? { original: result.original, modified: result.modified } : null, error: result.ok ? state.error : result.error }
        : state
    )
  },

  openCommitFile: async (project, hash, path, repo) => {
    set({ selectedPath: path, commitHash: hash, diff: null, diffLoading: true, error: null })
    const result = await window.piwright.gitCommitFileDiff(project, hash, path, repo)
    set((state) =>
      state.selectedPath === path && state.commitHash === hash
        ? { diffLoading: false, diff: result.ok ? { original: result.original, modified: result.modified } : null, error: result.ok ? state.error : result.error }
        : state
    )
  },

  closeFile: () => set({ selectedPath: null, diff: null, diffLoading: false }),

  stage: async (project, paths) => {
    set({ busy: true, error: null })
    const result = await window.piwright.gitStage(project, paths)
    set({ busy: false, error: result.ok ? null : result.error })
    if (result.ok) await get().refresh(project)
  },

  unstage: async (project, paths) => {
    set({ busy: true, error: null })
    const result = await window.piwright.gitUnstage(project, paths)
    set({ busy: false, error: result.ok ? null : result.error })
    if (result.ok) await get().refresh(project)
  },

  discard: async (project, paths) => {
    set({ busy: true, error: null })
    const result = await window.piwright.gitDiscard(project, paths)
    set({ busy: false, error: result.ok ? null : result.error })
    if (result.ok) {
      const opened = get().selectedPath
      if (opened !== null && paths.includes(opened)) get().closeFile()
      await get().refresh(project)
    }
  },

  deleteFiles: async (project, paths) => {
    set({ busy: true, error: null })
    const result = await window.piwright.filesDeleteMany(project, paths)
    set({ busy: false, error: result.ok ? null : result.error })
    if (result.ok) {
      const opened = get().selectedPath
      if (opened !== null && paths.includes(opened)) get().closeFile()
      await get().refresh(project)
    }
  },

  commit: async (project) => {
    const message = get().message.trim()
    if (message.length === 0) return
    const amend = get().amend
    const repo = get().repo.length > 0 ? get().repo : undefined
    set({ busy: true, error: null })
    const result = await window.piwright.gitCommit(project, message, amend, repo)
    if (result.ok) {
      const repoArg = get().repo.length > 0 ? get().repo : undefined
      const status = await window.piwright.gitStatus(project, repoArg)
      const stillThere = status.ok && status.status !== null && status.status.entries.some((e) => e.path === get().selectedPath)
      set({ busy: false, message: '', amend: false, status: status.ok ? status.status : get().status })
      if (!stillThere) get().closeFile()
      refreshOpenGitLog(project, repo ?? '')
    } else {
      set({ busy: false, error: result.error })
    }
  },

  setAmend: async (project, value) => {
    if (!value) {
      set({ amend: false, message: '' })
      return
    }
    set({ amend: true })
    // Префилл сообщением HEAD выбранного репозитория.
    const repo = get().repo.length > 0 ? get().repo : undefined
    const result = await window.piwright.gitHeadMessage(project, repo)
    if (get().amend && result.ok && result.message.length > 0) set({ message: result.message })
  },

  push: async (project) => {
    const status = get().status
    set({
      error: null,
      pushDialog: {
        project,
        repo: get().repo,
        branch: status !== null && !status.detached ? status.branch : null,
        forceWithLease: false
      }
    })
  },

  pushBranch: async (project, branch, forceWithLease) => {
    set({
      error: null,
      pushDialog: { project, repo: get().repo, branch, forceWithLease }
    })
  },

  confirmPush: async (tags, tagsOnly = false, forceWithLease?: boolean) => {
    const dialog = get().pushDialog
    if (dialog === null) return
    const force = forceWithLease ?? dialog.forceWithLease
    set({ busy: true, error: null })
    const repo = dialog.repo.length > 0 ? dialog.repo : undefined
    const result =
      dialog.branch === null
        ? await window.piwright.gitPush(dialog.project, repo, tags, tagsOnly)
        : await window.piwright.gitPushBranch(dialog.project, dialog.branch, force, repo, tags, tagsOnly)
    const stillOpen = get().pushDialog !== null
    const sameProject = projectKey(dialog.project) === get().projectKey
    set({
      busy: false,
      error: result.ok || !sameProject ? null : result.error,
      pushDialog: result.ok || !stillOpen ? null : get().pushDialog
    })
    if (result.ok && sameProject) await get().refresh(dialog.project)
    if (result.ok) refreshOpenGitLog(dialog.project, dialog.repo)
  },

  pullBranch: async (project, branch, mode) => {
    set({ busy: true, error: null })
    const repoRel = get().repo
    const result = await window.piwright.gitPullBranch(project, branch, mode, repoRel.length > 0 ? repoRel : undefined)
    set({ busy: false, error: result.ok ? null : result.error })
    if (result.ok) await get().refresh(project)
    else await afterOpFailure(project)
    refreshOpenGitLog(project, repoRel)
  },

  rebase: async (project, onto) => {
    set({ busy: true, error: null })
    const repoRel = get().repo
    const result = await window.piwright.gitRebase(project, onto, repoRel.length > 0 ? repoRel : undefined)
    set({ busy: false, error: result.ok ? null : result.error })
    if (result.ok) await get().refresh(project)
    else await afterOpFailure(project)
    refreshOpenGitLog(project, repoRel)
  },

  checkoutRebase: async (project, branch, onto) => {
    set({ busy: true, error: null })
    const repoRel = get().repo
    const repo = repoRel.length > 0 ? repoRel : undefined
    const result = await window.piwright.gitCheckoutRebase(project, branch, onto, repo)
    set({ busy: false, error: result.ok ? null : result.error })
    if (result.ok) {
      get().closeFile()
      await get().refresh(project)
    } else {
      await afterOpFailure(project)
      // Без sequencer-конфликта ошибка ушла бы только в баннер Git-панели — дублируем модально.
      if (result.error !== null && get().conflictOpen === false) {
        void confirmDialog({ message: result.error, okOnly: true })
      }
    }
    refreshOpenGitLog(project, repoRel)
  },

  refreshConflict: async (project) => {
    if (projectKey(project) !== get().projectKey) return
    const result = await window.piwright.gitConflictState(project)
    if (!result.ok) return
    set({ conflict: result.state === 'none' ? null : { state: result.state, repoRoot: result.repoRoot } })
  },

  openConflicts: () => set({ conflictOpen: true }),

  closeConflicts: () => set({ conflictOpen: false }),

  resolveConflictSide: async (project, path, side) => {
    set({ busy: true, error: null })
    const result = await window.piwright.gitConflictResolve(project, path, side)
    set({ busy: false, error: result.ok ? null : result.error })
    if (result.ok) await get().refreshStatus(project, true)
  },

  continueConflict: async (project) => {
    set({ busy: true, error: null })
    const result = await window.piwright.gitConflictContinue(project)
    set({ busy: false, error: result.ok ? null : result.error })
    await get().refresh(project)
    if (get().conflict === null) set({ conflictOpen: false })
    refreshOpenGitLog(project)
  },

  abortConflict: async (project) => {
    set({ busy: true, error: null })
    const result = await window.piwright.gitConflictAbort(project)
    set({ busy: false, error: result.ok ? null : result.error })
    if (result.ok) {
      set({ conflictOpen: false })
      await get().refresh(project)
      refreshOpenGitLog(project)
    }
  },

  checkout: async (project, name, create, startPoint) => {
    set({ busy: true, error: null })
    const repoRel = get().repo
    const repo = repoRel.length > 0 ? repoRel : undefined
    const result = await window.piwright.gitCheckout(project, name, create, startPoint, repo)
    if (!result.ok) {
      set({ busy: false })
      reportCheckoutFailure(project, name, result.error, repoRel)
      return
    }
    get().closeFile()
    await get().refresh(project)
    set({ busy: false })
    refreshOpenGitLog(project, repoRel)
  },

  checkoutResolve: async (mode) => {
    const problem = get().checkoutProblem
    if (problem === null) return
    set({ checkoutProblem: null })
    if (mode === 'cancel') return
    set({ busy: true, error: null })
    const result = await window.piwright.gitCheckout(
      problem.project,
      problem.name,
      false,
      undefined,
      problem.repo.length > 0 ? problem.repo : undefined,
      mode
    )
    if (!result.ok) {
      set({ busy: false })
      reportCheckoutFailure(problem.project, problem.name, result.error, problem.repo)
      return
    }
    get().closeFile()
    await get().refresh(problem.project)
    set({ busy: false })
    refreshOpenGitLog(problem.project, problem.repo)
  },

  renameBranch: async (project, oldName, newName) => {
    set({ busy: true, error: null })
    const repoRel = get().repo
    const result = await window.piwright.gitBranchRename(project, oldName, newName, repoRel.length > 0 ? repoRel : undefined)
    set({ busy: false, error: result.ok ? null : result.error })
    if (result.ok) {
      await get().refresh(project)
      refreshOpenGitLog(project, repoRel)
    }
  },

  deleteBranch: async (project, name) => {
    set({ busy: true, error: null })
    const repoRel = get().repo
    const result = await window.piwright.gitBranchDelete(project, name, repoRel.length > 0 ? repoRel : undefined)
    set({ busy: false, error: result.ok ? null : result.error })
    if (result.ok) {
      await get().refresh(project)
      refreshOpenGitLog(project, repoRel)
    }
  },

  generate: async (project) => {
    set({ generating: true, error: null })
    const result = await window.piwright.gitGenerateMessage(project, get().repo.length > 0 ? get().repo : undefined)
    set((state) => ({
      generating: false,
      message: result.ok ? result.message : state.message,
      error: result.ok ? null : result.error
    }))
  },

  setMessage: (message) => set({ message }),
  setError: (error) => set({ error }),
  toggleOpen: () => set((state) => ({ open: !state.open })),
  setWidth: (width) => set({ width: Math.min(Math.max(width, 280), window.innerWidth - 560) })
  }
})
