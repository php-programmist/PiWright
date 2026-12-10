import { create } from 'zustand'

interface GitLabTabLoadState {
  loadingIds: Record<string, true>
  setLoading: (id: string, loading: boolean) => void
}

export const useGitLabTabLoadStore = create<GitLabTabLoadState>((set) => ({
  loadingIds: {},
  setLoading: (id, loading) =>
    set((state) => {
      if ((state.loadingIds[id] === true) === loading) return state
      if (loading) return { loadingIds: { ...state.loadingIds, [id]: true } }
      const loadingIds = { ...state.loadingIds }
      delete loadingIds[id]
      return { loadingIds }
    })
}))