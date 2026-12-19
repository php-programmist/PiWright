/** cURL command → HTTP request (.http format). Shell-like tokenization with quotes,
 *  backslash escapes and `\`-newline continuations. */

export interface CurlRequest {
  method: string
  url: string
  headers: { name: string; value: string }[]
  body: string | null
}

function tokenize(input: string): string[] {
  const normalized = input.replace(/\\\r?\n/g, ' ')
  const tokens: string[] = []
  let current = ''
  let hasToken = false
  let i = 0
  while (i < normalized.length) {
    const ch = normalized[i]
    if (ch === '\\' && i + 1 < normalized.length) {
      current += normalized[i + 1]
      hasToken = true
      i += 2
      continue
    }
    if (ch === "'" || ch === '"') {
      const quote = ch
      i++
      while (i < normalized.length && normalized[i] !== quote) {
        if (quote === '"' && normalized[i] === '\\' && i + 1 < normalized.length) {
          current += normalized[i + 1]
          i += 2
          continue
        }
        current += normalized[i]
        i++
      }
      i++
      hasToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      i++
      continue
    }
    current += ch
    hasToken = true
    i++
  }
  if (hasToken) tokens.push(current)
  return tokens
}

function base64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

const IGNORED_FLAGS = new Set([
  '-L', '--location', '-k', '--insecure', '-s', '--silent', '-S', '--show-error', '-v', '--verbose',
  '--compressed', '-4', '--ipv4', '-6', '--ipv6', '-#', '--progress-bar'
])

const VALUELESS_FLAGS = new Set([
  '-L', '--location', '-k', '--insecure', '-s', '--silent', '-S', '--show-error', '-v', '--verbose',
  '--compressed', '-I', '--head', '-G', '--get', '-#', '--progress-bar', '-4', '--ipv4', '-6', '--ipv6'
])

export function parseCurlCommand(input: string): CurlRequest | null {
  const tokens = tokenize(input.trim())
  if (tokens.length === 0) return null
  let start = 0
  if (/^curl(\.exe)?$/i.test(tokens[0])) start = 1
  else if (tokens[0].toLowerCase().startsWith('curl ')) start = 1

  let method: string | null = null
  let url: string | null = null
  const headers: { name: string; value: string }[] = []
  const dataParts: string[] = []
  const formParts: string[] = []
  let userInfo: string | null = null
  let moveToQuery = false

  const hasHeader = (name: string): boolean => headers.some((h) => h.name.toLowerCase() === name.toLowerCase())

  for (let i = start; i < tokens.length; i++) {
    const token = tokens[i]
    const eq = token.indexOf('=')
    const inlineValue = eq > 1 && token.startsWith('-') ? token.slice(eq + 1) : null
    const nextValue = (): string | null => {
      if (inlineValue !== null) return inlineValue
      if (i + 1 < tokens.length) {
        i++
        return tokens[i]
      }
      return null
    }
    if (token.startsWith('-')) {
      const bare = token.split('=')[0]
      if (VALUELESS_FLAGS.has(bare) && inlineValue === null) {
        if (bare === '-I' || bare === '--head') method = 'HEAD'
        if (bare === '-G' || bare === '--get') moveToQuery = true
        continue
      }
      switch (bare) {
        case '-X':
        case '--request':
          method = (nextValue() ?? '').toUpperCase() || null
          break
        case '-H':
        case '--header': {
          const value = nextValue()
          if (value !== null) {
            const colon = value.indexOf(':')
            if (colon > 0) {
              headers.push({ name: value.slice(0, colon).trim(), value: value.slice(colon + 1).trim() })
            } else if (value.endsWith(';')) {
              const name = value.slice(0, -1).trim()
              const idx = headers.findIndex((h) => h.name.toLowerCase() === name.toLowerCase())
              if (idx >= 0) headers.splice(idx, 1)
            }
          }
          break
        }
        case '-d':
        case '--data':
        case '--data-raw':
        case '--data-ascii':
        case '--data-binary':
        case '--data-urlencode': {
          const value = nextValue()
          if (value !== null) dataParts.push(value)
          break
        }
        case '--json': {
          const value = nextValue()
          if (value !== null) dataParts.push(value)
          if (!hasHeader('Content-Type')) headers.push({ name: 'Content-Type', value: 'application/json' })
          if (!hasHeader('Accept')) headers.push({ name: 'Accept', value: 'application/json' })
          break
        }
        case '-F':
        case '--form': {
          const value = nextValue()
          if (value !== null) formParts.push(value)
          break
        }
        case '-u':
        case '--user': {
          const value = nextValue()
          if (value !== null) userInfo = value
          break
        }
        case '--url':
          url = nextValue()
          break
        case '-o':
        case '--output':
        case '-T':
        case '--upload-file':
        case '-A':
        case '--user-agent':
        case '-e':
        case '--referer':
        case '-m':
        case '--max-time':
        case '--connect-timeout':
        case '--retry':
        case '-x':
        case '--proxy':
        case '--cacert':
        case '--cert':
        case '--key':
          nextValue()
          break
        default:
          if (!IGNORED_FLAGS.has(bare)) {
            // Unknown flag — skip its separate value too, so it is not mistaken for the URL.
            if (i + 1 < tokens.length && !tokens[i + 1].startsWith('-')) i++
          }
          break
      }
      continue
    }
    if (url === null) url = token
  }

  if (url === null) return null
  if (method === null) method = dataParts.length > 0 || formParts.length > 0 ? 'POST' : 'GET'

  if (userInfo !== null && !hasHeader('Authorization')) {
    const separator = userInfo.indexOf(':')
    const user = separator >= 0 ? userInfo.slice(0, separator) : userInfo
    const password = separator >= 0 ? userInfo.slice(separator + 1) : ''
    headers.push({ name: 'Authorization', value: `Basic ${base64(`${user}:${password}`)}` })
  }

  let body: string | null = null
  if (formParts.length > 0) {
    const boundary = `----PiWrightBoundary${Math.random().toString(36).slice(2, 10)}`
    const chunks = formParts.map((part) => {
      const eqIdx = part.indexOf('=')
      const name = eqIdx >= 0 ? part.slice(0, eqIdx) : part
      const value = eqIdx >= 0 ? part.slice(eqIdx + 1) : ''
      if (value.startsWith('@')) {
        const at = value.slice(1)
        const semi = at.indexOf(';')
        const file = semi >= 0 ? at.slice(0, semi) : at
        const filename = file.split('/').pop() ?? file
        return `--${boundary}\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\n\n< ${file}`
      }
      return `--${boundary}\nContent-Disposition: form-data; name="${name}"\n\n${value}`
    })
    chunks.push(`--${boundary}--`)
    body = chunks.join('\n')
    if (!hasHeader('Content-Type')) {
      headers.push({ name: 'Content-Type', value: `multipart/form-data; boundary=${boundary}` })
    }
  } else if (dataParts.length > 0) {
    const joined = dataParts.join('&')
    if (moveToQuery) {
      url = `${url}${url.includes('?') ? '&' : '?'}${joined}`
      method = method === null || method === 'POST' ? 'GET' : method
    } else {
      body = joined
      if (!hasHeader('Content-Type')) headers.push({ name: 'Content-Type', value: 'application/x-www-form-urlencoded' })
    }
  }

  return { method, url, headers, body }
}

export function curlToHttpText(input: string): string | null {
  const request = parseCurlCommand(input)
  if (request === null) return null
  const lines = [`### ${'Imported cURL'}`, `${request.method} ${request.url}`]
  for (const header of request.headers) lines.push(`${header.name}: ${header.value}`)
  if (request.body !== null) lines.push('', request.body)
  return `${lines.join('\n')}\n`
}
