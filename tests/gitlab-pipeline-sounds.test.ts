import { describe, expect, it } from 'vitest'
import { notePipelineStatuses } from '../src/renderer/src/lib/gitlab-pipeline-sounds'

describe('notePipelineStatuses', () => {
  it('first sight is silent', () => {
    const seen = new Map<number, string>()
    expect(notePipelineStatuses(seen, [{ id: 1, status: 'success' }])).toEqual({ success: false, failure: false })
    expect(seen.get(1)).toBe('success')
  })

  it('running → success flags success', () => {
    const seen = new Map<number, string>([[1, 'running']])
    expect(notePipelineStatuses(seen, [{ id: 1, status: 'success' }])).toEqual({ success: true, failure: false })
    expect(seen.get(1)).toBe('success')
  })

  it('running → failed flags failure', () => {
    const seen = new Map<number, string>([[1, 'running']])
    expect(notePipelineStatuses(seen, [{ id: 1, status: 'failed' }])).toEqual({ success: false, failure: true })
  })

  it('running → canceled is silent', () => {
    const seen = new Map<number, string>([[1, 'running']])
    expect(notePipelineStatuses(seen, [{ id: 1, status: 'canceled' }])).toEqual({ success: false, failure: false })
  })

  it('success → success is silent', () => {
    const seen = new Map<number, string>([[1, 'success']])
    expect(notePipelineStatuses(seen, [{ id: 1, status: 'success' }])).toEqual({ success: false, failure: false })
  })

  it('several failures in one call flag failure once (boolean)', () => {
    const seen = new Map<number, string>([
      [1, 'running'],
      [2, 'running']
    ])
    const result = notePipelineStatuses(seen, [
      { id: 1, status: 'failed' },
      { id: 2, status: 'failed' }
    ])
    expect(result).toEqual({ success: false, failure: true })
    expect(result.failure).toBe(true)
  })

  it('disappeared id stays in the map', () => {
    const seen = new Map<number, string>([[1, 'running']])
    notePipelineStatuses(seen, [{ id: 2, status: 'success' }])
    expect(seen.get(1)).toBe('running')
    expect(seen.get(2)).toBe('success')
  })

  it('new id already success stays silent', () => {
    const seen = new Map<number, string>()
    expect(notePipelineStatuses(seen, [{ id: 7, status: 'success' }, { id: 8, status: 'failed' }])).toEqual({
      success: false,
      failure: false
    })
  })
})