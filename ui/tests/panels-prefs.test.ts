/** git/files/terminal panels: hydrate enforces git/files exclusivity (both open -> git),
 *  persist is serialized so fast toggles do not drop each other's patches. */
import { describe, expect, it, vi } from 'vitest'
import { hydratePanels, persistPanel } from '../renderer/src/stores/panels-prefs'
import { useGitStore } from '../renderer/src/stores/git'
import { useFilesStore } from '../renderer/src/stores/files'
import { useKanbanStore } from '../renderer/src/stores/kanban'
import { useDbStore } from '../renderer/src/stores/db'
import { useGitLabStore } from '../renderer/src/stores/gitlab'
import { useTerminalStore } from '../renderer/src/stores/terminal'
import { useSessionsStore } from '../renderer/src/stores/sessions'
import type { PanelPrefs, Settings } from '../shared/ipc-contracts'

function settingsWith(panels: { git?: PanelPrefs; files?: PanelPrefs; terminal?: PanelPrefs; kanban?: PanelPrefs; db?: PanelPrefs; gitlab?: PanelPrefs }): Settings {
  return { panels } as unknown as Settings
}

describe('panels prefs', () => {
  it('hydrate leaves only git open when both are open in settings', async () => {
    const setSettings = vi.fn().mockImplementation(async (patch: Settings) => patch)
    vi.stubGlobal('window', { piwright: { setSettings } })
    useSessionsStore.setState({ settings: settingsWith({ git: { open: true }, files: { open: true } }) })
    const saved = settingsWith({ git: { open: true }, files: { open: true } })
    hydratePanels(saved)
    expect(useGitStore.getState().open).toBe(true)
    expect(useFilesStore.getState().open).toBe(false)
    await vi.waitFor(() => expect(setSettings).toHaveBeenCalledTimes(1))
    const patch = setSettings.mock.calls[0][0] as Settings
    expect(patch.panels?.files).toMatchObject({ open: false })
    vi.unstubAllGlobals()
  })

  it('hydrate leaves panels alone when only one is open', () => {
    vi.stubGlobal('window', { piwright: { setSettings: vi.fn() } })
    useGitStore.setState({ open: false })
    useFilesStore.setState({ open: false })
    hydratePanels(settingsWith({ git: { open: true }, files: { open: false } }))
    expect(useGitStore.getState().open).toBe(true)
    expect(useFilesStore.getState().open).toBe(false)
    vi.unstubAllGlobals()
  })

  it('fast persists do not overwrite patches: the second write builds on the first result', async () => {
    const setSettings = vi.fn().mockImplementation(async (patch: Settings) => patch)
    vi.stubGlobal('window', { piwright: { setSettings } })
    useSessionsStore.setState({ settings: settingsWith({ git: { open: false }, files: { open: false } }) })
    persistPanel('git', { open: true })
    persistPanel('files', { open: true })
    await vi.waitFor(() => expect(setSettings).toHaveBeenCalledTimes(2))
    const second = setSettings.mock.calls[1][0] as Settings
    expect(second.panels?.git).toMatchObject({ open: true })
    expect(second.panels?.files).toMatchObject({ open: true })
    vi.unstubAllGlobals()
  })

  it('hydrate: db open in settings displaces git/files/kanban', async () => {
    const setSettings = vi.fn().mockImplementation(async (patch: Settings) => patch)
    vi.stubGlobal('window', { piwright: { setSettings } })
    useGitStore.setState({ open: true })
    useFilesStore.setState({ open: false })
    useKanbanStore.setState({ open: true })
    useDbStore.setState({ open: true })
    hydratePanels(settingsWith({ git: { open: true }, kanban: { open: true }, db: { open: true } }))
    expect(useDbStore.getState().open).toBe(true)
    expect(useGitStore.getState().open).toBe(false)
    expect(useKanbanStore.getState().open).toBe(false)
    await vi.waitFor(() => expect(setSettings.mock.calls.length).toBeGreaterThanOrEqual(2))
    const patches = setSettings.mock.calls.map((c) => (c[0] as Settings).panels)
    expect(patches.some((p) => p?.git?.open === false)).toBe(true)
    expect(patches.some((p) => p?.kanban?.open === false)).toBe(true)
    vi.unstubAllGlobals()
  })

  it('hydrate: gitlab lives next to the terminal and keeps its width', async () => {
    const setSettings = vi.fn().mockImplementation(async (patch: Settings) => patch)
    vi.stubGlobal('window', { piwright: { setSettings } })
    useTerminalStore.setState({ open: false })
    useGitLabStore.setState({ open: false })
    const saved = settingsWith({ terminal: { open: true }, gitlab: { open: true, width: 280, height: 999 } as PanelPrefs })
    useSessionsStore.setState({ settings: saved })
    hydratePanels(saved)
    expect(useTerminalStore.getState().open).toBe(true)
    expect(useGitLabStore.getState().open).toBe(true)
    expect(useGitLabStore.getState().width).toBe(280)
    expect('height' in useGitLabStore.getState()).toBe(false)
    await vi.waitFor(() => expect(setSettings).not.toHaveBeenCalled())
    vi.unstubAllGlobals()
  })

  it('hydrate: gitlab yields to git when both are saved open', async () => {
    const setSettings = vi.fn().mockImplementation(async (patch: Settings) => patch)
    vi.stubGlobal('window', { piwright: { setSettings } })
    useGitStore.setState({ open: false })
    useGitLabStore.setState({ open: false })
    const saved = settingsWith({ git: { open: true }, gitlab: { open: true } })
    useSessionsStore.setState({ settings: saved })
    hydratePanels(saved)
    expect(useGitStore.getState().open).toBe(true)
    expect(useGitLabStore.getState().open).toBe(false)
    await vi.waitFor(() => expect(setSettings).toHaveBeenCalledTimes(1))
    const patch = setSettings.mock.calls[0][0] as Settings
    expect(patch.panels?.gitlab).toMatchObject({ open: false })
    vi.unstubAllGlobals()
  })
})
