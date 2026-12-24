import { beforeEach, describe, expect, it } from 'vitest'
import type { ProjectEntry } from '../shared/ipc-contracts'
import { useGitStore } from '../renderer/src/stores/git'
import { useGitLogStore } from '../renderer/src/stores/gitlog'
import { projectKey } from '../renderer/src/stores/sessions'

const project: ProjectEntry = { kind: 'native', dir: 'D:\\tmp\\proj' }
const key = projectKey(project)

const refreshes: ProjectEntry[] = []

function fakeApi(): void {
  ;(globalThis as unknown as { window: unknown }).window = {
    piwright: {
      gitCommit: async () => ({ ok: true, error: null }),
      gitStatus: async () => ({
        ok: true,
        error: null,
        status: { branch: 'main', upstream: null, ahead: null, behind: null, detached: false, entries: [] }
      }),
      gitCheckout: async () => ({ ok: true, error: null }),
      gitPullBranch: async () => ({ ok: false, error: 'conflict' }),
      gitStage: async () => ({ ok: true, error: null }),
      gitBranches: async () => ({ ok: true, error: null, branches: ['main'] }),
      gitBranchSync: async () => ({ ok: true, error: null, branches: [] }),
      gitConflictState: async () => ({ ok: true, error: null, state: 'none', repoRoot: null }),
      gitRepos: async () => ({ ok: true, error: null, repos: [] })
    }
  }
}

function armLog(open: boolean, repo = ''): void {
  refreshes.length = 0
  useGitLogStore.setState({
    open,
    projectKey: key,
    repo,
    refresh: async (p: ProjectEntry) => {
      refreshes.push(p)
    }
  })
}

describe('open git log refresh after history and ref changes', () => {
  beforeEach(() => {
    fakeApi()
    useGitStore.setState({
      projectKey: key,
      repo: '',
      repos: [{ rel: '', name: 'proj' }],
      message: 'ship it',
      amend: false,
      busy: false,
      error: null,
      selectedPath: null,
      status: { branch: 'main', upstream: null, ahead: 0, behind: 0, detached: false, entries: [] },
      pushDialog: null,
      checkoutProblem: null,
      conflict: null,
      conflictOpen: false
    })
    armLog(false)
  })

  it('refreshes an open log after commit and checkout', async () => {
    armLog(true)
    await useGitStore.getState().commit(project)
    await useGitStore.getState().checkout(project, 'dev', false)
    expect(refreshes).toEqual([project, project])
  })

  it('does not refresh a closed log after commit', async () => {
    armLog(false)
    await useGitStore.getState().commit(project)
    expect(refreshes).toEqual([])
  })

  it('refreshes after a pull that stops on conflicts', async () => {
    armLog(true)
    await useGitStore.getState().pullBranch(project, 'main', 'rebase')
    expect(refreshes).toEqual([project])
  })

  it('skips refresh when the open log shows a different repository', async () => {
    armLog(true, 'spec')
    await useGitStore.getState().commit(project)
    expect(refreshes).toEqual([])
  })

  it('does not refresh after staging', async () => {
    armLog(true)
    await useGitStore.getState().stage(project, ['a.txt'])
    expect(refreshes).toEqual([])
  })

  it('does not refresh when commit returns before any RPC', async () => {
    armLog(true)
    useGitStore.setState({ message: '   ' })
    await useGitStore.getState().commit(project)
    expect(refreshes).toEqual([])
  })
})
