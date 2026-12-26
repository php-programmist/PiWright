import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { pushEscape } from '../renderer/src/lib/escape'

type Listener = (event: KeyboardEvent) => void

function fakeEvent(key: string): KeyboardEvent {
  return { key, preventDefault: (): void => {} } as unknown as KeyboardEvent
}

describe('escape stack', () => {
  let listeners: Listener[] = []

  beforeEach(() => {
    listeners = []
    ;(globalThis as { window?: unknown }).window = {
      addEventListener: (type: string, listener: Listener): void => {
        if (type === 'keydown') listeners.push(listener)
      },
      removeEventListener: (type: string, listener: Listener): void => {
        if (type === 'keydown') listeners = listeners.filter((item) => item !== listener)
      }
    }
  })

  afterEach(() => {
    delete (globalThis as { window?: unknown }).window
  })

  it('runs only the topmost handler', () => {
    const calls: string[] = []
    const releaseModal = pushEscape(() => calls.push('modal'))
    const releaseSearch = pushEscape(() => calls.push('search'))
    for (const listener of listeners) listener(fakeEvent('Escape'))
    expect(calls).toEqual(['search'])
    releaseSearch()
    releaseModal()
  })

  it('falls back to the previous handler after the top is released', () => {
    const calls: string[] = []
    const releaseModal = pushEscape(() => calls.push('modal'))
    const releaseSearch = pushEscape(() => calls.push('search'))
    releaseSearch()
    for (const listener of listeners) listener(fakeEvent('Escape'))
    expect(calls).toEqual(['modal'])
    releaseModal()
    expect(listeners).toHaveLength(0)
  })

  it('ignores keys other than Escape', () => {
    const calls: string[] = []
    const release = pushEscape(() => calls.push('modal'))
    for (const listener of listeners) listener(fakeEvent('Enter'))
    expect(calls).toEqual([])
    release()
  })
})
