/** DB panel store: lazy schemas/tables, schema checkboxes persisted via selectedSchemas. */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { dbTablesKey, useDbStore } from '../renderer/src/stores/db'
import { useSessionsStore } from '../renderer/src/stores/sessions'
import type { Settings } from '../shared/ipc-contracts'

const connection = {
  id: 'db-abc',
  name: 'local',
  kind: 'postgres' as const,
  host: 'localhost',
  port: 5432,
  database: 'app',
  user: 'postgres',
  authType: 'password' as const
}

const PROJECT_KEY = 'native\u0000C:\\proj'

function seedSettings(projectDbConnections: Record<string, unknown[]>): Settings {
  return { projectDbConnections } as unknown as Settings
}

const api = {
  dbConnectionsList: vi.fn(),
  dbSchemas: vi.fn(),
  dbTables: vi.fn(),
  setSettings: vi.fn()
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('window', { piwright: api })
  api.dbConnectionsList.mockResolvedValue({ ok: true, error: null, connections: [connection] })
  useSessionsStore.setState({ settings: seedSettings({ [PROJECT_KEY]: [connection] }) })
  useDbStore.setState({
    open: false,
    connectionsProjectKey: null,
    connections: [],
    connectionsLoaded: false,
    connectionsLoading: false,
    error: null,
    schemasByConnection: {},
    schemasLoading: {},
    tablesBySchema: {},
    tablesLoading: {},
    expandedConnections: new Set(),
    expandedSchemas: new Set(),
    addEditorPending: null
  })
})

describe('db store', () => {
  it('load fetches connections once, a project change reloads', async () => {
    api.dbConnectionsList.mockResolvedValue({ ok: true, error: null, connections: [connection] })
    await useDbStore.getState().load(PROJECT_KEY)
    await useDbStore.getState().load(PROJECT_KEY)
    expect(api.dbConnectionsList).toHaveBeenCalledTimes(1)
    expect(api.dbConnectionsList).toHaveBeenCalledWith(PROJECT_KEY)
    expect(useDbStore.getState().connections).toEqual([connection])
    expect(useDbStore.getState().connectionsLoaded).toBe(true)
    await useDbStore.getState().load('other\u0000key')
    expect(api.dbConnectionsList).toHaveBeenCalledTimes(2)
  })

  it('expanding a connection lazily loads schemas, a repeat click hits the cache', async () => {
    api.dbSchemas.mockResolvedValue({ ok: true, error: null, schemas: ['public', 'sales'] })
    await useDbStore.getState().load(PROJECT_KEY)
    useDbStore.getState().toggleConnection(connection.id)
    await vi.waitFor(() => expect(useDbStore.getState().schemasByConnection[connection.id]).toEqual(['public', 'sales']))
    useDbStore.getState().toggleConnection(connection.id)
    useDbStore.getState().toggleConnection(connection.id)
    expect(api.dbSchemas).toHaveBeenCalledTimes(1)
  })

  it('expanding a schema lazily loads tables under its key', async () => {
    api.dbTables.mockResolvedValue({ ok: true, error: null, tables: ['users'] })
    useDbStore.getState().toggleSchema(connection.id, 'public')
    await vi.waitFor(() => expect(useDbStore.getState().tablesBySchema[dbTablesKey(connection.id, 'public')]).toEqual(['users']))
    expect(api.dbTables).toHaveBeenCalledWith(connection.id, 'public')
  })

  it('a single selected schema: expanding loads tables right away, without asking for schemas', async () => {
    const single = { ...connection, selectedSchemas: ['public'] }
    api.dbConnectionsList.mockResolvedValue({ ok: true, error: null, connections: [single] })
    api.dbTables.mockResolvedValue({ ok: true, error: null, tables: ['users'] })
    await useDbStore.getState().load(PROJECT_KEY)
    useDbStore.getState().toggleConnection(single.id)
    await vi.waitFor(() => expect(useDbStore.getState().tablesBySchema[dbTablesKey(single.id, 'public')]).toEqual(['users']))
    expect(api.dbTables).toHaveBeenCalledWith(single.id, 'public')
    expect(api.dbSchemas).not.toHaveBeenCalled()
  })

  it('an empty selectedSchemas ("none") persists without turning into "all"', async () => {
    api.dbSchemas.mockResolvedValue({ ok: true, error: null, schemas: ['public', 'sales'] })
    api.setSettings.mockImplementation(async (patch: Settings) => patch)
    await useDbStore.getState().load(PROJECT_KEY)
    useDbStore.getState().toggleConnection(connection.id)
    await vi.waitFor(() => expect(useDbStore.getState().schemasByConnection[connection.id]).toBeDefined())
    useDbStore.getState().setSelectedSchemas(connection.id, [])
    expect(useDbStore.getState().connections[0].selectedSchemas).toEqual([])
    await vi.waitFor(() => expect(api.setSettings).toHaveBeenCalledTimes(1))
    const patch = api.setSettings.mock.calls[0][0] as Settings
    expect(patch.projectDbConnections).toEqual({
      [PROJECT_KEY]: [{ ...connection, selectedSchemas: [] }]
    })
  })

  it('a schema checkbox writes selectedSchemas and persists the patch to settings', async () => {
    api.dbSchemas.mockResolvedValue({ ok: true, error: null, schemas: ['public', 'sales'] })
    api.setSettings.mockImplementation(async (patch: Settings) => patch)
    await useDbStore.getState().load(PROJECT_KEY)
    useDbStore.getState().toggleConnection(connection.id)
    await vi.waitFor(() => expect(useDbStore.getState().schemasByConnection[connection.id]).toBeDefined())
    useDbStore.getState().setSelectedSchemas(connection.id, ['public'])
    expect(useDbStore.getState().connections[0].selectedSchemas).toEqual(['public'])
    await vi.waitFor(() => expect(api.setSettings).toHaveBeenCalledTimes(1))
    const patch = api.setSettings.mock.calls[0][0] as Settings
    expect(patch.projectDbConnections).toEqual({
      [PROJECT_KEY]: [{ ...connection, selectedSchemas: ['public'] }]
    })
  })

  it('a schema load failure lands in error', async () => {
    api.dbSchemas.mockResolvedValue({ ok: false, error: 'connection refused', schemas: [] })
    useDbStore.getState().toggleConnection(connection.id)
    await vi.waitFor(() => expect(useDbStore.getState().error).toBe('connection refused'))
  })

  it('addEditorPending stores the project key: clearing a foreign key keeps the flag', () => {
    useDbStore.getState().requestAddEditor(PROJECT_KEY)
    expect(useDbStore.getState().addEditorPending).toBe(PROJECT_KEY)
    useDbStore.getState().clearAddEditor('other\u0000key')
    expect(useDbStore.getState().addEditorPending).toBe(PROJECT_KEY)
    useDbStore.getState().clearAddEditor(PROJECT_KEY)
    expect(useDbStore.getState().addEditorPending).toBeNull()
  })

  it('refresh rereads the project connections and drops the schema caches', async () => {
    api.dbSchemas.mockResolvedValue({ ok: true, error: null, schemas: ['public'] })
    await useDbStore.getState().load(PROJECT_KEY)
    useDbStore.getState().toggleConnection(connection.id)
    await vi.waitFor(() => expect(useDbStore.getState().schemasByConnection[connection.id]).toEqual(['public']))
    const renamed = { ...connection, name: 'renamed' }
    api.dbConnectionsList.mockResolvedValue({ ok: true, error: null, connections: [renamed] })
    await useDbStore.getState().refresh(PROJECT_KEY)
    expect(useDbStore.getState().connections).toEqual([renamed])
    // Schema cache dropped and reloaded for the expanded connection.
    expect(api.dbSchemas).toHaveBeenCalledTimes(2)
    expect(useDbStore.getState().schemasByConnection[connection.id]).toEqual(['public'])
  })
})
