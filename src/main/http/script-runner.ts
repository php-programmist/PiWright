/** Executor of {% %} response/pre-request handler scripts (JetBrains HTTP Client API subset):
 *  client (global/log/assert/test/exit/variables), response, request, crypto (hmac/hash),
 *  dynamic variables, sleep. Runs in a node:vm sandbox with a wall-clock timeout. */
import vm from 'node:vm'
import { createHmac, createHash, type Hmac, type Hash } from 'node:crypto'
import { resolveDynamic } from '../../shared/http/variables'

export interface ScriptTestResult {
  name: string
  passed: boolean
  error: string | null
}

export interface ScriptRunResult {
  logs: string[]
  tests: ScriptTestResult[]
  error: string | null
  exited: boolean
}

export interface HttpResponseView {
  body: unknown
  status: number
  statusText: string
  headers: { name: string; value: string }[]
  contentType: { mimeType: string; charset: string | null }
}

export interface HttpRequestView {
  method: string
  url: string
  headers: { name: string; value: string }[]
  body: string | null
}

export interface ScriptState {
  globals: Record<string, string>
  globalHeaders: Record<string, string>
  requestVars: Record<string, string>
}

export interface ScriptOptions {
  response: HttpResponseView | null
  request: HttpRequestView | null
  state: ScriptState
  /** Environment variables (merged env file values) for request.environment / client.variables. */
  envVars: Record<string, unknown>
  /** File-scope in-place variables. */
  fileVars: Record<string, string>
  timeoutMs?: number
}

class ScriptExit extends Error {}

function headerValue(headers: { name: string; value: string }[], name: string): string | null {
  const lower = name.toLowerCase()
  const found = headers.find((h) => h.name.toLowerCase() === lower)
  return found?.value ?? null
}

function headerValues(headers: { name: string; value: string }[], name: string): string[] {
  const lower = name.toLowerCase()
  return headers.filter((h) => h.name.toLowerCase() === lower).map((h) => h.value)
}

type DigestStage = { toHex(): string; toBase64(): string }
type UpdateStage = { updateWithText(text: string): UpdateStage; updateWithHex(hex: string): UpdateStage; digest(): DigestStage }
type SecretStage = { withTextSecret(secret: string): UpdateStage; withHexSecret(hex: string): UpdateStage }

function digestBuffer(buffer: Buffer): DigestStage {
  return {
    toHex: () => buffer.toString('hex'),
    toBase64: () => buffer.toString('base64')
  }
}

function updateHash(hash: Hmac | Hash): UpdateStage {
  const stage: UpdateStage = {
    updateWithText: (text) => {
      hash.update(text, 'utf8')
      return stage
    },
    updateWithHex: (hex) => {
      hash.update(Buffer.from(hex, 'hex'))
      return stage
    },
    digest: () => digestBuffer(hash.digest())
  }
  return stage
}

function withSecret(kind: 'hmac' | 'hash', algorithm: string): SecretStage | UpdateStage {
  if (kind === 'hash') {
    return updateHash(createHash(algorithm))
  }
  let hmac: Hmac | null = null
  const secretStage: SecretStage = {
    withTextSecret: (secret) => {
      hmac = createHmac(algorithm, Buffer.from(secret, 'utf8'))
      return updateHash(hmac)
    },
    withHexSecret: (hex) => {
      hmac = createHmac(algorithm, Buffer.from(hex, 'hex'))
      return updateHash(hmac)
    }
  }
  return secretStage
}

function buildCrypto(): Record<string, unknown> {
  const algorithms = ['sha1', 'sha256', 'sha512', 'md5']
  const cryptoApi: Record<string, unknown> = {}
  const hmac: Record<string, unknown> = {}
  for (const algorithm of algorithms) {
    hmac[algorithm] = () => withSecret('hmac', algorithm)
    cryptoApi[algorithm] = () => withSecret('hash', algorithm)
  }
  cryptoApi.hmac = hmac
  return cryptoApi
}

function buildResponse(view: HttpResponseView): Record<string, unknown> {
  return {
    body: view.body,
    status: view.status,
    statusText: view.statusText,
    headers: {
      valueOf: (name: string) => headerValue(view.headers, name),
      valuesOf: (name: string) => headerValues(view.headers, name)
    },
    contentType: view.contentType
  }
}

export async function runHttpScript(code: string, options: ScriptOptions): Promise<ScriptRunResult> {
  const { state, envVars, fileVars } = options
  const logs: string[] = []
  const tests: ScriptTestResult[] = []
  let exited = false

  const scopeGet = (map: Record<string, unknown>, name: string): string | undefined => {
    const value = map[name]
    return value === undefined || value === null ? undefined : String(value)
  }
  const client: Record<string, unknown> = {
    log: (...args: unknown[]) => {
      logs.push(args.map((a) => String(a)).join(' '))
    },
    assert: (condition: unknown, message?: string) => {
      if (!condition) throw new Error(message || 'Assertion failed')
    },
    test: (name: string, fn: () => void) => {
      try {
        fn()
        tests.push({ name, passed: true, error: null })
      } catch (err) {
        tests.push({ name, passed: false, error: err instanceof Error ? err.message : String(err) })
      }
    },
    exit: () => {
      throw new ScriptExit('exit')
    },
    variables: {
      environment: { get: (name: string) => scopeGet(envVars, name) },
      global: { get: (name: string) => scopeGet(state.globals, name) },
      file: { get: (name: string) => scopeGet(fileVars, name) },
      request: { get: (name: string) => scopeGet(state.requestVars, name) }
    },
    global: {
      set: (name: string, value: unknown) => {
        state.globals[name] = String(value)
      },
      get: (name: string) => state.globals[name],
      clear: (name: string) => {
        delete state.globals[name]
      },
      clearAll: () => {
        for (const key of Object.keys(state.globals)) delete state.globals[key]
      },
      isEmpty: () => Object.keys(state.globals).length === 0,
      headers: {
        set: (name: string, value: unknown) => {
          if (value === null) delete state.globalHeaders[name]
          else state.globalHeaders[name] = String(value)
        },
        clear: (name: string) => {
          delete state.globalHeaders[name]
        }
      }
    }
  }

  const request: Record<string, unknown> | null =
    options.request === null
      ? null
      : {
          method: options.request.method,
          url: () => options.request?.url ?? '',
          headers: {
            valueOf: (name: string) => headerValue(options.request?.headers ?? [], name)
          },
          body: {
            tryGetSubstituted: () => options.request?.body ?? ''
          },
          variables: {
            set: (name: string, value: unknown) => {
              state.requestVars[name] = String(value)
            },
            get: (name: string) => state.requestVars[name]
          },
          environment: {
            get: (name: string) => scopeGet(envVars, name)
          }
        }

  const sandbox: Record<string, unknown> = {
    client,
    request,
    response: options.response === null ? null : buildResponse(options.response),
    crypto: buildCrypto(),
    sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    setTimeout,
    clearTimeout,
    $uuid: resolveDynamic('$uuid'),
    $timestamp: resolveDynamic('$timestamp'),
    $isoTimestamp: resolveDynamic('$isoTimestamp'),
    $randomInt: resolveDynamic('$randomInt'),
    $random: {
      uuid: () => resolveDynamic('$random.uuid'),
      integer: (from: number, to: number) => Number(resolveDynamic(`$random.integer(${from},${to})`)),
      float: (from: number, to: number) => Number(resolveDynamic(`$random.float(${from},${to})`)),
      alphabetic: (length: number) => resolveDynamic(`$random.alphabetic(${length})`),
      alphanumeric: (length: number) => resolveDynamic(`$random.alphanumeric(${length})`),
      hexadecimal: (length: number) => resolveDynamic(`$random.hexadecimal(${length})`),
      email: () => resolveDynamic('$random.email')
    },
    $env: new Proxy(
      {},
      {
        get: (_target, name: string) => scopeGet(envVars, name)
      }
    )
  }

  const timeoutMs = options.timeoutMs ?? 30000
  let error: string | null = null
  try {
    const context = vm.createContext(sandbox)
    const script = new vm.Script(`(async () => {\n${code}\n})()`, { filename: 'http-handler.js' })
    const promise = script.runInContext(context, { timeout: 5000 }) as Promise<void>
    await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Script timed out after ${timeoutMs} ms`)), timeoutMs)
        if (typeof timer === 'object' && 'unref' in timer) (timer as { unref(): void }).unref()
      })
    ])
  } catch (err) {
    if (err instanceof ScriptExit) {
      exited = true
    } else {
      error = err instanceof Error ? err.message : String(err)
    }
  }
  return { logs, tests, error, exited }
}
