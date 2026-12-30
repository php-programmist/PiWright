import { describe, expect, it } from 'vitest'
import { clearProjectAdvanced, type AdvancedOverrides, type AdvancedSource } from '../shared/advanced'
import { setProjectGitRepo } from '../shared/git-repos'
import type { Settings } from '../shared/ipc-contracts'

describe('project map clears', () => {
  it('setProjectGitRepo stores null and keeps other keys', () => {
    const projectGitRepos: Record<string, string> = { k: 'spec', other: 'lib' }
    const settings = { projectGitRepos } as Settings
    expect(setProjectGitRepo(settings, 'k', null).projectGitRepos).toEqual({ k: null, other: 'lib' })
  })

  it('clearProjectAdvanced stores null and keeps other projects', () => {
    const projectAdvanced: Record<string, AdvancedOverrides> = {
      'native\u0000D:/a': { kanbanEnabled: true },
      'native\u0000D:/b': { gitlabEnabled: true }
    }
    const settings = { projectAdvanced } as AdvancedSource
    const map = clearProjectAdvanced(settings, { kind: 'native', dir: 'D:/a' })
    expect(map['native\u0000D:/a']).toBeNull()
    expect(map['native\u0000D:/b']).toEqual({ gitlabEnabled: true })
  })
})
