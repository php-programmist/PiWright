/** Patch text for a merge-request file opened in the existing diff tab.
 *  In memory only: the patch is not written to settings, and the tab is not restored. */
import { create } from 'zustand'
import type { ProjectEntry } from '../../../shared/ipc-contracts'
import type { GitLabMrDiffFile } from '../../../shared/gitlab-mr'
import { tabId, useTabsStore, type ProjectTab } from './tabs'

export interface MrDiffEntry {
  original: string
  modified: string
  binary: boolean
  paths: string[]
}

interface MrDiffState {
  contents: Record<string, MrDiffEntry>
  drop: (id: string) => void
}

export const useMrDiffStore = create<MrDiffState>((set) => ({
  contents: {},
  drop: (id) =>
    set((state) => {
      if (state.contents[id] === undefined) return state
      const contents = { ...state.contents }
      delete contents[id]
      return { contents }
    })
}))

export function mrDiffTab(repo: string | undefined, iid: number, path: string): Pick<ProjectTab, 'kind' | 'path' | 'iid' | 'repo'> {
  return { kind: 'diff', path, iid, ...(repo !== undefined && repo.length > 0 ? { repo } : {}) }
}

/** Store every file of this diff, then open the clicked one in TabKind `diff`. */
export function openMrFileDiff(
  project: ProjectEntry,
  repo: string | undefined,
  iid: number,
  file: GitLabMrDiffFile,
  files: GitLabMrDiffFile[]
): void {
  const paths = files.map((item) => item.path)
  const contents = { ...useMrDiffStore.getState().contents }
  for (const item of files) {
    contents[tabId(mrDiffTab(repo, iid, item.path))] = {
      original: item.original,
      modified: item.modified,
      binary: item.binary,
      paths
    }
  }
  useMrDiffStore.setState({ contents })
  useTabsStore.getState().openTab(project, mrDiffTab(repo, iid, file.path))
}
