import { describe, expect, it } from 'vitest'
import { canConfirmPush, showDialogForcePush } from '../src/renderer/src/components/push-confirm'

describe('canConfirmPush', () => {
  const empty = { ok: true, upstream: null as string | null, commits: [] as unknown[] }

  it('enables the first push when the new branch has no commits of its own', () => {
    expect(canConfirmPush(empty, false)).toBe(true)
  })

  it('disables push when upstream exists and there is nothing to send', () => {
    expect(canConfirmPush({ ...empty, upstream: 'origin/main' }, false)).toBe(false)
  })

  it('enables push when there are commits', () => {
    expect(canConfirmPush({ ...empty, upstream: 'origin/main', commits: [{}] }, false)).toBe(true)
  })

  it('disables push while busy or before a successful preview', () => {
    expect(canConfirmPush(empty, true)).toBe(false)
    expect(canConfirmPush(null, false)).toBe(false)
    expect(canConfirmPush({ ...empty, ok: false }, false)).toBe(false)
  })

  it('shows an extra force button only for a normal push that has an upstream', () => {
    const upstream = { ok: true, upstream: 'origin/main' }
    expect(showDialogForcePush(false, 'main', null)).toBe(true)
    expect(showDialogForcePush(false, 'main', upstream)).toBe(true)
    expect(showDialogForcePush(true, 'main', upstream)).toBe(false)
    expect(showDialogForcePush(false, null, upstream)).toBe(false)
    expect(showDialogForcePush(false, 'main', { ok: true, upstream: null })).toBe(false)
    expect(showDialogForcePush(false, 'main', { ok: false, upstream: 'origin/main' })).toBe(false)
  })

  it('enables a tags-only push only when the user opts in and a tag is listed', () => {
    const current = { ok: true, upstream: 'origin/main', commits: [] as unknown[], tags: [{ name: 'v1' }] }
    expect(canConfirmPush(current, false, false)).toBe(false)
    expect(canConfirmPush(current, false, true)).toBe(true)
    expect(canConfirmPush({ ...current, tags: [] }, false, true)).toBe(false)
  })
})
