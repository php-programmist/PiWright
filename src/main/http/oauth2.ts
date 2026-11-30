/** OAuth2 token acquisition for {{$auth.token("id")}} (JetBrains "Security.Auth" config in
 *  environment files). Grants: password, client credentials, authorization code (local
 *  loopback listener + system browser), refresh token. */
import { createServer, type ServerResponse } from 'node:http'
export interface OAuth2Config {
  grantType: 'password' | 'client_credentials' | 'authorization_code' | 'unsupported'
  rawGrantType: string
  tokenUrl: string | null
  authUrl: string | null
  redirectUrl: string | null
  clientId: string | null
  clientSecret: string | null
  /** 'basic' (default) | 'in body' | 'none' */
  clientCredentialsMode: string
  scope: string | null
  username: string | null
  password: string | null
}

export interface AuthToken {
  accessToken: string
  refreshToken: string | null
  expiresAt: number | null
}

const GRANT_MAP: Record<string, OAuth2Config['grantType']> = {
  password: 'password',
  'client credentials': 'client_credentials',
  'authorization code': 'authorization_code'
}

export function parseAuthConfig(raw: Record<string, unknown>): OAuth2Config {
  const normalized: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string' || typeof value === 'number') {
      normalized[key.toLowerCase().replace(/\s+/g, '')] = String(value)
    }
  }
  const rawGrant = normalized['granttype'] ?? ''
  const grantType = GRANT_MAP[rawGrant.toLowerCase()] ?? 'unsupported'
  return {
    grantType,
    rawGrantType: rawGrant,
    tokenUrl: normalized['tokenurl'] ?? null,
    authUrl: normalized['authurl'] ?? null,
    redirectUrl: normalized['redirecturl'] ?? null,
    clientId: normalized['clientid'] ?? null,
    clientSecret: normalized['clientsecret'] ?? null,
    clientCredentialsMode: normalized['clientcredentials'] ?? 'basic',
    scope: normalized['scope'] ?? null,
    username: normalized['username'] ?? null,
    password: normalized['password'] ?? null
  }
}

/** Finds Security.Auth[authId] in a merged environment object. */
export function findAuthConfig(env: Record<string, unknown>, authId: string): Record<string, unknown> | null {
  const security = env['Security']
  if (security === null || typeof security !== 'object') return null
  const auth = (security as Record<string, unknown>)['Auth']
  if (auth === null || typeof auth !== 'object') return null
  const config = (auth as Record<string, unknown>)[authId]
  return config !== null && typeof config === 'object' ? (config as Record<string, unknown>) : null
}

function tokenRequestBody(config: OAuth2Config, extra: Record<string, string>): URLSearchParams {
  const body = new URLSearchParams(extra)
  if (config.scope !== null) body.set('scope', config.scope)
  const mode = config.clientCredentialsMode.toLowerCase()
  if (mode === 'in body') {
    if (config.clientId !== null) body.set('client_id', config.clientId)
    if (config.clientSecret !== null) body.set('client_secret', config.clientSecret)
  }
  return body
}

function tokenRequestHeaders(config: OAuth2Config): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' }
  const mode = config.clientCredentialsMode.toLowerCase()
  if (mode === 'basic' && config.clientId !== null) {
    const secret = config.clientSecret ?? ''
    headers['Authorization'] = `Basic ${Buffer.from(`${config.clientId}:${secret}`, 'utf8').toString('base64')}`
  }
  return headers
}

async function postTokenRequest(config: OAuth2Config, extra: Record<string, string>): Promise<AuthToken> {
  if (config.tokenUrl === null) throw new Error('OAuth2: "Token URL" is not configured')
  const response = await fetch(config.tokenUrl, {
    method: 'POST',
    headers: tokenRequestHeaders(config),
    body: tokenRequestBody(config, extra).toString()
  })
  const text = await response.text()
  let json: Record<string, unknown> = {}
  try {
    json = JSON.parse(text) as Record<string, unknown>
  } catch {
    throw new Error(`OAuth2: token endpoint returned non-JSON response (${response.status}): ${text.slice(0, 200)}`)
  }
  if (!response.ok || typeof json['access_token'] !== 'string') {
    const description = typeof json['error_description'] === 'string' ? json['error_description'] : text.slice(0, 200)
    throw new Error(`OAuth2: token request failed (${response.status}): ${description}`)
  }
  const expiresIn = typeof json['expires_in'] === 'number' ? json['expires_in'] : null
  return {
    accessToken: json['access_token'],
    refreshToken: typeof json['refresh_token'] === 'string' ? json['refresh_token'] : null,
    expiresAt: expiresIn !== null ? Date.now() + expiresIn * 1000 - 60000 : null
  }
}

function respond(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' })
  res.end(`<!doctype html><meta charset="utf-8"><body style="font-family:sans-serif;padding:2rem"><h2>${text}</h2></body>`)
}

async function authorizationCodeGrant(
  config: OAuth2Config,
  openExternal: (url: string) => Promise<void>
): Promise<AuthToken> {
  if (config.authUrl === null) throw new Error('OAuth2: "Auth URL" is not configured')
  if (config.clientId === null) throw new Error('OAuth2: "Client ID" is not configured')
  let redirectUri = config.redirectUrl
  if (redirectUri !== null && !/^https?:\/\/(127\.0\.0\.1|localhost)/i.test(redirectUri)) redirectUri = null

  let codeResolve: ((code: string) => void) | null = null
  let codeReject: ((err: Error) => void) | null = null
  const codePromise = new Promise<string>((resolve, reject) => {
    codeResolve = resolve
    codeReject = reject
  })
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const code = url.searchParams.get('code')
    const error = url.searchParams.get('error')
    if (error !== null) {
      respond(res, 400, `Authorization failed: ${error}`)
      codeReject?.(new Error(`OAuth2: authorization failed: ${error}`))
      return
    }
    if (code === null) {
      respond(res, 400, 'Missing authorization code')
      return
    }
    respond(res, 200, 'Authorization complete. You can close this tab.')
    codeResolve?.(code)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('OAuth2: failed to start local callback server')
  }
  if (redirectUri === null) redirectUri = `http://127.0.0.1:${address.port}/callback`
  const authUrl = new URL(config.authUrl)
  authUrl.searchParams.set('response_type', 'code')
  authUrl.searchParams.set('client_id', config.clientId)
  authUrl.searchParams.set('redirect_uri', redirectUri)
  if (config.scope !== null) authUrl.searchParams.set('scope', config.scope)
  await openExternal(authUrl.toString())
  try {
    const code = await codePromise
    return await postTokenRequest(config, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri
    })
  } finally {
    server.close()
  }
}

export async function requestAuthToken(
  config: OAuth2Config,
  openExternal: (url: string) => Promise<void>
): Promise<AuthToken> {
  switch (config.grantType) {
    case 'password':
      if (config.username === null) throw new Error('OAuth2: "Username" is not configured')
      return postTokenRequest(config, {
        grant_type: 'password',
        username: config.username,
        password: config.password ?? ''
      })
    case 'client_credentials':
      return postTokenRequest(config, { grant_type: 'client_credentials' })
    case 'authorization_code':
      return authorizationCodeGrant(config, openExternal)
    default:
      throw new Error(`OAuth2: unsupported grant type "${config.rawGrantType}"`)
  }
}

export async function refreshAuthToken(config: OAuth2Config, refreshToken: string): Promise<AuthToken> {
  return postTokenRequest(config, { grant_type: 'refresh_token', refresh_token: refreshToken })
}
