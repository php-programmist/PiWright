import { describe, expect, it, vi } from 'vitest'
import { closeSessionAndSweepWorktree } from '../renderer/src/lib/worktree-cleanup'
import { HISTORY_PREVIEW_LIMIT, useSessionsStore } from '../renderer/src/stores/sessions'
import { useConfirmStore } from '../renderer/src/lib/confirm'
import type { ProjectEntry } from '../shared/ipc-contracts'

const project: ProjectEntry = { kind: 'native', dir: 'D:\\tmp\\proj' }
const wtProject: ProjectEntry = { kind: 'native', dir: 'D:\\tmp\\proj\\.pi\\worktrees\\wt1' }

function seedStore(active: ProjectEntry[]): void {
  useSessionsStore.setState({
    active: active.map((p, i) => ({
      hostId: `h${i + 1}`,
      project: p,
      title: 't',
      dot: 'idle' as const,
      state: 'idle',
      sessionId: null,
      sessionFile: null,
      telegram: false,
      shared: false
    })),
    projects: [
      {
        project,
        history: [],
        historyLoading: false,
        historyLoaded: false,
        historyComplete: false,
        historyTruncated: false,
        historyFetch: null,
        showAllHistory: false
      }
    ],
    activeHostId: null
  })
}

describe('closeSessionAndSweepWorktree', () => {
  it('closes a plain project tab and refreshes the project history', async () => {
    const sessionHistory = vi.fn().mockResolvedValue([])
    const closeSession = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('window', { piwright: { closeSession, sessionHistory } })

    seedStore([project])
    await closeSessionAndSweepWorktree('h1')
    expect(closeSession).toHaveBeenCalledWith('h1')
    await vi.waitFor(() => expect(sessionHistory).toHaveBeenCalledWith(project, HISTORY_PREVIEW_LIMIT + 1))
    expect(useSessionsStore.getState().active).toHaveLength(0)
    vi.unstubAllGlobals()
  })

  it('a worktree tab with askCleanup=false closes without asking to remove the worktree', async () => {
    const sessionHistory = vi.fn().mockResolvedValue([])
    const closeSession = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('window', { piwright: { closeSession, sessionHistory } })

    seedStore([wtProject])
    await closeSessionAndSweepWorktree('h1', false)
    expect(closeSession).toHaveBeenLastCalledWith('h1')
    expect(useConfirmStore.getState().pending).toBeNull()
    expect(useSessionsStore.getState().active).toHaveLength(0)
    vi.unstubAllGlobals()
  })
})
