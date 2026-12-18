import { beforeEach, describe, expect, it, vi } from 'vitest'
import { HISTORY_PREVIEW_LIMIT, projectKey, useSessionsStore } from '../src/renderer/src/stores/sessions'
import type { ProjectEntry, SessionSummary, Settings } from '../src/shared/ipc-contracts'

/** refreshHistory: первая загрузка с лоадером, повторная — тихая (список не дёргается). */

const project: ProjectEntry = { kind: 'native', dir: 'D:\\tmp\\proj' }

function summary(id: string, parent: string | null = null): SessionSummary {
  return { id, title: id, lastActivityEpochMs: 0, cwd: 'D:\\tmp\\proj', path: `C:/s/${id}.jsonl`, parentSession: parent }
}

function seedProject(history: SessionSummary[]): void {
  useSessionsStore.setState({
    projects: [{ project, history, historyLoading: false, historyLoaded: history.length > 0, historyComplete: false, historyTruncated: false, historyFetch: null, showAllHistory: false }]
  })
}

describe('sessions store refreshHistory', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('первая загрузка ставит historyLoading, повторная — тихая', async () => {
    const first = [summary('a')]
    const second = [summary('a'), summary('b')]
    const sessionHistory = vi.fn().mockResolvedValue(first)
    vi.stubGlobal('window', { piwright: { sessionHistory } })

    seedProject([])
    await useSessionsStore.getState().refreshHistory(project)
    expect(sessionHistory).toHaveBeenCalledTimes(1)
    expect(useSessionsStore.getState().projects[0]).toMatchObject({ history: first, historyLoading: false })

    sessionHistory.mockResolvedValue(second)
    await useSessionsStore.getState().refreshHistory(project)
    expect(sessionHistory).toHaveBeenCalledTimes(2)
    const row = useSessionsStore.getState().projects[0]
    expect(row.history).toEqual(second)
    expect(row.historyLoading).toBe(false)
    vi.unstubAllGlobals()
  })

  it('historyLoading не мигает между тихими обновлениями', async () => {
    let resolveHistory: (h: SessionSummary[]) => void = () => {}
    const sessionHistory = vi.fn().mockImplementation(() => new Promise<SessionSummary[]>((resolve) => { resolveHistory = resolve }))
    vi.stubGlobal('window', { piwright: { sessionHistory } })

    seedProject([summary('a')])
    const promise = useSessionsStore.getState().refreshHistory(project)
    expect(useSessionsStore.getState().projects[0].historyLoading).toBe(false)
    resolveHistory([summary('a')])
    await promise
    vi.unstubAllGlobals()
  })

  it('ключ проекта стабильный', () => {
    expect(projectKey(project)).toBe(`native\u0000D:/tmp/proj`)
  })

  it('applyStatus: флаг из статуса побеждает локальный (петля копирует флаги в main)', () => {
    useSessionsStore.setState({ active: [{ hostId: 'h1', project, title: 't', dot: 'idle', state: 'idle', sessionId: null, sessionFile: null, telegram: false, shared: false, background: false }] })
    useSessionsStore.getState().applyStatus({ hostId: 'h1', state: 'idle', backend: null, model: null, sessionId: null, sessionFile: null, error: null, models: [], thinkingLevels: [], thinkingLevel: null, project, title: 't', dot: 'idle', telegram: true, shared: true })
    expect(useSessionsStore.getState().active[0]).toMatchObject({ telegram: true, shared: true })
  })

  it('applyStatus: без флагов в статусе локальные сохраняются (optimistic toggle)', () => {
    useSessionsStore.setState({ active: [{ hostId: 'h2', project, title: 't', dot: 'idle', state: 'idle', sessionId: null, sessionFile: null, telegram: true, shared: false, background: false }] })
    useSessionsStore.getState().applyStatus({ hostId: 'h2', state: 'idle', backend: null, model: null, sessionId: null, sessionFile: null, error: null, models: [], thinkingLevels: [], thinkingLevel: null, project, title: 't', dot: 'idle' })
    expect(useSessionsStore.getState().active[0]).toMatchObject({ telegram: true, shared: false })
  })
})

describe('sessions store lazy history', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    useSessionsStore.setState({ projects: [], active: [], expanded: {}, activeHostId: null, settings: null })
  })

  const pa: ProjectEntry = { kind: 'native', dir: 'D:\\tmp\\a' }
  const pb: ProjectEntry = { kind: 'native', dir: 'D:\\tmp\\b' }

  function settingsStub(overrides: Partial<Settings>): Settings {
    return {
      projects: [pa, pb],
      expandedProjects: {},
      lastProjectKey: null,
      ...overrides
    } as unknown as Settings
  }

  function stubApi(api: Record<string, unknown>): void {
    vi.stubGlobal('window', { piwright: api })
  }

  it('load(): на старте раскрыт только последний проект, его история грузится', async () => {
    const fetched: string[] = []
    const sessionHistory = vi.fn().mockImplementation((p: ProjectEntry) => {
      fetched.push(projectKey(p))
      return Promise.resolve([])
    })
    const setSettings = vi.fn().mockResolvedValue(undefined)
    stubApi({
      listSessions: vi.fn().mockResolvedValue({ active: [] }),
      getSettings: vi.fn().mockResolvedValue(
        settingsStub({ lastProjectKey: projectKey(pb), expandedProjects: { [projectKey(pa)]: true } })
      ),
      sessionHistory,
      setSettings
    })
    await useSessionsStore.getState().load()
    expect(fetched).toEqual([projectKey(pb)])
    expect(useSessionsStore.getState().expanded).toEqual({ [projectKey(pb)]: true })
    expect(setSettings).toHaveBeenCalledWith({ expandedProjects: { [projectKey(pb)]: true } })
    vi.unstubAllGlobals()
  })

  it('load(): без lastProjectKey — история первого проекта, остальные лениво', async () => {
    const fetched: string[] = []
    const sessionHistory = vi.fn().mockImplementation((p: ProjectEntry) => {
      fetched.push(projectKey(p))
      return Promise.resolve([])
    })
    const setSettings = vi.fn().mockResolvedValue(undefined)
    stubApi({
      listSessions: vi.fn().mockResolvedValue({ active: [] }),
      getSettings: vi.fn().mockResolvedValue(settingsStub({})),
      sessionHistory,
      setSettings
    })
    await useSessionsStore.getState().load()
    expect(fetched).toEqual([projectKey(pa)])
    expect(useSessionsStore.getState().expanded).toEqual({ [projectKey(pa)]: true })
    expect(setSettings).toHaveBeenCalledWith({ expandedProjects: { [projectKey(pa)]: true } })
    vi.unstubAllGlobals()
  })

  it('load(): сохранённая карта уже только последний проект — setSettings не зовётся', async () => {
    const setSettings = vi.fn().mockResolvedValue(undefined)
    stubApi({
      listSessions: vi.fn().mockResolvedValue({ active: [] }),
      getSettings: vi.fn().mockResolvedValue(
        settingsStub({ lastProjectKey: projectKey(pb), expandedProjects: { [projectKey(pb)]: true } })
      ),
      sessionHistory: vi.fn().mockResolvedValue([]),
      setSettings
    })
    await useSessionsStore.getState().load()
    expect(useSessionsStore.getState().expanded).toEqual({ [projectKey(pb)]: true })
    expect(setSettings).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('повторный load() не схлопывает проекты, раскрытые после старта', async () => {
    const setSettings = vi.fn().mockResolvedValue(undefined)
    const both = { [projectKey(pa)]: true, [projectKey(pb)]: true }
    stubApi({
      listSessions: vi.fn().mockResolvedValue({ active: [] }),
      getSettings: vi.fn().mockResolvedValue(settingsStub({ lastProjectKey: projectKey(pb), expandedProjects: both })),
      sessionHistory: vi.fn().mockResolvedValue([]),
      setSettings
    })
    useSessionsStore.setState({
      settings: settingsStub({}),
      expanded: both,
      projects: [pa, pb].map((p) => ({ project: p, history: [], historyLoading: false, historyLoaded: false, historyComplete: false, historyTruncated: false, historyFetch: null, showAllHistory: false }))
    })
    await useSessionsStore.getState().load()
    expect(useSessionsStore.getState().expanded[projectKey(pa)]).toBe(true)
    expect(useSessionsStore.getState().expanded[projectKey(pb)]).toBe(true)
    expect(setSettings).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('ensureHistory: загруженная история не перечитывается, незагруженная — грузится один раз', async () => {
    const sessionHistory = vi.fn().mockResolvedValue([])
    stubApi({ sessionHistory })
    useSessionsStore.setState({
      expanded: {},
      projects: [
        { project: pa, history: [summary('a')], historyLoading: false, historyLoaded: true, historyComplete: true, historyTruncated: false, historyFetch: null, showAllHistory: false },
        { project: pb, history: [], historyLoading: false, historyLoaded: false, historyComplete: false, historyTruncated: false, historyFetch: null, showAllHistory: false }
      ]
    })
    useSessionsStore.getState().ensureHistory(projectKey(pa))
    expect(sessionHistory).not.toHaveBeenCalled()
    useSessionsStore.getState().ensureHistory(projectKey(pb))
    await vi.waitFor(() => {
      expect(sessionHistory).toHaveBeenCalledTimes(1)
    })
    useSessionsStore.getState().ensureHistory(projectKey(pb))
    expect(sessionHistory).toHaveBeenCalledTimes(1)
    vi.unstubAllGlobals()
  })

  it('toggleExpanded: раскрытие подтягивает историю, сворачивание — нет', async () => {
    const sessionHistory = vi.fn().mockResolvedValue([])
    stubApi({ sessionHistory, setSettings: vi.fn().mockResolvedValue(undefined) })
    useSessionsStore.setState({
      expanded: {},
      projects: [{ project: pa, history: [], historyLoading: false, historyLoaded: false, historyComplete: false, historyTruncated: false, historyFetch: null, showAllHistory: false }]
    })
    useSessionsStore.getState().toggleExpanded(projectKey(pa))
    await vi.waitFor(() => {
      expect(sessionHistory).toHaveBeenCalledTimes(1)
    })
    useSessionsStore.getState().toggleExpanded(projectKey(pa))
    expect(sessionHistory).toHaveBeenCalledTimes(1)
    vi.unstubAllGlobals()
  })
})

describe('sessions store moveProject', () => {
  const pa: ProjectEntry = { kind: 'native', dir: 'D:\\tmp\\a' }
  const pb: ProjectEntry = { kind: 'native', dir: 'D:\\tmp\\b' }
  const pc: ProjectEntry = { kind: 'wsl', dir: 'D:\\tmp\\c' }

  function seed3(): void {
    useSessionsStore.setState({
      projects: [pa, pb, pc].map((p) => ({ project: p, history: [], historyLoading: false, historyLoaded: false, historyComplete: false, historyTruncated: false, historyFetch: null, showAllHistory: false }))
    })
  }

  function order(): string[] {
    return useSessionsStore.getState().projects.map((p) => projectKey(p.project))
  }

  it('переставляет вверх и персистит новый порядок', async () => {
    const setSettings = vi.fn().mockResolvedValue({ projects: [pc, pa, pb] })
    vi.stubGlobal('window', { piwright: { setSettings } })

    seed3()
    useSessionsStore.getState().moveProject(projectKey(pc), 0)
    expect(order()).toEqual([projectKey(pc), projectKey(pa), projectKey(pb)])
    expect(setSettings).toHaveBeenCalledWith({ projects: [pc, pa, pb] })
    await Promise.resolve()
    expect(useSessionsStore.getState().settings).toEqual({ projects: [pc, pa, pb] })
    vi.unstubAllGlobals()
  })

  it('перестановка вниз корректирует индекс (index по полному списку)', () => {
    const setSettings = vi.fn().mockResolvedValue(null)
    vi.stubGlobal('window', { piwright: { setSettings } })

    seed3()
    useSessionsStore.getState().moveProject(projectKey(pa), 3)
    expect(order()).toEqual([projectKey(pb), projectKey(pc), projectKey(pa)])
    vi.unstubAllGlobals()
  })

  it('перестановка на своё место ничего не меняет', () => {
    const setSettings = vi.fn().mockResolvedValue(null)
    vi.stubGlobal('window', { piwright: { setSettings } })

    seed3()
    useSessionsStore.getState().moveProject(projectKey(pa), 1)
    expect(order()).toEqual([projectKey(pa), projectKey(pb), projectKey(pc)])
    vi.unstubAllGlobals()
  })

  it('неизвестный ключ — no-op', () => {
    const setSettings = vi.fn().mockResolvedValue(null)
    vi.stubGlobal('window', { piwright: { setSettings } })

    seed3()
    useSessionsStore.getState().moveProject('native\u0000D:/tmp/none', 0)
    expect(order()).toEqual([projectKey(pa), projectKey(pb), projectKey(pc)])
    expect(setSettings).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })
})

describe('sessions store preview history', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    useSessionsStore.setState({ projects: [], active: [], expanded: {}, activeHostId: null, settings: null })
  })

  const pa: ProjectEntry = { kind: 'native', dir: 'D:\\tmp\\a' }

  function emptyRow(): import('../src/renderer/src/stores/sessions').ProjectRow {
    return { project: pa, history: [], historyLoading: false, historyLoaded: false, historyComplete: false, historyTruncated: false, historyFetch: null, showAllHistory: false }
  }

  function seed(rows: import('../src/renderer/src/stores/sessions').ProjectRow[]): void {
    useSessionsStore.setState({ projects: rows })
  }

  it('первый refreshHistory запрашивает preview-хвост с +1 пробой', async () => {
    const sessionHistory = vi.fn().mockResolvedValue([])
    vi.stubGlobal('window', { piwright: { sessionHistory } })
    seed([emptyRow()])
    await useSessionsStore.getState().refreshHistory(pa)
    expect(sessionHistory).toHaveBeenCalledWith(pa, HISTORY_PREVIEW_LIMIT + 1)
    vi.unstubAllGlobals()
  })

  it('preview набил лимит — historyTruncated, история хранится целиком', async () => {
    const rows = ['a', 'b', 'c', 'd', 'e'].map((id) => summary(id))
    const sessionHistory = vi.fn().mockResolvedValue(rows)
    vi.stubGlobal('window', { piwright: { sessionHistory } })
    seed([emptyRow()])
    await useSessionsStore.getState().refreshHistory(pa)
    const row = useSessionsStore.getState().projects[0]
    expect(row.historyTruncated).toBe(true)
    expect(row.historyComplete).toBe(false)
    expect(row.history).toEqual(rows)
    vi.unstubAllGlobals()
  })

  it('preview короче лимита — история complete', async () => {
    const rows = [summary('a'), summary('b')]
    const sessionHistory = vi.fn().mockResolvedValue(rows)
    vi.stubGlobal('window', { piwright: { sessionHistory } })
    seed([emptyRow()])
    await useSessionsStore.getState().refreshHistory(pa)
    const row = useSessionsStore.getState().projects[0]
    expect(row.historyComplete).toBe(true)
    expect(row.historyTruncated).toBe(false)
    vi.unstubAllGlobals()
  })

  it('setShowAll(true) тянет полный каталог одним аргументом, loader не гасит строки', async () => {
    let resolveFull: (h: SessionSummary[]) => void = () => {}
    const sessionHistory = vi.fn().mockImplementation(() => new Promise<SessionSummary[]>((resolve) => { resolveFull = resolve }))
    vi.stubGlobal('window', { piwright: { sessionHistory } })
    const preview = [summary('a'), summary('b'), summary('c')]
    seed([{ ...emptyRow(), history: preview, historyLoaded: true, historyComplete: false, historyTruncated: true }])
    useSessionsStore.getState().setShowAll(projectKey(pa), true)
    expect(sessionHistory).toHaveBeenCalledTimes(1)
    expect(sessionHistory.mock.calls[0]).toHaveLength(1)
    const row = useSessionsStore.getState().projects[0]
    expect(row.historyLoading).toBe(true)
    expect(row.history).toEqual(preview)
    resolveFull([...preview, summary('d')])
    await vi.waitFor(() => {
      expect(useSessionsStore.getState().projects[0].historyLoading).toBe(false)
    })
    vi.unstubAllGlobals()
  })

  it('после полного каталога свернуть-развернуть не дёргает диск', async () => {
    const full = [summary('a'), summary('b'), summary('c'), summary('d')]
    const sessionHistory = vi.fn().mockResolvedValue(full)
    vi.stubGlobal('window', { piwright: { sessionHistory } })
    const preview = [summary('a'), summary('b'), summary('c')]
    seed([{ ...emptyRow(), history: preview, historyLoaded: true, historyComplete: false, historyTruncated: true }])
    useSessionsStore.getState().setShowAll(projectKey(pa), true)
    await vi.waitFor(() => {
      expect(useSessionsStore.getState().projects[0].historyComplete).toBe(true)
    })
    useSessionsStore.getState().setShowAll(projectKey(pa), false)
    useSessionsStore.getState().setShowAll(projectKey(pa), true)
    expect(sessionHistory).toHaveBeenCalledTimes(1)
    vi.unstubAllGlobals()
  })

  it('поздний preview не перетирает более новый полный каталог', async () => {
    const resolvers: ((h: SessionSummary[]) => void)[] = []
    const sessionHistory = vi.fn().mockImplementation(() => new Promise<SessionSummary[]>((resolve) => { resolvers.push(resolve) }))
    vi.stubGlobal('window', { piwright: { sessionHistory } })
    seed([emptyRow()])
    const previewPromise = useSessionsStore.getState().refreshHistory(pa)
    useSessionsStore.getState().setShowAll(projectKey(pa), true)
    expect(sessionHistory).toHaveBeenCalledTimes(2)
    resolvers[0]([summary('stale')])
    resolvers[1]([summary('a'), summary('b'), summary('c'), summary('d')])
    await previewPromise
    await vi.waitFor(() => {
      expect(useSessionsStore.getState().projects[0].historyComplete).toBe(true)
    })
    const row = useSessionsStore.getState().projects[0]
    expect(row.history.map((h) => h.id)).toEqual(['a', 'b', 'c', 'd'])
    expect(row.historyTruncated).toBe(false)
    vi.unstubAllGlobals()
  })
})
