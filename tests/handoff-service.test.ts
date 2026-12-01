import { describe, expect, it } from 'vitest'
import { HandoffService, resolveHandoffProject } from '../src/main/pi/handoff-service'
import type { HandoffSignal, UiEvent } from '../src/shared/agent-events'
import type { ProjectEntry } from '../src/shared/ipc-contracts'
import type { PiHost } from '../src/main/pi/pi-host'

const PARENT: ProjectEntry = { kind: 'native', dir: 'C:\\proj' }
const CORE: ProjectEntry = { kind: 'wsl', dir: '\\\\wsl.localhost\\Ubuntu\\home\\u\\core', name: 'core' }

describe('resolveHandoffProject', () => {
  it('matches by name, exact dir and dir suffix', () => {
    expect(resolveHandoffProject([PARENT, CORE], 'core')).toEqual(CORE)
    expect(resolveHandoffProject([PARENT, CORE], 'C:\\proj')).toEqual(PARENT)
    expect(resolveHandoffProject([PARENT, CORE], 'u/core')).toEqual(CORE)
    expect(resolveHandoffProject([PARENT, CORE], 'missing')).toBeNull()
    expect(resolveHandoffProject([PARENT, CORE], '  ')).toBeNull()
  })
})

interface CreatedCall {
  project: ProjectEntry
  overrides: { model?: string | null; thinkingLevel?: string | null; parentSessionFile?: string | null } | undefined
}

function makeService(options?: { promptResult?: { ok: boolean; error: string | null } }) {
  const events: Array<{ hostId: string; event: UiEvent }> = []
  const created: CreatedCall[] = []
  const prompts: string[] = []
  const hosts = new Map<string, { sessionFilePath: string | null; prompt: (text: string) => Promise<{ ok: boolean; error: string | null }> }>()
  let nextId = 0
  const fakePiHost = {
    get: (hostId: string) => hosts.get(hostId) ?? null,
    create: (project: ProjectEntry, _sessionFile: unknown, overrides: CreatedCall['overrides']) => {
      created.push({ project, overrides })
      const id = `child-${++nextId}`
      const host = {
        id,
        sessionFilePath: 'C:\\proj\\child.jsonl',
        prompt: async (text: string) => {
          prompts.push(text)
          return options?.promptResult ?? { ok: true, error: null }
        }
      }
      hosts.set(id, host)
      return host
    }
  }
  const service = new HandoffService(fakePiHost as unknown as PiHost, () => [PARENT, CORE], (hostId, event) => {
    events.push({ hostId, event })
  })
  hosts.set('parent', { sessionFilePath: 'C:\\proj\\parent.jsonl', prompt: async () => ({ ok: true, error: null }) })
  return { service, events, created, prompts }
}

const SIGNAL: HandoffSignal = { prompt: 'do X', model: 'p/m', thinkingLevel: 'high', project: 'core' }

describe('HandoffService', () => {
  it('creates a child in the requested project with lineage and prompts it', async () => {
    const { service, events, created, prompts } = makeService()
    await service.handle('parent', PARENT, SIGNAL)
    expect(created).toEqual([
      {
        project: CORE,
        overrides: { model: 'p/m', thinkingLevel: 'high', parentSessionFile: 'C:\\proj\\parent.jsonl' }
      }
    ])
    expect(prompts).toEqual(['do X'])
    expect(events).toEqual([{ hostId: 'child-1', event: { type: 'handoff_created', project: CORE } }])
  })

  it('falls back to the parent project when none requested', async () => {
    const { service, created } = makeService()
    await service.handle('parent', PARENT, { ...SIGNAL, project: null })
    expect(created[0]?.project).toEqual(PARENT)
  })

  it('notifies the parent session when the project is unknown', async () => {
    const { service, events, created } = makeService()
    await service.handle('parent', PARENT, { ...SIGNAL, project: 'missing' })
    expect(created).toEqual([])
    expect(events).toEqual([
      { hostId: 'parent', event: { type: 'notify', message: 'handoff failed: project not found: missing', isError: true } }
    ])
  })

  it('notifies when the prompt fails to start', async () => {
    const { service, events } = makeService({ promptResult: { ok: false, error: 'no pi' } })
    await service.handle('parent', PARENT, SIGNAL)
    expect(events.some((e) => e.event.type === 'turn_error' && e.hostId === 'child-1')).toBe(true)
    expect(events.some((e) => e.event.type === 'notify' && e.hostId === 'parent' && e.event.message.includes('no pi'))).toBe(true)
  })

  it('ignores an unknown parent host', async () => {
    const { service, created } = makeService()
    await service.handle('ghost', PARENT, SIGNAL)
    expect(created).toEqual([])
  })
})
