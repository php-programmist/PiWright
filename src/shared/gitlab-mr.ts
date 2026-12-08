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

export interface GitLabMrCreateOptions {
  sourceBranch: string
  targetBranch: string
  title: string
  description: string
  draft: boolean
}

export interface GitLabMrCreateResult {
  ok: boolean
  iid: number | null
  error: string | null
  stdout: string
  stderr: string
}

export interface GitLabDefaultBranchResult {
  ok: boolean
  branch: string | null
  error: string | null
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

/** Branch name safe to pass as a glab flag value. Rejects flags and whitespace. */
export function branchArg(value: string): string | null {
  const text = value.trim()
  if (text.length === 0 || text.length > 255) return null
  if (text.startsWith('-') || /\s/.test(text) || text.includes('\0')) return null
  return text
}

export function parseCreateMrOptions(value: unknown): GitLabMrCreateOptions | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const row = value as Record<string, unknown>
  if (typeof row['sourceBranch'] !== 'string' || typeof row['targetBranch'] !== 'string') return null
  if (typeof row['title'] !== 'string' || typeof row['description'] !== 'string' || typeof row['draft'] !== 'boolean') return null
  const sourceBranch = branchArg(row['sourceBranch'])
  const targetBranch = branchArg(row['targetBranch'])
  const title = row['title'].trim()
  if (sourceBranch === null || targetBranch === null) return null
  if (title.length === 0 || title.length > 255 || /[\r\n]/.test(title)) return null
  if (row['description'].length > 20_000) return null
  return { sourceBranch, targetBranch, title, description: row['description'], draft: row['draft'] }
}

/** `glab mr create --yes`. `--draft` only when asked. Never `--fill` or `--web`. `-F json` so iid can come back as JSON. */
export function createMrArgs(options: GitLabMrCreateOptions): string[] {
  const args = [
    'mr',
    'create',
    '--yes',
    '--source-branch',
    options.sourceBranch,
    '--target-branch',
    options.targetBranch,
    '--title',
    options.title,
    '--description',
    options.description
  ]
  if (options.draft) args.push('--draft')
  args.push('-F', 'json')
  return args
}

export function repoViewArgs(): string[] {
  return ['repo', 'view']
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

/** `glab repo view -F json` — GitLab project `default_branch`. */
export function parseRepoDefaultBranch(data: unknown): string | null {
  const row = record(data)
  if (row === null) return null
  const branch = text(row['default_branch']).trim()
  return branch.length > 0 ? branch : null
}

function iidFromPayload(value: unknown): number | null {
  const row = record(value)
  if (row === null) return null
  return positiveInt(row['iid'])
}

function iidFromJsonText(text: string): number | null {
  try {
    return iidFromPayload(JSON.parse(text))
  } catch {
    return null
  }
}

/** iid from `glab mr create -F json`, or from text (`merge_requests/<n>`, then `!<n>`). */
export function parseCreatedMrIid(stdout: string): number | null {
  const trimmed = stdout.trim()
  if (trimmed.length === 0) return null
  const direct = iidFromJsonText(trimmed)
  if (direct !== null) return direct
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start >= 0 && end > start) {
    const embedded = iidFromJsonText(trimmed.slice(start, end + 1))
    if (embedded !== null) return embedded
  }
  const url = trimmed.match(/merge_requests\/([1-9]\d{0,15})\b/)
  if (url !== null) {
    const iid = positiveInt(url[1])
    if (iid !== null) return iid
  }
  const bang = trimmed.match(/(?:^|\s)!([1-9]\d{0,15})\b/)
  if (bang !== null) return positiveInt(bang[1])
  return null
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
