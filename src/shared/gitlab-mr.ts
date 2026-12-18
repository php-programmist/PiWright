import type { GitLabMrPipeline } from './gitlab-lists'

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
  mergeWhenPipelineSucceeds: boolean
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
  pipelines: GitLabMrPipeline[]
}

export interface GitLabMrMergeOptions {
  squash: boolean
  removeSourceBranch: boolean
  autoMerge: boolean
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

/** `glab mr checkout <iid>`. No `--worktree`, no `--force`: dirty files stay, glab's own exit is the result. */
export function checkoutMrArgs(iid: number): string[] {
  return ['mr', 'checkout', String(iid)]
}

/** `glab mr diff <iid> --color never`: plain unified patch, no color. */
export function diffMrArgs(iid: number): string[] {
  return ['mr', 'diff', String(iid), '--color', 'never']
}

export interface GitLabMrDiffFile {
  path: string
  oldPath: string
  binary: boolean
  original: string
  modified: string
  additions: number
  deletions: number
}

export interface GitLabMrDiffResult {
  ok: boolean
  files: GitLabMrDiffFile[]
  error: string | null
}

/** GitLab < 17.11 ignores `auto_merge`, so `merge_when_pipeline_succeeds` must be sent too. */
export function mergeMrArgs(iid: number, options: GitLabMrMergeOptions): string[] {
  if (options.autoMerge) {
    const args = [
      'api',
      '--method',
      'PUT',
      `projects/:fullpath/merge_requests/${iid}/merge`,
      '--field',
      'auto_merge=true',
      '--field',
      'merge_when_pipeline_succeeds=true'
    ]
    if (options.squash) args.push('--field', 'squash=true')
    if (options.removeSourceBranch) args.push('--field', 'should_remove_source_branch=true')
    return args
  }
  const args = ['mr', 'merge', String(iid), '--yes']
  if (options.squash) args.push('--squash')
  if (options.removeSourceBranch) args.push('--remove-source-branch')
  return args
}

/** `glab api` POST. `:fullpath` comes from the repo remote. */
export function cancelAutoMergeArgs(iid: number): string[] {
  return ['api', '--method', 'POST', `projects/:fullpath/merge_requests/${iid}/cancel_auto_merge`]
}

/** Same call for GitLab before 19.5, which has no `cancel_auto_merge`. */
export function cancelAutoMergeLegacyArgs(iid: number): string[] {
  return ['api', '--method', 'POST', `projects/:fullpath/merge_requests/${iid}/cancel_merge_when_pipeline_succeeds`]
}

export function pipelineAwaitsChecks(status: string | null): boolean {
  return (
    status !== null &&
    ['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled', 'manual'].includes(status)
  )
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

/** Newest-first subjects → the oldest usable MR title, or null. */
export function firstCommitSubject(entries: readonly { subject: string }[]): string | null {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const subject = (entries[i]!.subject.split(/\r?\n/)[0] ?? '').trim()
    if (subject.length === 0) continue
    return subject.length > 255 ? subject.slice(0, 255) : subject
  }
  return null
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
    pipelineRef: pipeline.ref,
    mergeWhenPipelineSucceeds: row['merge_when_pipeline_succeeds'] === true
  }
}

export interface GitLabMrMergeOutcome {
  merged: boolean
  pipelineStatus: string | null
}

export function parseMergeOutcome(data: unknown): GitLabMrMergeOutcome | null {
  const row = record(data)
  if (row === null || positiveInt(row['iid']) === null) return null
  const head = pipelineOf(row['head_pipeline'])
  const pipeline = head.status !== null || head.id !== null ? head : pipelineOf(row['pipeline'])
  return { merged: row['state'] === 'merged', pipelineStatus: pipeline.status }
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

const DIFF_GIT = 'diff --git '

function unescapeGitPath(raw: string): string {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    return raw
      .slice(1, -1)
      .replace(/\\([\\"])/g, '$1')
      .replace(/\\n/g, '\n')
      .replace(/\\t/g, '\t')
  }
  return raw
}

function stripAb(path: string): string {
  if (path === '/dev/null') return path
  if (path.startsWith('a/') || path.startsWith('b/')) return path.slice(2)
  return path
}

function readQuoted(text: string, start: number): { value: string; next: number } | null {
  if (text[start] !== '"') return null
  let i = start + 1
  let out = ''
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\' && i + 1 < text.length) {
      const next = text[i + 1]
      out += next === 'n' ? '\n' : next === 't' ? '\t' : next
      i += 2
      continue
    }
    if (ch === '"') return { value: out, next: i + 1 }
    out += ch
    i += 1
  }
  return null
}

function headerPaths(line: string): { oldPath: string; newPath: string } | null {
  const rest = line.slice(DIFF_GIT.length)
  if (rest.startsWith('"')) {
    const oldQuoted = readQuoted(rest, 0)
    if (oldQuoted === null) return null
    const neuQuoted = readQuoted(rest.slice(oldQuoted.next).trimStart(), 0)
    if (neuQuoted === null) return null
    return { oldPath: stripAb(oldQuoted.value), newPath: stripAb(neuQuoted.value) }
  }
  if (!rest.startsWith('a/')) return null
  const splitAt = rest.lastIndexOf(' b/')
  if (splitAt < 2) return null
  return { oldPath: rest.slice(2, splitAt), newPath: rest.slice(splitAt + 3) }
}

function metaPath(line: string, prefix: string, stripPrefix: boolean): string | null {
  if (!line.startsWith(prefix)) return null
  const path = unescapeGitPath(line.slice(prefix.length).trim())
  return stripPrefix ? stripAb(path) : path
}

function joinSide(lines: string[], trailingNewline: boolean): string {
  if (lines.length === 0) return ''
  const body = lines.join('\n')
  return trailingNewline ? `${body}\n` : body
}

function parseDiffFile(lines: string[]): GitLabMrDiffFile | null {
  const first = lines[0] ?? ''
  const gitHeader = first.startsWith(DIFF_GIT)
  const header = gitHeader ? headerPaths(first) : null
  let oldPath = header?.oldPath ?? ''
  let newPath = header?.newPath ?? ''
  let binary = false
  let inHunk = false
  const original: string[] = []
  const modified: string[] = []
  let originalNl = true
  let modifiedNl = true
  let additions = 0
  let deletions = 0
  let last: 'old' | 'new' | 'both' | null = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (!inHunk) {
      const minus = metaPath(line, '--- ', gitHeader)
      const plus = metaPath(line, '+++ ', gitHeader)
      if (minus !== null) oldPath = minus
      else if (plus !== null) newPath = plus
      else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) binary = true
      else if (line.startsWith('@@')) inHunk = true
      continue
    }
    if (line.startsWith('@@')) continue
    if (line.startsWith('\\')) {
      if (last === 'old' || last === 'both') originalNl = false
      if (last === 'new' || last === 'both') modifiedNl = false
      continue
    }
    if (line.startsWith('+')) {
      modified.push(line.slice(1))
      additions += 1
      last = 'new'
      continue
    }
    if (line.startsWith('-')) {
      original.push(line.slice(1))
      deletions += 1
      last = 'old'
      continue
    }
    if (line.startsWith(' ')) {
      const body = line.slice(1)
      original.push(body)
      modified.push(body)
      last = 'both'
    }
  }
  const path = newPath === '/dev/null' || newPath.length === 0 ? oldPath : newPath
  const from = oldPath === '/dev/null' || oldPath.length === 0 ? path : oldPath
  if (path.length === 0 || path === '/dev/null') return null
  return {
    path,
    oldPath: from,
    binary,
    original: binary ? '' : joinSide(original, originalNl),
    modified: binary ? '' : joinSide(modified, modifiedNl),
    additions,
    deletions
  }
}

const GLAB_FILE_MARKERS = ['@@', '--- ', DIFF_GIT, 'Binary files ', 'GIT binary patch']

function glabFileStart(lines: string[], index: number): boolean {
  if (!lines[index]?.startsWith('--- ')) return false
  if (!lines[index + 1]?.startsWith('+++ ')) return false
  const next = lines[index + 2]
  return next === undefined || next === '' || GLAB_FILE_MARKERS.some((marker) => next.startsWith(marker))
}

/**
 * Split a patch into files. A file starts at `diff --git ` or at a glab `--- ` / `+++ ` pair whose
 * following line begins a hunk, a binary marker, another file, or the end of the patch.
 */
export function parseUnifiedDiff(text: string): GitLabMrDiffFile[] {
  const lines = text.split(/\r?\n/)
  const files: GitLabMrDiffFile[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index] ?? ''
    let start: number | null = null
    if (line.startsWith(DIFF_GIT)) {
      start = index
      index += 1
      while (index < lines.length && !lines[index]?.startsWith(DIFF_GIT)) index += 1
    } else if (glabFileStart(lines, index)) {
      start = index
      index += 2
      while (index < lines.length && !glabFileStart(lines, index) && !lines[index]?.startsWith(DIFF_GIT)) index += 1
    }
    if (start === null) {
      index += 1
      continue
    }
    const parsed = parseDiffFile(lines.slice(start, index))
    if (parsed !== null) files.push(parsed)
  }
  return files
}
