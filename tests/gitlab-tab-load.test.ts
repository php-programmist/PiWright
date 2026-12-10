import { beforeEach, describe, expect, it } from 'vitest'
import { useGitLabTabLoadStore } from '../src/renderer/src/stores/gitlab-tab-load'

describe('gitlab tab load store', () => {
  beforeEach(() => {
    useGitLabTabLoadStore.setState({ loadingIds: {} })
  })

  it('records a loading id', () => {
    useGitLabTabLoadStore.getState().setLoading('tab-1', true)
    expect(useGitLabTabLoadStore.getState().loadingIds['tab-1']).toBe(true)
  })

  it('keeps the same state when the flag already matches', () => {
    useGitLabTabLoadStore.getState().setLoading('tab-1', true)
    const before = useGitLabTabLoadStore.getState().loadingIds
    useGitLabTabLoadStore.getState().setLoading('tab-1', true)
    expect(useGitLabTabLoadStore.getState().loadingIds).toBe(before)
  })

  it('removes the id on loading=false', () => {
    useGitLabTabLoadStore.getState().setLoading('tab-1', true)
    useGitLabTabLoadStore.getState().setLoading('tab-1', false)
    expect(useGitLabTabLoadStore.getState().loadingIds['tab-1']).toBeUndefined()
  })

  it('is a no-op when clearing an absent id', () => {
    const before = useGitLabTabLoadStore.getState().loadingIds
    useGitLabTabLoadStore.getState().setLoading('tab-x', false)
    expect(useGitLabTabLoadStore.getState().loadingIds).toBe(before)
  })

  it('tracks multiple ids independently', () => {
    useGitLabTabLoadStore.getState().setLoading('tab-1', true)
    useGitLabTabLoadStore.getState().setLoading('tab-2', true)
    useGitLabTabLoadStore.getState().setLoading('tab-1', false)
    const ids = useGitLabTabLoadStore.getState().loadingIds
    expect(ids['tab-1']).toBeUndefined()
    expect(ids['tab-2']).toBe(true)
  })
})