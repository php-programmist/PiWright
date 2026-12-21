import { describe, expect, it } from 'vitest'
import { useErrorToastsStore } from '../renderer/src/stores/error-toasts'

describe('error-toasts store', () => {
  it('push sanitizes text and returns the toast id', () => {
    useErrorToastsStore.setState({ toasts: [] })
    const id = useErrorToastsStore.getState().push('<b>boom</b> failed')
    const toasts = useErrorToastsStore.getState().toasts
    expect(toasts).toHaveLength(1)
    expect(toasts[0].id).toBe(id)
    expect(toasts[0].text).toBe('boom failed')
  })

  it('keeps at most 5 toasts', () => {
    useErrorToastsStore.setState({ toasts: [] })
    const store = useErrorToastsStore.getState()
    for (let i = 0; i < 7; i++) store.push(`e${i}`)
    const toasts = useErrorToastsStore.getState().toasts
    expect(toasts).toHaveLength(5)
    expect(toasts.map((t) => t.text)).toEqual(['e2', 'e3', 'e4', 'e5', 'e6'])
  })

  it('pushChannel prefixes the channel', () => {
    useErrorToastsStore.setState({ toasts: [] })
    useErrorToastsStore.getState().pushChannel('git', 'fetch failed')
    expect(useErrorToastsStore.getState().toasts[0].text).toBe('git: fetch failed')
  })

  it('dismiss removes only the given toast', () => {
    useErrorToastsStore.setState({ toasts: [] })
    const store = useErrorToastsStore.getState()
    const a = store.push('a')
    store.push('b')
    store.dismiss(a)
    expect(useErrorToastsStore.getState().toasts.map((t) => t.text)).toEqual(['b'])
  })
})