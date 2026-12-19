/** Parser of .http/.rest files (JetBrains HTTP Client format subset): ### separators,
 *  request names, comments, in-place variables, metadata tags, pre/post scripts {% %},
 *  headers, bodies (in place / from file), response redirects. Line numbers are 1-based. */

export interface HttpHeaderRef {
  name: string
  value: string
  line: number
}

export interface HttpScriptRef {
  code: string
  line: number
}

export interface HttpBodyRef {
  /** 'text' — body in place; 'file' — `< ./path` body from file. */
  kind: 'text' | 'file'
  value: string
  line: number
}

export interface HttpTagRef {
  name: string
  arg: string | null
  line: number
}

export interface HttpRedirectRef {
  path: string
  /** '>' — write, '>>' — new numbered file, '>>!' — overwrite. */
  mode: 'write' | 'append-new' | 'overwrite'
  line: number
}

export interface HttpParsedRequest {
  index: number
  name: string | null
  /** First line of the block (separator line or request line). */
  startLine: number
  /** Line of `METHOD url`. */
  requestLine: number
  /** Last line of the block including scripts. */
  endLine: number
  method: string
  url: string
  headers: HttpHeaderRef[]
  body: HttpBodyRef | null
  preScript: HttpScriptRef | null
  postScript: HttpScriptRef | null
  redirect: HttpRedirectRef | null
  tags: HttpTagRef[]
}

export interface HttpFileVariable {
  name: string
  value: string
  line: number
}

export interface HttpParsedFile {
  requests: HttpParsedRequest[]
  variables: HttpFileVariable[]
}

interface Builder {
  name: string | null
  nameLine: number
  startLine: number
  requestLine: number
  method: string
  url: string
  headers: HttpHeaderRef[]
  body: HttpBodyRef | null
  preScript: HttpScriptRef | null
  postScript: HttpScriptRef | null
  redirect: HttpRedirectRef | null
  tags: HttpTagRef[]
}

function newBuilder(startLine: number): Builder {
  return {
    name: null,
    nameLine: 0,
    startLine,
    requestLine: 0,
    method: '',
    url: '',
    headers: [],
    body: null,
    preScript: null,
    postScript: null,
    redirect: null,
    tags: []
  }
}

const SEPARATOR_RE = /^#{3,}\s*(.*)$/
const COMMENT_RE = /^\s*(?:\/\/|#(?!##))\s?(.*)$/
const IN_PLACE_VAR_RE = /^@([\w.-]+)\s*=\s*(.*)$/
const TAG_RE = /^@([\w-]+)(?:\s+(.*))?$/
const REQUEST_LINE_RE = /^([A-Za-z][A-Za-z0-9]*)[ \t]+(.+?)(?:[ \t]+HTTP\/[\d.]+)?[ \t]*$/
const HEADER_RE = /^([A-Za-z0-9!#$%&'*+\-.^`|~]+)\s*:\s*(.*)$/
const BODY_FILE_RE = /^<\s+(\S+)\s*$/
const REDIRECT_RE = /^(>{1,2}!?)\s*(.*)$/

function collectScript(lines: string[], start: number): { code: string; next: number } {
  // start — line with `{%` (possibly with code on the same line); block ends at `%}`.
  const first = lines[start]
  const open = first.indexOf('{%')
  let code = first.slice(open + 2)
  let i = start
  let closed = code.includes('%}')
  if (closed) {
    code = code.slice(0, code.indexOf('%}'))
  }
  while (!closed && i + 1 < lines.length) {
    i++
    const line = lines[i]
    const close = line.indexOf('%}')
    if (close >= 0) {
      code += `\n${line.slice(0, close)}`
      closed = true
    } else {
      code += `\n${line}`
    }
  }
  return { code: code.trim(), next: i }
}

function tagFromComment(text: string, line: number, tags: HttpTagRef[]): void {
  const match = TAG_RE.exec(text.trim())
  if (match !== null) tags.push({ name: match[1], arg: match[2]?.trim() || null, line })
}

export function parseHttpFile(text: string): HttpParsedFile {
  const lines = text.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l))
  const requests: HttpParsedRequest[] = []
  const variables: HttpFileVariable[] = []
  let builder: Builder | null = null
  // Section inside current block: 'preamble' | 'headers' | 'body'
  let section: 'preamble' | 'headers' | 'body' = 'preamble'
  const bodyLines: string[] = []
  let bodyStartLine = 0

  const finalize = (endLine: number): void => {
    if (builder === null || builder.requestLine === 0) {
      builder = null
      return
    }
    if (bodyLines.length > 0 && builder.body === null) {
      const first = bodyLines[0]
      const fileMatch = BODY_FILE_RE.exec(first)
      builder.body = fileMatch
        ? { kind: 'file', value: fileMatch[1], line: bodyStartLine }
        : { kind: 'text', value: bodyLines.join('\n').replace(/\n+$/, ''), line: bodyStartLine }
    }
    bodyLines.length = 0
    bodyStartLine = 0
    requests.push({ index: requests.length, ...builder, endLine })
    builder = null
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const lineNo = i + 1
    const separator = SEPARATOR_RE.exec(line)
    if (separator !== null) {
      finalize(lineNo - 1)
      builder = newBuilder(lineNo)
      section = 'preamble'
      const rawName = separator[1].trim()
      if (rawName.length > 0) {
        builder.name = rawName
        builder.nameLine = lineNo
      }
      continue
    }
    if (builder === null) {
      builder = newBuilder(lineNo)
      section = 'preamble'
    }
    if (section === 'preamble') {
      if (line.trim().length === 0) {
        if (builder.requestLine > 0) section = 'headers'
        continue
      }
      const comment = COMMENT_RE.exec(line)
      if (comment !== null) {
        const text = comment[1].trim()
        if (text.startsWith('@')) {
          const nameMatch = /^@name\s*=?\s*(.*)$/.exec(text)
          if (nameMatch !== null && builder.name === null) {
            const name = nameMatch[1].trim()
            if (name.length > 0) {
              builder.name = name
              builder.nameLine = lineNo
            }
          } else {
            tagFromComment(text, lineNo, builder.tags)
          }
          continue
        }
        if (builder.name === null) {
          builder.name = text.length > 0 ? text : null
          builder.nameLine = lineNo
        }
        continue
      }
      const inPlace = IN_PLACE_VAR_RE.exec(line)
      if (inPlace !== null && builder.requestLine === 0) {
        variables.push({ name: inPlace[1], value: inPlace[2].trim(), line: lineNo })
        continue
      }
      const scriptOpen = line.includes('{%') && (line.trimStart().startsWith('<') || line.trimStart().startsWith('>'))
      if (scriptOpen) {
        const isPost = line.trimStart().startsWith('>')
        const script = collectScript(lines, i)
        if (isPost) {
          builder.postScript = { code: script.code, line: lineNo }
          const redirectMatch = REDIRECT_RE.exec(line.trim())
          if (redirectMatch !== null && !redirectMatch[2].startsWith('{%')) {
            builder.redirect = {
              path: redirectMatch[2].trim(),
              mode: redirectMatch[1] === '>>' ? 'append-new' : redirectMatch[1] === '>>!' ? 'overwrite' : 'write',
              line: lineNo
            }
          }
        } else {
          builder.preScript = { code: script.code, line: lineNo }
        }
        i = script.next
        continue
      }
      const requestMatch = REQUEST_LINE_RE.exec(line)
      if (requestMatch !== null && builder.requestLine === 0) {
        builder.requestLine = lineNo
        builder.method = requestMatch[1].toUpperCase()
        builder.url = requestMatch[2].trim()
        continue
      }
      if (builder.requestLine === 0 && /^\S+$/.test(line.trim())) {
        // Short GET form: bare URL without method.
        builder.requestLine = lineNo
        builder.method = 'GET'
        builder.url = line.trim()
        continue
      }
      if (builder.requestLine > 0) {
        if (line.trim().length === 0) {
          // Blank line after the request line — headers/body section follows.
          section = 'headers'
          continue
        }
        const headerMatch = HEADER_RE.exec(line)
        if (headerMatch !== null) {
          section = 'headers'
          builder.headers.push({ name: headerMatch[1], value: headerMatch[2].trim(), line: lineNo })
          continue
        }
        if (/^\s+\S/.test(line)) {
          // Indented continuation of a long URL.
          builder.url += line.trim()
          continue
        }
      }
      continue
    }
    if (section === 'headers') {
      if (line.trim().length === 0) {
        section = 'body'
        continue
      }
      const headerMatch = HEADER_RE.exec(line)
      if (headerMatch !== null) {
        builder.headers.push({ name: headerMatch[1], value: headerMatch[2].trim(), line: lineNo })
        continue
      }
      // Not a header — treat as body start (body without blank line after headers).
      section = 'body'
    }
    if (section === 'body') {
      if (/^>/.test(line.trimStart())) {
        const redirectMatch = REDIRECT_RE.exec(line.trim())
        if (redirectMatch !== null && redirectMatch[2].startsWith('{%')) {
          const script = collectScript(lines, i)
          builder.postScript = { code: script.code, line: lineNo }
          i = script.next
          continue
        }
        if (redirectMatch !== null && redirectMatch[2].length > 0) {
          builder.redirect = {
            path: redirectMatch[2].trim(),
            mode: redirectMatch[1] === '>>' ? 'append-new' : redirectMatch[1] === '>>!' ? 'overwrite' : 'write',
            line: lineNo
          }
          continue
        }
      }
      bodyLines.push(line)
      if (bodyLines.length === 1) bodyStartLine = lineNo
    }
  }
  finalize(lines.length)
  return { requests, variables }
}

export function findRequestIndexAtLine(file: HttpParsedFile, line: number): number | null {
  for (const request of file.requests) {
    if (line >= request.startLine && line <= request.endLine) return request.index
  }
  return null
}

export function requestDisplayName(request: HttpParsedRequest): string {
  return request.name ?? `#${request.index + 1}`
}
