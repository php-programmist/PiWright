import { Type } from 'typebox'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { GITLAB_AGENT_MERGE_ENV, GITLAB_AGENT_PREFIX, GITLAB_MERGE_TOOL } from './catalog.ts'

/** GitLab tools. Project comes from the PiWright session. glab runs in the main process, not here. */

const REPO = Type.Optional(
  Type.String({
    description:
      'Nested git repo folder name when the session project has several. Omit for the project root. One path segment, not a path.'
  })
)

const IID = Type.Number({ description: 'Merge request iid (the !number).' })

type ToolCtx = {
  ui: {
    input(title: string, placeholder?: string, opts?: { signal?: AbortSignal }): Promise<string | undefined>
  }
}

function textResult(text: string) {
  return { content: [{ type: 'text' as const, text }], details: {} }
}

async function callGitlab(ctx: ToolCtx, body: Record<string, unknown>, signal: AbortSignal | undefined): Promise<string> {
  const title = GITLAB_AGENT_PREFIX + Buffer.from(JSON.stringify(body), 'utf8').toString('base64')
  const value = await ctx.ui.input(title, '', signal ? { signal } : undefined)
  if (value === undefined) return JSON.stringify({ ok: false, error: 'GitLab request was cancelled' })
  return value
}

function withRepo(body: Record<string, unknown>, repo: unknown): Record<string, unknown> {
  if (typeof repo === 'string' && repo.length > 0) body['repo'] = repo
  return body
}

export default function (pi: ExtensionAPI): void {
  pi.registerTool({
    name: 'gitlab_mr_list',
    label: 'GitLab: open merge requests',
    description: 'List open merge requests of the session project. Returns short JSON rows, not a text dump.',
    promptSnippet: 'gitlab_mr_list: open merge requests as JSON rows',
    parameters: Type.Object({ repo: REPO }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      return textResult(await callGitlab(ctx, withRepo({ action: 'mr_list' }, params.repo), signal))
    }
  })

  pi.registerTool({
    name: 'gitlab_mr_view',
    label: 'GitLab: view merge request',
    description: 'View one merge request: branches, state, pipeline, and notes. JSON fields, descriptions and notes are clipped.',
    promptSnippet: 'gitlab_mr_view: one merge request as short JSON',
    parameters: Type.Object({ repo: REPO, iid: IID }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      return textResult(await callGitlab(ctx, withRepo({ action: 'mr_view', iid: params.iid }, params.repo), signal))
    }
  })

  pi.registerTool({
    name: 'gitlab_mr_diff',
    label: 'GitLab: merge request diff',
    description: 'Raw patch text of a merge request (`glab mr diff --color never`). A long patch is cut to about 200 KB from the start.',
    promptSnippet: 'gitlab_mr_diff: clipped raw patch of a merge request',
    parameters: Type.Object({ repo: REPO, iid: IID }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      return textResult(await callGitlab(ctx, withRepo({ action: 'mr_diff', iid: params.iid }, params.repo), signal))
    }
  })

  pi.registerTool({
    name: 'gitlab_mr_checkout',
    label: 'GitLab: checkout merge request',
    description:
      'Check out a merge request. This changes the current branch of the repository. Dirty files are left as they are; there is no --force and no --worktree.',
    promptSnippet: 'gitlab_mr_checkout: switch the repo to the merge request branch',
    promptGuidelines: ['gitlab_mr_checkout changes the current branch of the repository. Do not call it unless the user asked to check out that merge request.'],
    parameters: Type.Object({ repo: REPO, iid: IID }),
    executionMode: 'sequential',
    async execute(_id, params, signal, _onUpdate, ctx) {
      return textResult(await callGitlab(ctx, withRepo({ action: 'mr_checkout', iid: params.iid }, params.repo), signal))
    }
  })

  pi.registerTool({
    name: 'gitlab_mr_approve',
    label: 'GitLab: approve merge request',
    description: 'Approve a merge request (`glab mr approve`).',
    promptSnippet: 'gitlab_mr_approve: approve a merge request',
    parameters: Type.Object({ repo: REPO, iid: IID }),
    executionMode: 'sequential',
    async execute(_id, params, signal, _onUpdate, ctx) {
      return textResult(await callGitlab(ctx, withRepo({ action: 'mr_approve', iid: params.iid }, params.repo), signal))
    }
  })

  pi.registerTool({
    name: 'gitlab_mr_comment',
    label: 'GitLab: comment on merge request',
    description: 'Add a note to a merge request (`glab mr note create`).',
    promptSnippet: 'gitlab_mr_comment: add a note to a merge request',
    parameters: Type.Object({
      repo: REPO,
      iid: IID,
      message: Type.String({ description: 'Note text.' })
    }),
    executionMode: 'sequential',
    async execute(_id, params, signal, _onUpdate, ctx) {
      return textResult(
        await callGitlab(ctx, withRepo({ action: 'mr_comment', iid: params.iid, message: params.message }, params.repo), signal)
      )
    }
  })

  pi.registerTool({
    name: 'gitlab_mr_create',
    label: 'GitLab: create merge request',
    description:
      'Create a merge request. The command is `glab mr create --yes` with source, target, title, and description. `--draft` is set only when draft is true. `--fill` and `--web` are never passed. Title is required.',
    promptSnippet: 'gitlab_mr_create: open a merge request with --yes and no --fill',
    parameters: Type.Object({
      repo: REPO,
      title: Type.String({ description: 'Merge request title.' }),
      description: Type.Optional(Type.String({ description: 'Merge request description. Omit for an empty description.' })),
      source: Type.String({ description: 'Source branch.' }),
      target: Type.String({ description: 'Target branch.' }),
      draft: Type.Optional(Type.Boolean({ description: 'Create as a draft. Omit or false for a regular merge request.' }))
    }),
    executionMode: 'sequential',
    async execute(_id, params, signal, _onUpdate, ctx) {
      return textResult(
        await callGitlab(
          ctx,
          withRepo(
            {
              action: 'mr_create',
              title: params.title,
              description: params.description ?? '',
              source: params.source,
              target: params.target,
              draft: params.draft === true
            },
            params.repo
          ),
          signal
        )
      )
    }
  })

  pi.registerTool({
    name: 'gitlab_ci_list',
    label: 'GitLab: pipelines',
    description: 'List pipelines. Short JSON rows.',
    promptSnippet: 'gitlab_ci_list: pipelines as JSON rows',
    parameters: Type.Object({ repo: REPO }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      return textResult(await callGitlab(ctx, withRepo({ action: 'ci_list' }, params.repo), signal))
    }
  })

  pi.registerTool({
    name: 'gitlab_ci_get',
    label: 'GitLab: pipeline jobs',
    description: 'One pipeline and its jobs (`glab ci get --with-job-details`).',
    promptSnippet: 'gitlab_ci_get: one pipeline with its jobs',
    parameters: Type.Object({
      repo: REPO,
      pipelineId: Type.Number({ description: 'Pipeline id.' })
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      return textResult(await callGitlab(ctx, withRepo({ action: 'ci_get', pipelineId: params.pipelineId }, params.repo), signal))
    }
  })

  pi.registerTool({
    name: 'gitlab_ci_log',
    label: 'GitLab: job log',
    description:
      'Snapshot of a job log via the API trace, not a stream. No --live and no --wait. ANSI is stripped. A long log keeps the last ~200 KB.',
    promptSnippet: 'gitlab_ci_log: job log tail, not a live stream',
    parameters: Type.Object({
      repo: REPO,
      pipelineId: Type.Number({ description: 'Pipeline id that owns the job.' }),
      jobId: Type.Number({ description: 'Job id.' })
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      return textResult(
        await callGitlab(
          ctx,
          withRepo({ action: 'ci_log', pipelineId: params.pipelineId, jobId: params.jobId }, params.repo),
          signal
        )
      )
    }
  })

  pi.registerTool({
    name: 'gitlab_ci_retry',
    label: 'GitLab: retry job',
    description: 'Retry a job (`glab ci retry`).',
    promptSnippet: 'gitlab_ci_retry: retry a job',
    parameters: Type.Object({
      repo: REPO,
      jobId: Type.Number({ description: 'Job id.' })
    }),
    executionMode: 'sequential',
    async execute(_id, params, signal, _onUpdate, ctx) {
      return textResult(await callGitlab(ctx, withRepo({ action: 'ci_retry', jobId: params.jobId }, params.repo), signal))
    }
  })

  pi.registerTool({
    name: 'gitlab_ci_cancel_job',
    label: 'GitLab: cancel job',
    description: 'Cancel a job (`glab ci cancel job`).',
    promptSnippet: 'gitlab_ci_cancel_job: cancel a job',
    parameters: Type.Object({
      repo: REPO,
      jobId: Type.Number({ description: 'Job id.' })
    }),
    executionMode: 'sequential',
    async execute(_id, params, signal, _onUpdate, ctx) {
      return textResult(await callGitlab(ctx, withRepo({ action: 'ci_cancel_job', jobId: params.jobId }, params.repo), signal))
    }
  })

  pi.registerTool({
    name: 'gitlab_ci_cancel_pipeline',
    label: 'GitLab: cancel pipeline',
    description: 'Cancel a pipeline (`glab ci cancel pipeline`).',
    promptSnippet: 'gitlab_ci_cancel_pipeline: cancel a pipeline',
    parameters: Type.Object({
      repo: REPO,
      pipelineId: Type.Number({ description: 'Pipeline id.' })
    }),
    executionMode: 'sequential',
    async execute(_id, params, signal, _onUpdate, ctx) {
      return textResult(
        await callGitlab(ctx, withRepo({ action: 'ci_cancel_pipeline', pipelineId: params.pipelineId }, params.repo), signal)
      )
    }
  })

  pi.registerTool({
    name: 'gitlab_ci_trigger',
    label: 'GitLab: trigger manual job',
    description: 'Trigger a manual job with `glab ci trigger`. This does not start a new pipeline (`glab ci run` is not used).',
    promptSnippet: 'gitlab_ci_trigger: trigger a manual job, not a new pipeline',
    parameters: Type.Object({
      repo: REPO,
      jobId: Type.Number({ description: 'Manual job id.' })
    }),
    executionMode: 'sequential',
    async execute(_id, params, signal, _onUpdate, ctx) {
      return textResult(await callGitlab(ctx, withRepo({ action: 'ci_trigger', jobId: params.jobId }, params.repo), signal))
    }
  })

  pi.registerTool({
    name: 'gitlab_ci_artifacts',
    label: 'GitLab: download job artifacts',
    description:
      'Download a job artifacts zip into dest. dest is a directory inside the session project (relative to the project root, or an absolute path already inside it). The zip is saved as job-<id>-artifacts.zip and is not unzipped. A path outside the project is refused.',
    promptSnippet: 'gitlab_ci_artifacts: save the job zip inside the project, do not unzip',
    parameters: Type.Object({
      repo: REPO,
      pipelineId: Type.Number({ description: 'Pipeline id that owns the job.' }),
      jobId: Type.Number({ description: 'Job id.' }),
      dest: Type.String({ description: 'Directory inside the session project. The zip is written there and not unzipped.' })
    }),
    executionMode: 'sequential',
    async execute(_id, params, signal, _onUpdate, ctx) {
      return textResult(
        await callGitlab(
          ctx,
          withRepo(
            { action: 'ci_artifacts', pipelineId: params.pipelineId, jobId: params.jobId, dest: params.dest },
            params.repo
          ),
          signal
        )
      )
    }
  })

  if (process.env[GITLAB_AGENT_MERGE_ENV] === '1') {
    pi.registerTool({
      name: GITLAB_MERGE_TOOL,
      label: 'GitLab: merge merge request',
      description:
        'Merge a merge request (`glab mr merge --yes`). squash and removeSourceBranch add those flags only when true. Do not merge unless the user explicitly asked.',
      promptSnippet: 'gitlab_mr_merge: merge a merge request only when the user asked',
      promptGuidelines: [
        'Do not merge a merge request unless the user explicitly asked to merge it. gitlab_mr_merge is not a step you take on your own after review.'
      ],
      parameters: Type.Object({
        repo: REPO,
        iid: IID,
        squash: Type.Optional(Type.Boolean({ description: 'Squash commits. Omit or false to merge without squash.' })),
        removeSourceBranch: Type.Optional(
          Type.Boolean({ description: 'Delete the source branch after merge. Omit or false to keep it.' })
        )
      }),
      executionMode: 'sequential',
      async execute(_id, params, signal, _onUpdate, ctx) {
        return textResult(
          await callGitlab(
            ctx,
            withRepo(
              {
                action: 'mr_merge',
                iid: params.iid,
                squash: params.squash === true,
                removeSourceBranch: params.removeSourceBranch === true
              },
              params.repo
            ),
            signal
          )
        )
      }
    })
  }
}
