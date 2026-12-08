import { describe, expect, it } from 'vitest'
import { legacyGlabApiArgs, legacyGlabPipelineQueries } from '../src/shared/glab-json'

describe('legacy glab api', () => {
  it('maps the json reads and ignores anything else', () => {
    expect(legacyGlabApiArgs(['mr', 'list'])).toEqual([
      'api',
      'projects/:fullpath/merge_requests?state=opened&per_page=30'
    ])
    expect(legacyGlabApiArgs(['ci', 'list'])?.[1]).toBe('projects/:fullpath/pipelines?per_page=30')
    expect(legacyGlabApiArgs(['mr', 'view', '15'])?.[1]).toBe('projects/:fullpath/merge_requests/15')
    expect(legacyGlabApiArgs(['mr', 'note', 'list', '15'])?.[1]).toBe(
      'projects/:fullpath/merge_requests/15/discussions?per_page=100'
    )
    expect(legacyGlabApiArgs(['repo', 'view'])?.[1]).toBe('projects/:fullpath')
    expect(legacyGlabApiArgs(['mr', 'list', '--all'])).toBeNull()
    expect(legacyGlabApiArgs(['mr', 'view', '-1'])).toBeNull()
    expect(legacyGlabApiArgs(['mr', 'merge', '1', '--yes'])).toBeNull()
    expect(legacyGlabPipelineQueries(['ci', 'get', '-p', '9', '--with-job-details'])).toEqual({
      pipeline: 'projects/:fullpath/pipelines/9',
      jobs: 'projects/:fullpath/pipelines/9/jobs?per_page=100'
    })
    expect(legacyGlabPipelineQueries(['ci', 'get', '-p', '9'])).toBeNull()
  })
})
