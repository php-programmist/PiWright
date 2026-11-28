import { describe, expect, it } from 'vitest'
import { STATUS_GROUP_IDS, orderedStatusGroups, statusGroupOf } from '../src/renderer/src/lib/status-groups'
import type { SessionRow } from '../src/renderer/src/stores/sessions'
import type { ProjectEntry } from '../src/shared/ipc-contracts'

const project: ProjectEntry = { kind: 'native', dir: 'D:/tmp/proj' }

function row(dot: SessionRow['dot'], state: string): SessionRow {
  return {
    hostId: `h-${dot}-${state}`,
    project,
    title: 'session',
    dot,
    state,
    sessionId: null,
    sessionFile: null,
    telegram: false,
    shared: false,
    background: false
  }
}

describe('statusGroupOf', () => {
  it('error dot / disconnected state → error', () => {
    expect(statusGroupOf(row('error', 'error'), false)).toBe('error')
    expect(statusGroupOf(row('idle', 'disconnected'), false)).toBe('error')
  })

  it('waiting dot → waiting', () => {
    expect(statusGroupOf(row('waiting', 'waiting'), false)).toBe('waiting')
  })

  it('busy/confirm/question → active', () => {
    expect(statusGroupOf(row('busy', 'streaming'), false)).toBe('active')
    expect(statusGroupOf(row('confirm', 'idle'), false)).toBe('active')
    expect(statusGroupOf(row('question', 'idle'), false)).toBe('active')
  })

  it('idle → unread/read по флагу', () => {
    expect(statusGroupOf(row('idle', 'idle'), true)).toBe('unread')
    expect(statusGroupOf(row('idle', 'idle'), false)).toBe('read')
  })
})

describe('orderedStatusGroups', () => {
  it('пустой/невалидный порядок → дефолтный', () => {
    expect(orderedStatusGroups(undefined)).toEqual(STATUS_GROUP_IDS)
    expect(orderedStatusGroups([])).toEqual(STATUS_GROUP_IDS)
    expect(orderedStatusGroups(['bogus'])).toEqual(STATUS_GROUP_IDS)
  })

  it('сохранённый порядок поверх дефолтного, новые группы в конце', () => {
    expect(orderedStatusGroups(['read', 'error'])).toEqual(['read', 'error', 'active', 'waiting', 'unread'])
  })
})
