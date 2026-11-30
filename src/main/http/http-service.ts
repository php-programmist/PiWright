/** HTTP Client service: runs requests from .http files (JetBrains format), resolves
 *  variables (environment files http-client.env.json / .private.env.json, in-place,
 *  per-request, globals, dynamic, OAuth2), executes handler scripts, keeps per-project
 *  globals/auth-tokens in memory and request history in .piwright/http-history.json. */
import { randomUUID } from 'node:crypto'
import type { Settings, ProjectEntry } from '../../shared/ipc-contracts'
import {
  parseHttpFile,
  requestDisplayName,
  type HttpParsedFile,
  type HttpParsedRequest
} from '../../shared/http/http-file'
import {
  composeLookup,
  envScope,
  mapScope,
  parseAuthTokenVar,
  resolveVars,
  type VarScope
} from '../../shared/http/variables'
import { getProjectFs, type ProjectFs } from '../fs/project-fs'
import { resolveWithinRootHost, resolveWithinRootPosix } from '../files/file-service'
import { projectKeyOf } from '../settings/project-settings'
import { runHttpScript, type HttpRequestView, type HttpResponseView, type ScriptState } from './script-runner'
import { findAuthConfig, parseAuthConfig, refreshAuthToken, requestAuthToken, type AuthToken } from './oauth2'

export interface HttpEnvsResult {
  ok: boolean
  error: string | null
  envs: string[]
  hasPublic: boolean
  hasPrivate: boolean
}

export interface HttpRunInput {
  file: string
  content: string | null
  requestIndex: number
  env: string | null
}

export interface HttpTestResult {
  name: string
  passed: boolean
  error: string | null
}

export interface HttpRunResult {
  ok: boolean
  error: string | null
  requestName: string
  method: string
  url: string
  status: number | null
  statusText: string
  durationMs: number
  headers: { name: string; value: string }[]
  body: string
  bodyTruncated: boolean
  contentType: string
  requestBody: string | null
  logs: string[]
  tests: HttpTestResult[]
  scriptError: string | null
  unresolved: string[]
}

export interface HttpHistoryEntry {
  id: string
  at: number
  file: string
  requestIndex: number
  requestName: string
  method: string
  url: string
  env: string | null
  status: number | null
  durationMs: number
  error: string | null
}

export interface HttpHistoryResult {
  ok: boolean
  error: string | null
  entries: HttpHistoryEntry[]
}

const HISTORY_LIMIT = 50
const DEFAULT_TIMEOUT_MS = 60000
const MAX_STORED_BODY = 16 * 1024

interface ProjectState {
  globals: Record<string, string>
  globalHeaders: Record<string, string>
  authTokens: Map<string, AuthToken>
}

const PUBLIC_ENV_FILE = 'http-client.env.json'
const PRIVATE_ENV_FILE = 'http-client.private.env.json'

function timeoutTagMs(arg: string | null): number | null {
  if (arg === null) return null
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m)?$/.exec(arg.trim())
  if (match === null) return null
  const value = Number(match[1])
  switch (match[2]) {
    case 'ms':
      return value
    case 'm':
      return value * 60000
    default:
      return value * 1000
  }
}

export class HttpService {
  private states = new Map<string, ProjectState>()

  constructor(
    private readonly getSettings: () => Settings,
    private readonly openExternal: (url: string) => Promise<void>
  ) {}

  private state(project: ProjectEntry): ProjectState {
    const key = projectKeyOf(project)
    let state = this.states.get(key)
    if (state === undefined) {
      state = { globals: {}, globalHeaders: {}, authTokens: new Map() }
      this.states.set(key, state)
    }
    return state
  }

  private fs(project: ProjectEntry): ProjectFs {
    return getProjectFs(project, this.getSettings())
  }

  /** relPath ('a/b.json') → путь в ФС бэкенда; null — выход за корень проекта. */
  private resolvePath(project: ProjectEntry, relPath: string): string | null {
    return project.kind === 'ssh'
      ? resolveWithinRootPosix(project.dir, relPath)
      : resolveWithinRootHost(project.dir, relPath)
  }

  private requirePath(project: ProjectEntry, relPath: string): string {
    const resolved = this.resolvePath(project, relPath)
    if (resolved === null) throw new Error(`Path escapes project root: ${relPath}`)
    return resolved
  }

  /** Каталог файла и его родители до корня проекта ('' последним): ближайший env-файл
   *  перекрывает родительский (как «For File» в PHPStorm). */
  private envDirs(file: string): string[] {
    const dir = fsDirname(file)
    const dirs: string[] = []
    let current = dir === '' || dir === '.' ? '' : dir
    while (true) {
      dirs.push(current)
      if (current === '') break
      const parent = fsDirname(current)
      current = parent === current || parent === '' || parent === '.' ? '' : parent
    }
    return dirs
  }

  private async readEnvFiles(project: ProjectEntry, file: string): Promise<{
    layers: { publicData: Record<string, unknown> | null; privateData: Record<string, unknown> | null }[]
    error: string | null
  }> {
    const fs = this.fs(project)
    const read = async (path: string): Promise<Record<string, unknown> | null | 'error'> => {
      try {
        const text = await fs.readText(this.requirePath(project, path))
        const parsed: unknown = JSON.parse(text)
        return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code
        if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return null
        return 'error'
      }
    }
    const layers: { publicData: Record<string, unknown> | null; privateData: Record<string, unknown> | null }[] = []
    for (const dir of this.envDirs(file)) {
      const prefix = dir === '' ? '' : `${dir}/`
      const publicData = await read(`${prefix}${PUBLIC_ENV_FILE}`)
      const privateData = await read(`${prefix}${PRIVATE_ENV_FILE}`)
      if (publicData === 'error' || privateData === 'error') {
        return { layers: [], error: 'Invalid environment file (JSON parse error)' }
      }
      layers.push({ publicData, privateData })
    }
    return { layers, error: null }
  }

  async listEnvs(project: ProjectEntry, file: string): Promise<HttpEnvsResult> {
    try {
      const { layers, error } = await this.readEnvFiles(project, file)
      if (error !== null) return { ok: false, error, envs: [], hasPublic: false, hasPrivate: false }
      const names = new Set<string>()
      let hasPublic = false
      let hasPrivate = false
      for (const layer of layers) {
        if (layer.publicData !== null) {
          hasPublic = true
          for (const key of Object.keys(layer.publicData)) names.add(key)
        }
        if (layer.privateData !== null) {
          hasPrivate = true
          for (const key of Object.keys(layer.privateData)) names.add(key)
        }
      }
      return { ok: true, error: null, envs: [...names].sort(), hasPublic, hasPrivate }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), envs: [], hasPublic: false, hasPrivate: false }
    }
  }

  async ensureEnvFile(project: ProjectEntry, kind: 'public' | 'private', file: string): Promise<{ ok: boolean; error: string | null; path: string }> {
    const dir = fsDirname(file)
    const prefix = dir === '' || dir === '.' ? '' : `${dir}/`
    const path = `${prefix}${kind === 'public' ? PUBLIC_ENV_FILE : PRIVATE_ENV_FILE}`
    try {
      const fs = this.fs(project)
      const abs = this.requirePath(project, path)
      try {
        await fs.readText(abs)
        return { ok: true, error: null, path }
      } catch {
        await fs.mkdir(fs.dirname(abs), { recursive: true })
        await fs.writeFile(abs, '{\n}\n')
        return { ok: true, error: null, path }
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), path }
    }
  }

  private mergedEnv(
    layers: { publicData: Record<string, unknown> | null; privateData: Record<string, unknown> | null }[],
    envName: string | null
  ): Record<string, unknown> {
    if (envName === null || envName.length === 0) return {}
    const merged: Record<string, unknown> = {}
    // От дальнего каталога к ближнему: ближний слой перекрывает ключи.
    for (let i = layers.length - 1; i >= 0; i--) {
      const { publicData, privateData } = layers[i]
      const publicEnv = publicData?.[envName]
      const privateEnv = privateData?.[envName]
      if (publicEnv !== null && typeof publicEnv === 'object') Object.assign(merged, publicEnv)
      if (privateEnv !== null && typeof privateEnv === 'object') Object.assign(merged, privateEnv)
    }
    return merged
  }

  private async acquireToken(
    project: ProjectEntry,
    env: Record<string, unknown>,
    authId: string
  ): Promise<string> {
    const state = this.state(project)
    const raw = findAuthConfig(env, authId)
    if (raw === null) throw new Error(`OAuth2: auth config "${authId}" not found in environment`)
    // Config values may reference environment variables ({{clientId}} etc.).
    const lookup = composeLookup([envScope(env)])
    const resolved: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === 'string') {
        resolved[key] = resolveVars(value, lookup).text
      } else {
        resolved[key] = value
      }
    }
    const resolvedConfig = parseAuthConfig(resolved)
    const cached = state.authTokens.get(authId)
    if (cached !== undefined && (cached.expiresAt === null || cached.expiresAt > Date.now())) {
      return cached.accessToken
    }
    if (cached !== undefined && cached.refreshToken !== null && resolvedConfig.grantType !== 'unsupported') {
      try {
        const refreshed = await refreshAuthToken(resolvedConfig, cached.refreshToken)
        state.authTokens.set(authId, refreshed)
        return refreshed.accessToken
      } catch {
        // Refresh failed — fall through to a full grant.
      }
    }
    const token = await requestAuthToken(resolvedConfig, this.openExternal)
    state.authTokens.set(authId, token)
    return token.accessToken
  }

  private async prepareAuthTokens(
    project: ProjectEntry,
    env: Record<string, unknown>,
    rawText: string
  ): Promise<{ scope: VarScope; errors: string[] }> {
    const ids = new Set<string>()
    for (const match of rawText.matchAll(/\{\{([^{}]+)\}\}/g)) {
      const authId = parseAuthTokenVar(match[1])
      if (authId !== null) ids.add(authId)
    }
    const tokens: Record<string, string> = {}
    const errors: string[] = []
    for (const authId of ids) {
      try {
        tokens[`$auth.token("${authId}")`] = await this.acquireToken(project, env, authId)
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err))
      }
    }
    return {
      scope: {
        kind: 'auth',
        get: (name) => {
          const authId = parseAuthTokenVar(name)
          if (authId === null) return undefined
          return tokens[`$auth.token("${authId}")`]
        }
      },
      errors
    }
  }

  private basicAuthValue(value: string): string {
    // `Basic user password` (space-separated, per JetBrains syntax) → base64 credentials.
    const match = /^Basic\s+([^\s:]+)\s+([^\s]+)\s*$/.exec(value)
    if (match === null) return value
    return `Basic ${Buffer.from(`${match[1]}:${match[2]}`, 'utf8').toString('base64')}`
  }

  private async requestBodyText(
    project: ProjectEntry,
    request: HttpParsedRequest,
    lookup: ReturnType<typeof composeLookup>
  ): Promise<{ text: string | null; unresolved: string[]; error: string | null }> {
    if (request.body === null) return { text: null, unresolved: [], error: null }
    if (request.body.kind === 'file') {
      try {
        const relative = request.body.value.replace(/^\.\//, '')
        const content = await this.fs(project).readText(this.requirePath(project, relative))
        const resolved = resolveVars(content, lookup)
        return { text: resolved.text, unresolved: resolved.unresolved, error: null }
      } catch (err) {
        return { text: null, unresolved: [], error: `Body file ${request.body.value}: ${err instanceof Error ? err.message : String(err)}` }
      }
    }
    const resolved = resolveVars(request.body.value, lookup)
    return { text: resolved.text, unresolved: resolved.unresolved, error: null }
  }

  async run(project: ProjectEntry, input: HttpRunInput): Promise<HttpRunResult> {
    const started = Date.now()
    const base: HttpRunResult = {
      ok: false,
      error: null,
      requestName: '',
      method: '',
      url: '',
      status: null,
      statusText: '',
      durationMs: 0,
      headers: [],
      body: '',
      bodyTruncated: false,
      contentType: '',
      requestBody: null,
      logs: [],
      tests: [],
      scriptError: null,
      unresolved: []
    }
    const unresolved: string[] = []
    try {
      const content = input.content ?? (await this.fs(project).readText(this.requirePath(project, input.file)))
      const parsed: HttpParsedFile = parseHttpFile(content)
      const request: HttpParsedRequest | undefined = parsed.requests[input.requestIndex]
      if (request === undefined || request.requestLine === 0) {
        return { ...base, error: `Request #${input.requestIndex + 1} not found in ${input.file}` }
      }
      const name = requestDisplayName(request)
      const { layers, error: envError } = await this.readEnvFiles(project, input.file)
      if (envError !== null) return { ...base, requestName: name, error: envError }
      const env = this.mergedEnv(layers, input.env)
      const state = this.state(project)

      const fileVars: Record<string, string> = {}
      for (const variable of parsed.variables) fileVars[variable.name] = variable.value
      const scriptState: ScriptState = { globals: state.globals, globalHeaders: state.globalHeaders, requestVars: {} }

      const baseScopes: VarScope[] = [envScope(env), mapScope('global', state.globals), mapScope('file', fileVars)]
      const baseLookup = composeLookup(baseScopes)

      let preScriptLogs: string[] = []
      if (request.preScript !== null) {
        const requestView: HttpRequestView = {
          method: request.method,
          url: request.url,
          headers: request.headers.map((h) => ({ name: h.name, value: h.value })),
          body: request.body?.kind === 'text' ? resolveVars(request.body.value, baseLookup).text : null
        }
        const pre = await runHttpScript(request.preScript.code, {
          response: null,
          request: requestView,
          state: scriptState,
          envVars: env,
          fileVars
        })
        preScriptLogs = pre.logs
        if (pre.error !== null) {
          return { ...base, requestName: name, logs: pre.logs, scriptError: `Pre-request script: ${pre.error}` }
        }
      }

      const scopes: VarScope[] = [
        envScope(env),
        mapScope('global', state.globals),
        mapScope('file', fileVars),
        mapScope('request', scriptState.requestVars)
      ]
      const rawText = [
        request.url,
        ...request.headers.map((h) => `${h.name}: ${h.value}`),
        request.body?.kind === 'text' ? request.body.value : ''
      ].join('\n')
      const auth = await this.prepareAuthTokens(project, env, rawText)
      unresolved.push(...auth.errors)
      scopes.push(auth.scope)

      const lookup = composeLookup(scopes)
      const urlResolved = resolveVars(request.url, lookup)
      unresolved.push(...urlResolved.unresolved)
      const headers: { name: string; value: string }[] = []
      const globalHeaderNames = new Set<string>()
      for (const [headerName, headerValue] of Object.entries(state.globalHeaders)) {
        headers.push({ name: headerName, value: headerValue })
        globalHeaderNames.add(headerName.toLowerCase())
      }
      for (const header of request.headers) {
        const resolved = resolveVars(header.value, lookup)
        unresolved.push(...resolved.unresolved)
        const existing = headers.findIndex((h) => h.name.toLowerCase() === header.name.toLowerCase())
        const value = header.name.toLowerCase() === 'authorization' ? this.basicAuthValue(resolved.text) : resolved.text
        if (existing >= 0) headers[existing] = { name: header.name, value }
        else headers.push({ name: header.name, value })
      }
      const bodyResolved = await this.requestBodyText(project, request, lookup)
      unresolved.push(...bodyResolved.unresolved)
      if (bodyResolved.error !== null) {
        return { ...base, requestName: name, error: bodyResolved.error }
      }

      const noRedirect = request.tags.some((t) => t.name === 'no-redirect')
      const timeoutMs = timeoutTagMs(request.tags.find((t) => t.name === 'timeout')?.arg ?? null) ?? DEFAULT_TIMEOUT_MS
      const controller = new AbortController()
      const abortTimer = setTimeout(() => controller.abort(new Error(`Timed out after ${Math.round(timeoutMs / 1000)} s`)), timeoutMs)

      let response: Response
      try {
        response = await fetch(urlResolved.text, {
          method: request.method,
          headers: Object.fromEntries(headers.map((h) => [h.name, h.value])),
          body: request.method === 'GET' || request.method === 'HEAD' ? undefined : (bodyResolved.text ?? undefined),
          redirect: noRedirect ? 'manual' : 'follow',
          signal: controller.signal
        })
      } catch (err) {
        clearTimeout(abortTimer)
        if (controller.signal.aborted) return { ...base, requestName: name, error: 'Request timed out' }
        throw err
      }
      clearTimeout(abortTimer)
      const rawBody = await response.text()
      const contentTypeHeader = response.headers.get('content-type') ?? ''
      const [mimeType, ...params] = contentTypeHeader.split(';')
      const charsetParam = params.map((p) => p.trim()).find((p) => p.startsWith('charset='))
      const responseHeaders: { name: string; value: string }[] = []
      response.headers.forEach((value, headerName) => {
        responseHeaders.push({ name: headerName, value })
      })
      const responseView: HttpResponseView = {
        body: mimeType.trim().includes('json') ? tryParseJson(rawBody) : rawBody,
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders,
        contentType: { mimeType: mimeType.trim(), charset: charsetParam ? charsetParam.slice('charset='.length) : null }
      }

      let postLogs: string[] = []
      let tests: HttpTestResult[] = []
      let scriptError: string | null = null
      if (request.postScript !== null) {
        const post = await runHttpScript(request.postScript.code, {
          response: responseView,
          request: null,
          state: scriptState,
          envVars: env,
          fileVars,
          timeoutMs: 30000
        })
        postLogs = post.logs
        tests = post.tests
        if (post.error !== null) scriptError = post.error
      }

      await this.writeRedirect(project, request, rawBody)

      const durationMs = Date.now() - started
      const truncated = rawBody.length > MAX_STORED_BODY
      const result: HttpRunResult = {
        ok: true,
        error: null,
        requestName: name,
        method: request.method,
        url: urlResolved.text,
        status: response.status,
        statusText: response.statusText,
        durationMs,
        headers: responseHeaders,
        body: truncated ? rawBody.slice(0, MAX_STORED_BODY) : rawBody,
        bodyTruncated: truncated,
        contentType: contentTypeHeader,
        requestBody: bodyResolved.text,
        logs: [...preScriptLogs, ...postLogs],
        tests,
        scriptError,
        unresolved: [...new Set(unresolved)]
      }
      if (!request.tags.some((t) => t.name === 'no-log')) {
        await this.appendHistory(project, {
          id: randomUUID(),
          at: Date.now(),
          file: input.file,
          requestIndex: input.requestIndex,
          requestName: name,
          method: request.method,
          url: urlResolved.text,
          env: input.env,
          status: response.status,
          durationMs,
          error: null
        })
      }
      return result
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (err instanceof Error && err.name === 'AbortError') {
        return { ...base, unresolved: [...new Set(unresolved)], error: 'Request timed out' }
      }
      return { ...base, unresolved: [...new Set(unresolved)], error: message }
    }
  }

  private async writeRedirect(project: ProjectEntry, request: HttpParsedRequest, body: string): Promise<void> {
    const redirect = request.redirect
    if (redirect === null) return
    const fs = this.fs(project)
    const path = redirect.path.replace(/^\.\/+/, '')
    if (redirect.mode === 'append-new') {
      const dot = path.lastIndexOf('.')
      const stem = dot > 0 ? path.slice(0, dot) : path
      const ext = dot > 0 ? path.slice(dot) : ''
      for (let i = 1; i < 1000; i++) {
        const candidate = `${stem}-${i}${ext}`
        try {
          await fs.readText(candidate)
        } catch {
          await fs.mkdir(fs.dirname(this.requirePath(project, candidate)), { recursive: true })
          await fs.writeFile(this.requirePath(project, candidate), body)
          return
        }
      }
      return
    }
    const abs = this.requirePath(project, path)
    await fs.mkdir(fs.dirname(abs), { recursive: true })
    await fs.writeFile(abs, body)
  }

  private historyPath(): string {
    return '.piwright/http-history.json'
  }

  private async appendHistory(project: ProjectEntry, entry: HttpHistoryEntry): Promise<void> {
    try {
      const fs = this.fs(project)
      const entries = await this.readHistory(project)
      entries.unshift(entry)
      const trimmed = entries.slice(0, HISTORY_LIMIT)
      const abs = this.requirePath(project, this.historyPath())
      await fs.mkdir(fs.dirname(abs), { recursive: true })
      await fs.writeFile(abs, JSON.stringify(trimmed, null, 2))
    } catch {
      // History is best-effort.
    }
  }

  private async readHistory(project: ProjectEntry): Promise<HttpHistoryEntry[]> {
    try {
      const text = await this.fs(project).readText(this.requirePath(project, this.historyPath()))
      const parsed: unknown = JSON.parse(text)
      return Array.isArray(parsed) ? (parsed as HttpHistoryEntry[]) : []
    } catch {
      return []
    }
  }

  async history(project: ProjectEntry): Promise<HttpHistoryResult> {
    try {
      return { ok: true, error: null, entries: await this.readHistory(project) }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), entries: [] }
    }
  }

  async clearHistory(project: ProjectEntry): Promise<{ ok: boolean; error: string | null }> {
    try {
      const fs = this.fs(project)
      const abs = this.requirePath(project, this.historyPath())
      await fs.mkdir(fs.dirname(abs), { recursive: true })
      await fs.writeFile(abs, '[]')
      return { ok: true, error: null }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

/** dirname для project-relative путей со слэшами вперёд: 'a/b.http' → 'a', 'b.http' → '.'. */
function fsDirname(file: string): string {
  const idx = file.lastIndexOf('/')
  return idx <= 0 ? '.' : file.slice(0, idx)
}
