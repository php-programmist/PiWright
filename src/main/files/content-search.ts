/** Поиск по тексту файла: компиляция запроса и совпадения по строкам. Обход дерева — в FileService. */
import type { ContentSearchHit, ContentSearchQuery } from '../../shared/ipc-contracts'

export const MAX_CONTENT_HITS = 500
export const MAX_CONTENT_FILES = 5000
export const CONTENT_SEARCH_BUDGET_MS = 8000

const BINARY_EXT = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp', 'pdf',
  'zip', 'gz', 'tgz', '7z', 'rar', 'woff', 'woff2', 'ttf', 'eot', 'otf',
  'mp3', 'mp4', 'mov', 'avi', 'webm', 'wasm', 'exe', 'dll', 'so', 'dylib',
  'class', 'jar', 'bin', 'pak', 'dmg', 'iso'
])

export function isSkippedBinaryName(name: string): boolean {
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return false
  return BINARY_EXT.has(name.slice(dot + 1).toLowerCase())
}

function escapeRegExp(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
}

/** `\\b` в JS — только ASCII. Граница слова как в IDE: буквы (в т.ч. кириллица), цифры, `_`. */
export function compileContentQuery(query: ContentSearchQuery): { ok: true; re: RegExp } | { ok: false; error: string } {
  const body = query.regex ? query.text : escapeRegExp(query.text)
  const source = query.wholeWord ? `(?<![\\p{L}\\p{N}_])(?:${body})(?![\\p{L}\\p{N}_])` : body
  try {
    return { ok: true, re: new RegExp(source, query.matchCase ? 'gu' : 'giu') }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

function expandBraces(pattern: string): string[] {
  const out: string[] = []
  const walk = (current: string): void => {
    if (out.length >= 64) return
    const match = /\{([^{}]+)\}/.exec(current)
    if (match === null) {
      out.push(current)
      return
    }
    for (const alt of match[1].split(',')) {
      walk(current.slice(0, match.index) + alt.trim() + current.slice(match.index + match[0].length))
      if (out.length >= 64) return
    }
  }
  walk(pattern)
  return out
}

function globToRegExp(glob: string): RegExp {
  let source = '^'
  for (const ch of glob) {
    if (ch === '*') source += '.*'
    else if (ch === '?') source += '.'
    else source += /[\\^$.+?()[\]{}|]/.test(ch) ? `\\${ch}` : ch
  }
  source += '$'
  return new RegExp(source, 'i')
}

/** Запятые внутри `{a,b}` — не разделители масок. */
function splitMask(fileMask: string): string[] {
  const parts: string[] = []
  let current = ''
  let depth = 0
  for (const ch of fileMask) {
    if (ch === '{') depth += 1
    else if (ch === '}' && depth > 0) depth -= 1
    if (ch === ',' && depth === 0) {
      const trimmed = current.trim()
      if (trimmed.length > 0) parts.push(trimmed)
      current = ''
      continue
    }
    current += ch
  }
  const trimmed = current.trim()
  if (trimmed.length > 0) parts.push(trimmed)
  return parts
}

/** Маска PHPStorm: через запятую, `*` `?` и `{a,b}`, сравнение с именем файла (если в шаблоне есть `/` — с путём). */
export function fileMaskMatches(relPath: string, fileMask: string): boolean {
  const patterns = splitMask(fileMask)
  if (patterns.length === 0) return true
  const name = relPath.slice(relPath.lastIndexOf('/') + 1)
  return patterns.some((pattern) =>
    expandBraces(pattern).some((glob) => globToRegExp(glob).test(glob.includes('/') ? relPath : name))
  )
}

function previewAround(line: string, start: number, end: number): { preview: string; matchStart: number; matchEnd: number } {
  const max = 200
  const pad = 60
  if (line.length <= max) return { preview: line, matchStart: start, matchEnd: end }
  const from = Math.max(0, start - pad)
  const to = Math.min(line.length, Math.max(end + pad, from + max))
  const prefix = from > 0 ? '…' : ''
  const suffix = to < line.length ? '…' : ''
  return {
    preview: prefix + line.slice(from, to) + suffix,
    matchStart: prefix.length + (start - from),
    matchEnd: prefix.length + (end - from)
  }
}

export function hitsInText(
  relPath: string,
  text: string,
  re: RegExp,
  limit: number,
  shouldStop: () => boolean
): { hits: ContentSearchHit[]; stopped: boolean } {
  const hits: ContentSearchHit[] = []
  if (limit <= 0) return { hits, stopped: true }
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    if (shouldStop()) return { hits, stopped: true }
    const line = lines[i] ?? ''
    re.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = re.exec(line)) !== null) {
      const start = match.index
      const length = match[0].length
      const preview = previewAround(line, start, start + length)
      hits.push({
        path: relPath,
        line: i + 1,
        column: start + 1,
        preview: preview.preview,
        matchStart: preview.matchStart,
        matchEnd: preview.matchEnd
      })
      if (hits.length >= limit) return { hits, stopped: true }
      if (length === 0) {
        re.lastIndex = start + 1
        if (re.lastIndex > line.length) break
      }
    }
  }
  return { hits, stopped: false }
}
