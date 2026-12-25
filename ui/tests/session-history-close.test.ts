import { describe, expect, it, vi } from 'vitest'
import { useSessionsStore } from '../renderer/src/stores/sessions'
import type { ProjectEntry, SessionSummary } from '../shared/ipc-contracts'

const project: ProjectEntry = { kind: 'native', dir: 'D:\\tmp\\proj' }

function summary(id: string, at: number): SessionSummary {
  return { id, title: id, lastActivityEpochMs: at, cwd: project.dir, path: `${project.dir}\\${id}.jsonl`, parentSession: null }
}

function seed(history: SessionSummary[], sessionFile: string): void {
  useSessionsStore.setState({
    active: [
      {
        hostId: 'h1',
        project,
        title: 'closed',
        dot: 'idle' as const,
        state: 'idle',
        sessionId: 'closed',
        sessionFile,
        telegram: false,
        shared: false
      }
    ],
    projects: [
      {
        project,
        history,
        historyLoading: false,
        historyLoaded: true,
        historyComplete: true,
        historyTruncated: false,
        historyFetch: null,
        showAllHistory: false
      }
    ],
    activeHostId: 'h1'
  })
}

describe('closeSessionRow history', () => {
  it('puts the closed session first before the disk refresh answers', async () => {
    const closed = summary('closed', 1)
    let resolveHistory: (value: SessionSummary[]) => void = () => {}
    const sessionHistory = vi.fn(() => new Promise<SessionSummary[]>((resolve) => (resolveHistory = resolve)))
    vi.stubGlobal('window', { piwright: { closeSession: vi.fn().mockResolvedValue(undefined), sessionHistory } })

    seed([summary('a', 300), summary('b', 200)], closed.path)
    const closing = useSessionsStore.getState().closeSessionRow('h1')
    await vi.waitFor(() => expect(sessionHistory).toHaveBeenCalled())
    expect(useSessionsStore.getState().projects[0].history.map((h) => h.id)).toEqual(['closed', 'a', 'b'])

    resolveHistory([summary('a', 300), summary('b', 200), closed])
    await closing
    expect(useSessionsStore.getState().projects[0].history.map((h) => h.id)).toEqual(['closed', 'a', 'b'])
    vi.unstubAllGlobals()
  })

  it('keeps a closed session that fell out of the preview window', async () => {
    const closed = summary('closed', 1)
    const sessionHistory = vi.fn().mockResolvedValue([summary('a', 300), summary('b', 200)])
    vi.stubGlobal('window', { piwright: { closeSession: vi.fn().mockResolvedValue(undefined), sessionHistory } })

    seed([closed, summary('a', 300), summary('b', 200)], closed.path)
    await useSessionsStore.getState().closeSessionRow('h1')
    expect(useSessionsStore.getState().projects[0].history.map((h) => h.id)).toEqual(['closed', 'a', 'b'])
    vi.unstubAllGlobals()
  })

  it('drops a closed session that never reached the disk', async () => {
    const closed = summary('closed', 1)
    const sessionHistory = vi.fn().mockResolvedValue([summary('a', 300)])
    vi.stubGlobal('window', { piwright: { closeSession: vi.fn().mockResolvedValue(undefined), sessionHistory } })

    seed([summary('a', 300)], closed.path)
    await useSessionsStore.getState().closeSessionRow('h1')
    expect(useSessionsStore.getState().projects[0].history.map((h) => h.id)).toEqual(['a'])
    vi.unstubAllGlobals()
  })
})
