/** glab before output `-F` still returns REST JSON from `glab api`. No `-F` on these args: there it means `--field`. */

const ID = /^[1-9]\d{0,15}$/

export function legacyGlabApiArgs(args: readonly string[]): string[] | null {
  if (args.length === 2 && args[0] === 'mr' && args[1] === 'list') {
    return ['api', 'projects/:fullpath/merge_requests?state=opened&per_page=30']
  }
  if (args.length === 2 && args[0] === 'ci' && args[1] === 'list') {
    return ['api', 'projects/:fullpath/pipelines?per_page=30']
  }
  if (args.length === 3 && args[0] === 'mr' && args[1] === 'view' && ID.test(args[2] ?? '')) {
    return ['api', `projects/:fullpath/merge_requests/${args[2]}`]
  }
  if (args.length === 4 && args[0] === 'mr' && args[1] === 'note' && args[2] === 'list' && ID.test(args[3] ?? '')) {
    return ['api', `projects/:fullpath/merge_requests/${args[3]}/discussions?per_page=100`]
  }
  if (args.length === 2 && args[0] === 'repo' && args[1] === 'view') {
    return ['api', 'projects/:fullpath']
  }
  return null
}

export function legacyGlabPipelineQueries(args: readonly string[]): { pipeline: string; jobs: string } | null {
  if (
    args.length === 5 &&
    args[0] === 'ci' &&
    args[1] === 'get' &&
    args[2] === '-p' &&
    ID.test(args[3] ?? '') &&
    args[4] === '--with-job-details'
  ) {
    const id = args[3]
    return {
      pipeline: `projects/:fullpath/pipelines/${id}`,
      jobs: `projects/:fullpath/pipelines/${id}/jobs?per_page=100`
    }
  }
  return null
}
