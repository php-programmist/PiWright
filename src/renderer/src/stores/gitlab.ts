import { create } from 'zustand'
import type { GitRepoInfo, ProjectEntry } from '../../../shared/ipc-contracts'
import type { GitLabMergeRequestRow, GitLabPipelineRow } from '../../../shared/gitlab-lists'
import { GLAB_CHECK_FAILED, type GlabProbeResult } from '../../../shared/glab-probe'
import { setProjectGitRepo } from '../../../shared/git-repos'
import { projectKey, useSessionsStore } from './sessions'

export type GitLabSegment = 'mrs' | 'pipelines'

interface GitLabState {
  open: boolean
  height: number
  project: ProjectEntry | null
  projectKey: string | null
  segment: GitLabSegment
  repos: GitRepoInfo[]
  repo: string
  mrs: GitLabMergeRequestRow[]
  pipelines: GitLabPipelineRow[]
  mrsLoaded: boolean
  pipelinesLoaded: boolean
  loading: boolean
  error: string | null
  /** Set when glab is missing or not logged in. The dock body renders these lines instead of a list. */
  probe: GlabProbeResult | null
  /** Create-MR modal. repo is the dock selection at open time ('' = project root). */
  createDialog: { project: ProjectEntry; repo: string } | null
  toggleOpen: () => void
  setHeight: (height: number) => void
  setProject: (project: ProjectEntry | null) => void
  setSegment: (segment: GitLabSegment) => void
  loadRepos: (project: ProjectEntry) => Promise<void>
  setRepo: (project: ProjectEntry, repo: string) => Promise<void>
  refresh: (project: ProjectEntry) => Promise<void>
  /** Reload open MRs without switching the dock segment. */
  reloadMergeRequests: (project: ProjectEntry) => Promise<void>
  requestCreateMr: () => void
  closeCreateDialog: () => void
}

export const useGitLabStore = create<GitLabState>((set, get) => {
  let request = 0
  return {
    open: false,
    height: 300,
    project: null,
    projectKey: null,
    segment: 'mrs',
    repos: [],
    repo: '',
    mrs: [],
    pipelines: [],
    mrsLoaded: false,
    pipelinesLoaded: false,
    loading: false,
    error: null,
    probe: null,
    createDialog: null,
    toggleOpen: () => set((state) => ({ open: !state.open })),
    setHeight: (height) => set({ height: Math.min(Math.max(height, 120), window.innerHeight - 160) }),
    setProject: (project) => {
      const key = project === null ? null : projectKey(project)
      if (key === get().projectKey) {
        set({ project })
        return
      }
      request += 1
      set({
        project,
        projectKey: key,
        repos: [],
        repo: '',
        mrs: [],
        pipelines: [],
        mrsLoaded: false,
        pipelinesLoaded: false,
        loading: false,
        error: null,
        probe: null,
        createDialog: null
      })
    },
    setSegment: (segment) => {
      set({ segment })
      const project = get().project
      if (project === null || !get().open) return
      const loaded = segment === 'mrs' ? get().mrsLoaded : get().pipelinesLoaded
      if (!loaded) void get().refresh(project)
    },
    loadRepos: async (project) => {
      if (projectKey(project) !== get().projectKey) return
      const result = await window.piwright.gitRepos(project)
      if (projectKey(project) !== get().projectKey || !result.ok) return
      const repos = result.repos
      const saved = useSessionsStore.getState().settings?.projectGitRepos[projectKey(project)]
      const repo =
        saved !== undefined && repos.some((entry) => entry.rel === saved)
          ? saved
          : (repos.find((entry) => entry.rel === '') ?? repos[0])?.rel ?? ''
      if (repo !== get().repo) {
        set({ repos, repo, mrs: [], pipelines: [], mrsLoaded: false, pipelinesLoaded: false })
        return
      }
      set({ repos, repo })
    },
    setRepo: async (project, repo) => {
      if (projectKey(project) !== get().projectKey || get().repo === repo) return
      set({ repo, mrs: [], pipelines: [], mrsLoaded: false, pipelinesLoaded: false, error: null, probe: null })
      const sessions = useSessionsStore.getState()
      if (sessions.settings !== null) {
        const saved = await window.piwright
          .setSettings(setProjectGitRepo(sessions.settings, projectKey(project), repo.length > 0 ? repo : null))
          .catch(() => null)
        if (saved !== null) sessions.setSettings(saved)
      }
      await get().refresh(project)
    },
    refresh: async (project) => {
      const id = ++request
      const key = projectKey(project)
      if (key !== get().projectKey) return
      set({ loading: true, error: null, probe: null })
      const probe = await window.piwright.gitlabProbe(project).catch(() => null)
      if (id !== request || key !== get().projectKey) return
      if (probe === null) {
        set({ loading: false, error: GLAB_CHECK_FAILED, probe: null })
        return
      }
      if (!probe.ok || !probe.authenticated) {
        set({
          loading: false,
          probe,
          error: null,
          mrs: [],
          pipelines: [],
          mrsLoaded: false,
          pipelinesLoaded: false
        })
        return
      }
      const repo = get().repo.length > 0 ? get().repo : undefined
      const segment = get().segment
      if (segment === 'mrs') {
        const result = await window.piwright.gitlabMergeRequests(project, repo)
        if (id !== request || key !== get().projectKey) return
        if (!result.ok) {
          set({ loading: false, error: result.error ?? 'glab failed', probe: null, mrsLoaded: false })
          return
        }
        set({ loading: false, error: null, probe: null, mrs: result.items, mrsLoaded: true })
        return
      }
      const result = await window.piwright.gitlabPipelines(project, repo)
      if (id !== request || key !== get().projectKey) return
      if (!result.ok) {
        set({ loading: false, error: result.error ?? 'glab failed', probe: null, pipelinesLoaded: false })
        return
      }
      set({ loading: false, error: null, probe: null, pipelines: result.items, pipelinesLoaded: true })
    },
    reloadMergeRequests: async (project) => {
      const id = ++request
      const key = projectKey(project)
      if (key !== get().projectKey) return
      const repo = get().repo.length > 0 ? get().repo : undefined
      const result = await window.piwright.gitlabMergeRequests(project, repo)
      if (id !== request || key !== get().projectKey) return
      if (!result.ok) {
        set({ error: result.error ?? 'glab failed', mrsLoaded: false })
        return
      }
      set({ error: null, probe: null, mrs: result.items, mrsLoaded: true })
    },
    requestCreateMr: () => {
      const project = get().project
      if (project === null || get().createDialog !== null) return
      set({ createDialog: { project, repo: get().repo } })
    },
    closeCreateDialog: () => set({ createDialog: null })
  }
})
