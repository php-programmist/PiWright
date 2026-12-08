/** One merge request (`glab mr view -F json`) and its notes (`glab mr note list -F json`). */

export interface GitLabMrDetail {
  iid: number
  title: string
  description: string
  author: string
  sourceBranch: string
  targetBranch: string
  state: string
  draft: boolean
  webUrl: string
  pipelineStatus: string | null
  pipelineId: number | null
  pipelineRef: string | null
}

export interface GitLabMrComment {
  id: string
  author: string
  body: string
  file: string | null
  line: number | null
}

export interface GitLabMrViewResult {
  ok: boolean
  detail: GitLabMrDetail | null
  comments: GitLabMrComment[]
  error: string | null
  commentsError: string | null
}

export interface GitLabMrMergeOptions {
  squash: boolean
  removeSourceBranch: boolean
}

export interface GitLabMrActionResult {
  ok: boolean
  error: string | null
  stdout: string
  stderr: string
}

export function viewMrArgs(iid: number): string[] {
  return ['mr', 'view', String(iid)]
}

export function noteListArgs(iid: number): string[] {
  return ['mr', 'note', 'list', String(iid)]
}

export function approveMrArgs(iid: number): string[] {
  return ['mr', 'approve', String(iid)]
}

/** `--squash` and `--remove-source-branch` only when asked. Never `--auto-merge`. */
export function mergeMrArgs(iid: number, options: GitLabMrMergeOptions): string[] {
  const args = ['mr', 'merge', String(iid), '--yes']
  if (options.squash) args.push('--squash')
  if (options.removeSourceBranch) args.push('--remove-source-branch')
  return args
}

export function commentMrArgs(iid: number, message: string): string[] {
  return ['mr', 'note', 'create', String(iid), '-m', message]
}

function record(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function positiveInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= Number.MAX_SAFE_INTEGER) return value
  if (typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value)) return Number(value)
  return null
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function pipelineOf(value: unknown): { status: string | null; id: number | null; ref: string | null } {
  const row = record(value)
  if (row === null) return { status: null, id: null, ref: null }
  const status = typeof row['status'] === 'string' && row['status'].length > 0 ? row['status'] : null
  const ref = text(row['ref'])
  return { status, id: positiveInt(row['id']), ref: ref.length > 0 ? ref : null }
}

function authorOf(value: unknown): string {
  const row = record(value)
  if (row === null) return ''
  const username = text(row['username'])
  if (username.length > 0) return username
  return text(row['name'])
}

/** `glab mr view <iid> -F json`. Null when the payload is not one merge-request object. */
export function parseMergeRequestDetail(data: unknown): GitLabMrDetail | null {
  const row = record(data)
  if (row === null) return null
  const iid = positiveInt(row['iid'])
  if (iid === null) return null
  const head = pipelineOf(row['head_pipeline'])
  const pipeline = head.status !== null || head.id !== null ? head : pipelineOf(row['pipeline'])
  return {
    iid,
    title: text(row['title']),
    description: text(row['description']),
    author: authorOf(row['author']),
    sourceBranch: text(row['source_branch']),
    targetBranch: text(row['target_branch']),
    state: text(row['state']),
    draft: row['draft'] === true,
    webUrl: text(row['web_url']),
    pipelineStatus: pipeline.status,
    pipelineId: pipeline.id,
    pipelineRef: pipeline.ref
  }
}

function noteLine(position: Record<string, unknown> | null): number | null {
  if (position === null) return null
  return positiveInt(position['new_line']) ?? positiveInt(position['old_line'])
}

function noteFile(position: Record<string, unknown> | null): string | null {
  if (position === null) return null
  const path = text(position['new_path']) || text(position['old_path'])
  return path.length > 0 ? path : null
}

/** `glab mr note list <iid> -F json` — array of discussions. Null when not an array. System notes are dropped. */
export function parseMrNotes(data: unknown): GitLabMrComment[] | null {
  if (!Array.isArray(data)) return null
  const comments: GitLabMrComment[] = []
  for (const entry of data) {
    const discussion = record(entry)
    if (discussion === null || !Array.isArray(discussion['notes'])) continue
    const discussionId = text(discussion['id'])
    for (const raw of discussion['notes']) {
      const note = record(raw)
      if (note === null || note['system'] === true) continue
      const body = text(note['body']).trim()
      if (body.length === 0) continue
      const noteId = text(note['id']) || (positiveInt(note['id']) !== null ? String(note['id']) : '')
      const position = record(note['position'])
      comments.push({
        id: discussionId.length > 0 || noteId.length > 0 ? `${discussionId}:${noteId}` : `note-${comments.length}`,
        author: authorOf(note['author']),
        body,
        file: noteFile(position),
        line: noteLine(position)
      })
    }
  }
  return comments
}
