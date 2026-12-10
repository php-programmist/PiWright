/** Имена tools и префикс RPC. Копия уезжает в каталог расширения; main импортирует тот же файл. */

export const GITLAB_AGENT_PREFIX = 'piwright:gitlab:'

export const GITLAB_AGENT_MERGE_ENV = 'PIWRIGHT_GITLAB_AGENT_MERGE'

export const GITLAB_TOOL_NAMES = [
  'gitlab_mr_list',
  'gitlab_mr_view',
  'gitlab_mr_diff',
  'gitlab_mr_checkout',
  'gitlab_mr_approve',
  'gitlab_mr_comment',
  'gitlab_mr_create',
  'gitlab_ci_list',
  'gitlab_ci_get',
  'gitlab_ci_log',
  'gitlab_ci_retry',
  'gitlab_ci_cancel_job',
  'gitlab_ci_cancel_pipeline',
  'gitlab_ci_trigger',
  'gitlab_ci_artifacts'
] as const

export const GITLAB_MERGE_TOOL = 'gitlab_mr_merge'

export function gitlabToolNames(merge: boolean): readonly string[] {
  return merge ? [...GITLAB_TOOL_NAMES, GITLAB_MERGE_TOOL] : GITLAB_TOOL_NAMES
}
