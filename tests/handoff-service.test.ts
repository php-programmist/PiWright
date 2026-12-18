import { describe, expect, it } from 'vitest'
import { HandoffService, copyHandoffToggles, flushHandoffToggles, resolveHandoffProject } from '../src/main/pi/handoff-service'
import type { HandoffToggleApply, HandoffToggleCopy } from '../src/main/pi/handoff-service'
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

  it('matches a wsl project by its guest POSIX path', () => {
    expect(resolveHandoffProject([PARENT, CORE], '/home/u/core')).toEqual(CORE)
    expect(resolveHandoffProject([PARENT, CORE], '/home/u/core/')).toEqual(CORE)
  })
})

interface CreatedCall {
  project: ProjectEntry
  overrides: { model?: string | null; thinkingLevel?: string | null; parentSessionFile?: string | null } | undefined
}

function makeService(options?: {
  promptResult?: { ok: boolean; error: string | null }
  onCreated?: (parentHostId: string, createdHostId: string) => void
  onPrompt?: () => void
}) {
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
          options?.onPrompt?.()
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
  }, options?.onCreated)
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

  it('resolves a wsl guest POSIX path project request', async () => {
    const { service, created, events } = makeService()
    await service.handle('parent', PARENT, { ...SIGNAL, project: '/home/u/core' })
    expect(created[0]?.project).toEqual(CORE)
    expect(events.some((e) => e.event.type === 'notify' && e.event.message.includes('project not found'))).toBe(false)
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

  it('notifies onCreated before the child prompt and skips it when create does not happen', async () => {
    const order: string[] = []
    const { service } = makeService({
      onCreated: (parent, child) => order.push(`${parent}->${child}`),
      onPrompt: () => order.push('prompt')
    })
    await service.handle('parent', PARENT, SIGNAL)
    expect(order).toEqual(['parent->child-1', 'prompt'])

    const missed: string[] = []
    const missing = makeService({ onCreated: () => missed.push('created') })
    await missing.service.handle('parent', PARENT, { ...SIGNAL, project: 'missing' })
    await missing.service.handle('ghost', PARENT, SIGNAL)
    expect(missed).toEqual([])
  })
})

function trackApply(): { apply: HandoffToggleApply; calls: string[] } {
  const calls: string[] = []
  const apply: HandoffToggleApply = {
    setTelegram: (hostId, enabled) => calls.push(`tg ${hostId} ${enabled}`),
    setShared: (hostId, shared) => calls.push(`sh ${hostId} ${shared}`),
    pushStatus: (hostId) => calls.push(`status ${hostId}`),
    persist: (file, toggles) => calls.push(`persist ${file} ${toggles.telegram} ${toggles.shared}`),
    defer: (hostId) => calls.push(`defer ${hostId}`)
  }
  return { apply, calls }
}

describe('copyHandoffToggles', () => {
  it('copies only enabled toggles and persists when the session file is already known', () => {
    const off = trackApply()
    copyHandoffToggles({ telegram: false, shared: false }, 'child', null, off.apply)
    copyHandoffToggles(null, 'child', 'file', off.apply)
    expect(off.calls).toEqual([])

    const telegram = trackApply()
    copyHandoffToggles({ telegram: true, shared: false }, 'child', null, telegram.apply)
    expect(telegram.calls).toEqual(['tg child true', 'status child', 'defer child'])

    const shared = trackApply()
    copyHandoffToggles({ telegram: false, shared: true }, 'child', 'C:\\child.jsonl', shared.apply)
    expect(shared.calls).toEqual(['sh child true', 'status child', 'persist C:\\child.jsonl false true'])
  })
})

describe('flushHandoffToggles', () => {
  it('persists a pending host once and ignores hosts that were not deferred', () => {
    const pending = new Set(['child'])
    const persisted: HandoffToggleCopy[] = []
    expect(flushHandoffToggles(pending, 'other', 'file', { telegram: true, shared: true }, (_file, toggles) => persisted.push(toggles))).toBe(false)
    expect(flushHandoffToggles(pending, 'child', 'file', { telegram: true, shared: false }, (_file, toggles) => persisted.push(toggles))).toBe(true)
    expect(persisted).toEqual([{ telegram: true, shared: false }])
    expect(pending.size).toBe(0)
    expect(flushHandoffToggles(new Set(['child']), 'child', 'file', { telegram: false, shared: false }, () => persisted.push({ telegram: true, shared: true }))).toBe(true)
    expect(persisted).toEqual([{ telegram: true, shared: false }])
  })
})
