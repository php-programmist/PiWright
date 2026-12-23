import { describe, expect, it, vi, beforeEach } from 'vitest'
import { setTerminalTabs } from '../shared/terminal-tabs'
import { useTerminalStore } from '../renderer/src/stores/terminal'
import { useSessionsStore } from '../renderer/src/stores/sessions'
import type { ProjectEntry, Settings, TerminalTabsSnapshot } from '../shared/ipc-contracts'

const project: ProjectEntry = { kind: 'native', dir: 'D:\\tmp\\proj' }
const key = `native\u0000D:/tmp/proj`
const wtProject: ProjectEntry = { kind: 'native', dir: 'D:\\tmp\\proj\\.pi\\worktrees\\wt1' }

const baseSettings: Settings = {
  wslDistro: '',
  piPathNative: '',
  piPathWsl: '',
  piExtraArgs: '',
  updateUrl: '',
  dbSqlPreview: true,
  selectorPlacement: 'top',
  theme: 'dark',
  chatFontSize: 14,
  sendOnEnter: false,
  autoCopySelection: false,
  loopsEnabled: false,
  loopCloseSession: false,
  kanbanEnabled: false,
  projectGitRepos: {},
  autoSessionRename: false,
  handoffEnabled: false,
  gitlabEnabled: false,
  gitlabAgentMerge: false,
  gitlabCheckoutDiff: false,
  idleProcessMinutes: 10,
  kanbanTheme: 'slate',
  language: 'en',
  panels: {},
  expandedProjects: {},
  kanbanBoardsExpanded: {},
  kanbanColumnsCollapsed: {},
  leftRailPanel: 'projects',
  statusGroupOrder: [],
  statusGroupsCollapsed: {},
  kanbanCardAttention: {},
  terminalTabs: {},
  projectTabs: {},
  openSessionTabs: [],
  sessionToggles: {},
  loops: [],
  pinnedBranches: {},
  dismissedUpdateVersion: null,
  lastProjectKey: null,
  lastModel: null,
  lastThinkingLevel: null,
  thinkingLevelByModel: {},
  notifications: {
    sounds: { completion: '', await: '', error: '', pipelineSuccess: '', pipelineFailure: '' },
    telegram: { chatId: '', events: { turnEnd: true, permission: true, question: true, error: true, loopEnd: false } },
    remote: { enabled: false, port: 7690, staticPin: '' }
  },
  projects: [],
  piPathSsh: '',
  sshServers: [],
  projectDbConnections: {},
  projectDeployTargets: {},
  projectAdvanced: {},
  projectKanbanTheme: {},
  projectGitlabSounds: {}
}

function seedState(settings: Settings | null): void {
  useSessionsStore.setState({ settings })
  useTerminalStore.setState({ open: true, projectKey: key, projects: {}, terms: {}, error: null })
}

describe('setTerminalTabs (shared merge)', () => {
  it('adds the snapshot without mutating settings', () => {
    const snapshot: TerminalTabsSnapshot = { tabs: [{ profileId: 'powershell', label: 'Build' }], activeIndex: 0 }
    const patch = setTerminalTabs(baseSettings, key, snapshot)
    expect(patch.terminalTabs?.[key]).toEqual(snapshot)
    expect(baseSettings.terminalTabs).toEqual({})
  })
})

describe('terminal store rename + persist', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('rename sets customLabel and writes the snapshot to settings', async () => {
    const setSettings = vi.fn().mockImplementation((patch: Partial<Settings>) => Promise.resolve({ ...baseSettings, ...patch }))
    vi.stubGlobal('window', { piwright: { setSettings } })
    seedState(baseSettings)
    useTerminalStore.setState({
      terms: { t1: { id: 't1', profileId: 'powershell', label: 'PowerShell', dead: false } },
      projects: { [key]: { ids: ['t1'], activeId: 't1' } }
    })

    useTerminalStore.getState().rename('t1', '  Build  ')
    expect(useTerminalStore.getState().terms['t1']?.customLabel).toBe('Build')
    expect(setSettings).toHaveBeenCalledTimes(1)
    const patch = setSettings.mock.calls[0][0] as Partial<Settings>
    expect(patch.terminalTabs?.[key]).toEqual({ tabs: [{ profileId: 'powershell', label: 'Build' }], activeIndex: 0 })

    useTerminalStore.getState().rename('t1', '   ')
    expect(useTerminalStore.getState().terms['t1']?.customLabel).toBeUndefined()
    vi.unstubAllGlobals()
  })

  it('ensureTabs restores saved tabs with labels and the active one', async () => {
    const termCreate = vi.fn().mockImplementation((_p, profileId) =>
      Promise.resolve({ ok: true, error: null, terminal: { id: `new-${profileId}`, profileId, label: 'PowerShell' } })
    )
    const setSettings = vi.fn().mockResolvedValue(baseSettings)
    vi.stubGlobal('window', { piwright: { termCreate, setSettings } })
    seedState({
      ...baseSettings,
      terminalTabs: {
        [key]: { tabs: [{ profileId: 'powershell', label: 'Build' }, { profileId: 'wsl' }], activeIndex: 1 }
      }
    })

    await useTerminalStore.getState().ensureTabs(project)
    await vi.waitFor(() => {
      expect(useTerminalStore.getState().projects[key]?.ids).toEqual(['new-powershell', 'new-wsl'])
    })
    expect(useTerminalStore.getState().terms['new-powershell']?.customLabel).toBe('Build')
    expect(useTerminalStore.getState().projects[key]?.activeId).toBe('new-wsl')
    // restore does not write settings back
    expect(setSettings).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('ensureTabs without saved tabs creates the default one', async () => {
    const termCreate = vi
      .fn()
      .mockResolvedValue({ ok: true, error: null, terminal: { id: 'd1', profileId: 'powershell', label: 'PowerShell' } })
    vi.stubGlobal('window', { piwright: { termCreate, setSettings: vi.fn().mockResolvedValue(baseSettings) } })
    seedState(baseSettings)

    await useTerminalStore.getState().ensureTabs(project)
    await vi.waitFor(() => {
      expect(useTerminalStore.getState().projects[key]?.ids).toEqual(['d1'])
    })
    vi.unstubAllGlobals()
  })

  it('a worktree session terminal lands in the parent project set (one dock per project)', async () => {
    const termCreate = vi
      .fn()
      .mockResolvedValue({ ok: true, error: null, terminal: { id: 'w1', profileId: 'powershell', label: 'PowerShell' } })
    vi.stubGlobal('window', { piwright: { termCreate, termProfiles: vi.fn().mockResolvedValue({ ok: true, profiles: [], defaultProfileId: 'powershell' }), setSettings: vi.fn().mockResolvedValue(baseSettings) } })
    useSessionsStore.setState({ settings: baseSettings })
    useTerminalStore.setState({ open: true, projectKey: null, projects: {}, terms: {}, error: null })
    useTerminalStore.getState().setProject(wtProject)

    await vi.waitFor(() => {
      expect(useTerminalStore.getState().projects[key]?.ids).toEqual(['w1'])
    })
    expect(useTerminalStore.getState().projectKey).toBe(key)
    vi.unstubAllGlobals()
  })

  it('ssh spawn writes serverId into the snapshot and restore passes it back', async () => {
    const termCreate = vi.fn().mockResolvedValue({
      ok: true,
      error: null,
      terminal: { id: 's1', profileId: 'ssh', label: 'box', serverId: 'box' }
    })
    const setSettings = vi.fn().mockImplementation((patch: Partial<Settings>) => Promise.resolve({ ...baseSettings, ...patch }))
    vi.stubGlobal('window', { piwright: { termCreate, setSettings } })
    seedState(baseSettings)

    const id = await useTerminalStore.getState().spawn(project, 'ssh', { serverId: 'box' })
    expect(id).toBe('s1')
    expect(termCreate).toHaveBeenCalledWith(project, 'ssh', 'box')
    const patch = setSettings.mock.calls[0][0] as Partial<Settings>
    expect(patch.terminalTabs?.[key]).toEqual({ tabs: [{ profileId: 'ssh', serverId: 'box' }], activeIndex: 0 })

    useTerminalStore.setState({ projects: {}, terms: {} })
    termCreate.mockClear()
    seedState({
      ...baseSettings,
      terminalTabs: { [key]: { tabs: [{ profileId: 'ssh', serverId: 'box' }], activeIndex: 0 } }
    })
    await useTerminalStore.getState().ensureTabs(project)
    await vi.waitFor(() => {
      expect(termCreate).toHaveBeenCalledWith(project, 'ssh', 'box')
    })
    vi.unstubAllGlobals()
  })

  it('spawn shows the error and creates no tab when the IPC call rejects', async () => {
    const termCreate = vi.fn().mockRejectedValue(new Error('spawn ENOENT'))
    vi.stubGlobal('window', { piwright: { termCreate, setSettings: vi.fn().mockResolvedValue(baseSettings) } })
    seedState(baseSettings)

    const id = await useTerminalStore.getState().spawn(project)
    expect(id).toBeNull()
    expect(useTerminalStore.getState().error).toBe('spawn ENOENT')
    expect(useTerminalStore.getState().projects[key]).toBeUndefined()
    vi.unstubAllGlobals()
  })

  it('close drops the tab from the snapshot, an empty project removes the key', async () => {
    const termClose = vi.fn().mockResolvedValue({ ok: true, error: null })
    const savedTabs = { [key]: { tabs: [{ profileId: 'powershell' as const }], activeIndex: 0 } }
    const setSettings = vi
      .fn()
      .mockImplementation((patch: Partial<Settings>) => Promise.resolve({ ...baseSettings, ...patch }))
    vi.stubGlobal('window', { piwright: { termClose, setSettings } })
    seedState({ ...baseSettings, terminalTabs: savedTabs })
    useTerminalStore.setState({
      terms: { t1: { id: 't1', profileId: 'powershell', label: 'PowerShell', dead: false } },
      projects: { [key]: { ids: ['t1'], activeId: 't1' } }
    })

    await useTerminalStore.getState().close('t1')
    const patch = setSettings.mock.calls.at(-1)?.[0] as Partial<Settings>
    expect(patch.terminalTabs?.[key]).toBeUndefined()
    expect(useTerminalStore.getState().projects[key]?.ids).toEqual([])
    vi.unstubAllGlobals()
  })
})
