/** Git-стор: выбор репозитория (селектор панели/шапки) — дефолты, персист в настройках
 *  проекта, статус по выбранному репо. window.piwright подменяется фейком. */
import { describe, expect, it, beforeEach } from 'vitest'
import { useGitStore } from '../src/renderer/src/stores/git'
import { useSessionsStore } from '../src/renderer/src/stores/sessions'
import { DEFAULT_SETTINGS } from '../src/main/settings/settings'
import type { GitStatusResult, ProjectEntry, Settings } from '../src/shared/ipc-contracts'

const project: ProjectEntry = { kind: 'native', dir: 'D:\\tmp\\proj' }
const key = `native\u0000D:/tmp/proj`

interface FakeDeps {
  /** rel-пути репозиториев, которые вернёт gitRepos ('' — корень-репозиторий). */
  repos: string[]
  settings: Settings
}

let deps: FakeDeps
const setSettingsPatches: Partial<Settings>[] = []
const statusRepos: Array<string | undefined> = []

function fakeApi(): void {
  ;(globalThis as unknown as { window: unknown }).window = {
    piwright: {
      gitRepos: async () => ({ ok: true, error: null, repos: deps.repos.map((rel) => ({ rel, name: rel.length > 0 ? rel : 'proj' })) }),
      gitStatus: async (_p: ProjectEntry, repo?: string) => {
        statusRepos.push(repo)
        const result: GitStatusResult = {
          ok: true,
          error: null,
          status: { branch: 'main', upstream: null, ahead: null, behind: null, detached: false, entries: [] }
        }
        return result
      },
      gitBranches: async () => ({ ok: true, error: null, branches: ['main'] }),
      gitBranchSync: async () => ({ ok: true, error: null, branches: [] }),
      gitConflictState: async () => ({ ok: true, error: null, state: 'none', repoRoot: null }),
      gitPushCommits: async () => ({ ok: true, error: null, commits: [] }),
      setSettings: async (patch: Partial<Settings>) => {
        setSettingsPatches.push(patch)
        return { ...deps.settings, ...patch }
      }
    }
  }
}

describe('git store repository selection', () => {
  beforeEach(() => {
    deps = { repos: [], settings: { ...DEFAULT_SETTINGS, projectGitRepos: {} } }
    setSettingsPatches.length = 0
    statusRepos.length = 0
    fakeApi()
    useSessionsStore.setState({ settings: deps.settings, setSettings: (s) => useSessionsStore.setState({ settings: s }) })
    useGitStore.setState({ ...useGitStore.getState(), projectKey: key, repos: [], repo: '', pushCommits: [], status: null })
  })

  it('defaults to the root when the project root is a repository', async () => {
    deps.repos = ['', 'spec']
    await useGitStore.getState().refresh(project)
    expect(useGitStore.getState().repo).toBe('')
    expect(useGitStore.getState().repos.length).toBe(2)
  })

  it('prefers the persisted repository over the root default', async () => {
    deps.repos = ['', 'spec']
    deps.settings = { ...deps.settings, projectGitRepos: { [key]: 'spec' } }
    useSessionsStore.setState({ settings: deps.settings })
    await useGitStore.getState().refresh(project)
    expect(useGitStore.getState().repo).toBe('spec')
  })

  it('defaults to the first child when the root is not a repository', async () => {
    deps.repos = ['app', 'spec']
    await useGitStore.getState().refresh(project)
    expect(useGitStore.getState().repo).toBe('app')
    // Статус запрошен именно для выбранного репозитория
    expect(statusRepos[0]).toBe('app')
  })

  it('uses the repository persisted in project settings', async () => {
    deps.repos = ['app', 'spec']
    deps.settings = { ...deps.settings, projectGitRepos: { [key]: 'spec' } }
    useSessionsStore.setState({ settings: deps.settings })
    await useGitStore.getState().refresh(project)
    expect(useGitStore.getState().repo).toBe('spec')
    expect(statusRepos[0]).toBe('spec')
  })

  it('setRepo persists the selection and reloads the status for it', async () => {
    deps.repos = ['', 'spec']
    await useGitStore.getState().refresh(project)
    statusRepos.length = 0
    await useGitStore.getState().setRepo(project, 'spec')
    expect(useGitStore.getState().repo).toBe('spec')
    expect(statusRepos[0]).toBe('spec')
    expect(setSettingsPatches.length).toBe(1)
    expect(setSettingsPatches[0]?.projectGitRepos?.[key]).toBe('spec')
  })
})
