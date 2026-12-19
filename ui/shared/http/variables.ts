/** Variable resolution for HTTP requests: {{name}} substitution with scope lookup,
 *  built-in dynamic variables ({{$uuid}}, {{$timestamp}}, {{$random.*}}) and
 *  {{$auth.token("id")}} parsing. */

export type VarLookup = (name: string) => string | undefined

const VAR_RE = /\{\{([^{}]+)\}\}/g
const AUTH_TOKEN_RE = /^\$auth\.token\(\s*"([^"]+)"\s*\)$/

/** Returns auth config id for `{{$auth.token("id")}}`, otherwise null. */
export function parseAuthTokenVar(name: string): string | null {
  const match = AUTH_TOKEN_RE.exec(name.trim())
  return match === null ? null : match[1]
}

function randomInt(from: number, to: number): number {
  return from + Math.floor(Math.random() * Math.max(0, to - from))
}

function randomFloat(from: number, to: number): number {
  return from + Math.random() * Math.max(0, to - from)
}

function randomString(length: number, alphabet: string): string {
  let out = ''
  for (let i = 0; i < length; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)]
  return out
}

function randomEmail(): string {
  const names = ['jane', 'john', 'alex', 'maria', 'ivan', 'olga']
  const domains = ['example.com', 'test.org', 'mail.net']
  return `${names[Math.floor(Math.random() * names.length)]}.${randomString(6, 'abcdefghijklmnopqrstuvwxyz')}@${
    domains[Math.floor(Math.random() * domains.length)]
  }`
}

function parseArgs(arg: string): number[] {
  return arg
    .split(',')
    .map((p) => Number(p.trim()))
    .map((n) => (Number.isFinite(n) ? n : 0))
}

/** Built-in dynamic variables (reserved $-names). Unknown → undefined. */
export function resolveDynamic(name: string): string | undefined {
  const trimmed = name.trim()
  const paren = trimmed.indexOf('(')
  const base = paren >= 0 ? trimmed.slice(0, paren) : trimmed
  const args = paren >= 0 ? parseArgs(trimmed.slice(paren + 1, trimmed.lastIndexOf(')'))) : []
  switch (base) {
    case '$uuid':
    case '$random.uuid':
      return typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
            const r = (Math.random() * 16) | 0
            return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16)
          })
    case '$timestamp':
      return String(Math.floor(Date.now() / 1000))
    case '$isoTimestamp':
      return new Date().toISOString()
    case '$randomInt':
      return String(randomInt(0, 1000))
    case '$random.integer':
      return String(randomInt(args[0] ?? 0, args[1] ?? 1000))
    case '$random.float':
      return String(randomFloat(args[0] ?? 0, args[1] ?? 1000))
    case '$random.alphabetic':
      return randomString(Math.max(1, args[0] ?? 8), 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz')
    case '$random.alphanumeric':
      return randomString(
        Math.max(1, args[0] ?? 8),
        'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_'
      )
    case '$random.hexadecimal':
      return randomString(Math.max(1, args[0] ?? 8), '0123456789abcdef')
    case '$random.email':
      return randomEmail()
    default:
      return undefined
  }
}

/** Lookup in a flat/nested env object: dotted names walk nested JSON values,
 *  flat key wins if present. Non-string values are stringified. */
export function lookupEnvVar(env: Record<string, unknown>, name: string): string | undefined {
  const flat = env[name]
  if (flat !== undefined && (typeof flat === 'string' || typeof flat === 'number' || typeof flat === 'boolean')) {
    return String(flat)
  }
  let node: unknown = env
  for (const part of name.split('.')) {
    if (node === null || typeof node !== 'object') return undefined
    node = (node as Record<string, unknown>)[part]
  }
  if (node === undefined || node === null) return undefined
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') return String(node)
  return undefined
}

export interface ResolvedVars {
  text: string
  unresolved: string[]
}

/** Replace {{name}} via lookup (dynamic $-vars first, then scopes). Unknown vars stay as-is. */
export function resolveVars(text: string, lookup: VarLookup): ResolvedVars {
  const unresolved: string[] = []
  const resolved = text.replace(VAR_RE, (_all, raw: string) => {
    const name = raw.trim()
    const dynamic = resolveDynamic(name)
    if (dynamic !== undefined) return dynamic
    const value = lookup(name)
    if (value === undefined) {
      if (!unresolved.includes(name)) unresolved.push(name)
      return _all
    }
    return value
  })
  return { text: resolved, unresolved }
}

export interface VarScope {
  readonly kind: 'environment' | 'global' | 'file' | 'request' | 'auth'
  get(name: string): string | undefined
}

/** Compose scopes by JetBrains priority: environment → global → file → per-request.
 *  Dynamic $-variables resolve first; unknown $-names (e.g. {{$auth.token}}) fall through
 *  to the auth scope. */
export function composeLookup(scopes: VarScope[]): VarLookup {
  return (name: string): string | undefined => {
    if (name.startsWith('$')) {
      const dynamic = resolveDynamic(name)
      if (dynamic !== undefined) return dynamic
    }
    for (const scope of scopes) {
      const value = scope.get(name)
      if (value !== undefined) return value
    }
    return undefined
  }
}

export function mapScope(kind: VarScope['kind'], map: Record<string, string>): VarScope {
  return { kind, get: (name) => map[name] }
}

export function envScope(env: Record<string, unknown>): VarScope {
  return { kind: 'environment', get: (name) => lookupEnvVar(env, name) }
}
