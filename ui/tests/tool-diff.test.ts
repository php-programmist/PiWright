import { beforeEach, describe, expect, it } from 'vitest'
import { openToolDiff, useToolDiffStore } from '../renderer/src/stores/tool-diff'
import { tabId } from '../renderer/src/stores/tabs'
import type { ProjectEntry } from '../shared/ipc-contracts'

/** Tool call diff: content lives in the store under the tool-diff tab id; reopening the same
 *  tab replaces the content. openTab persists through window.piwright, absent in tests —
 *  persist swallows the error. */
const project: ProjectEntry = { kind: 'native', dir: 'D:\\tmp\\proj' }

describe('tool-diff store', () => {
  beforeEach(() => {
    useToolDiffStore.setState({ contents: {} })
  })

  it('openToolDiff stores content under the tool-diff tab id', () => {
    openToolDiff(project, 'src/a.ts', 'old', 'new')
    const id = tabId({ kind: 'tool-diff', path: 'src/a.ts' })
    expect(useToolDiffStore.getState().contents[id]).toEqual({ original: 'old', modified: 'new' })
  })

  it('a repeated call replaces the content of the same tab', () => {
    openToolDiff(project, 'src/a.ts', 'old1', 'new1')
    openToolDiff(project, 'src/a.ts', 'old2', 'new2')
    const id = tabId({ kind: 'tool-diff', path: 'src/a.ts' })
    expect(useToolDiffStore.getState().contents[id]).toEqual({ original: 'old2', modified: 'new2' })
  })

  it('different paths give different records', () => {
    openToolDiff(project, 'src/a.ts', 'a-old', 'a-new')
    openToolDiff(project, 'src/b.ts', 'b-old', 'b-new')
    const contents = useToolDiffStore.getState().contents
    expect(Object.keys(contents)).toHaveLength(2)
    expect(contents[tabId({ kind: 'tool-diff', path: 'src/b.ts' })]).toEqual({ original: 'b-old', modified: 'b-new' })
  })
})
