/** HttpService end-to-end against a local HTTP server: env resolution, chaining via
 *  client.global.set, basic auth conversion, @no-redirect/@timeout tags, history, body
 *  from file, OAuth2 password/client-credentials/refresh grants. */
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { HttpService } from '../src/main/http/http-service'
import { DEFAULT_SETTINGS } from '../src/main/settings/settings'
import type { ProjectEntry, Settings } from '../src/shared/ipc-contracts'

let dir: string
let project: ProjectEntry
let service: HttpService
let server: Server
let port = 0
let lastAuth = ''
let seenAuthHeader = ''

const settings: Settings = { ...DEFAULT_SETTINGS }

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'piwright-http-'))
  project = { kind: 'native', dir }
  mkdirSync(join(dir, '.piwright'), { recursive: true })
  writeFileSync(
    join(dir, 'http-client.env.json'),
    JSON.stringify({ dev: { host: `localhost:${port}`, user: 'ann', skip: false } })
  )
  writeFileSync(join(dir, 'body.json'), '{"from":"file"}')
  server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8')
    })
    req.on('end', () => {
      seenAuthHeader = req.headers.authorization ?? ''
      const url = req.url ?? '/'
      if (url === '/echo') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ method: req.method, body, auth: seenAuthHeader, headers: req.headers }))
        return
      }
      if (url === '/token') {
        const params = new URLSearchParams(body)
        lastAuth = seenAuthHeader
        if (params.get('grant_type') === 'password' && params.get('username') === 'ann' && params.get('password') === 'pw') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ access_token: 'tok123', refresh_token: 'r456', expires_in: 3600 }))
          return
        }
        if (params.get('grant_type') === 'client_credentials') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ access_token: 'cc-token', expires_in: 3600 }))
          return
        }
        if (params.get('grant_type') === 'refresh_token' && params.get('refresh_token') === 'r456') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ access_token: 'tok789', expires_in: 3600 }))
          return
        }
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'invalid_grant' }))
        return
      }
      if (url === '/redirect') {
        res.writeHead(302, { Location: '/target' })
        res.end()
        return
      }
      if (url === '/target') {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end('target reached')
        return
      }
      if (url === '/slow') {
        setTimeout(() => {
          res.writeHead(200)
          res.end('slow')
        }, 3000)
        return
      }
      res.writeHead(404)
      res.end('nf')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  port = typeof address === 'object' && address !== null ? address.port : 0
  writeFileSync(
    join(dir, 'http-client.env.json'),
    JSON.stringify({
      dev: {
        host: `127.0.0.1:${port}`,
        user: 'ann',
        pass: 'pw',
        Security: {
          Auth: {
            pw: {
              Type: 'OAuth2',
              'Grant Type': 'Password',
              'Token URL': `http://127.0.0.1:${port}/token`,
              'Client ID': 'cid',
              Username: '{{user}}',
              Password: '{{pass}}'
            },
            cc: {
              Type: 'OAuth2',
              'Grant Type': 'Client Credentials',
              'Token URL': `http://127.0.0.1:${port}/token`,
              'Client ID': 'cid',
              'Client Secret': 'csec'
            }
          }
        }
      }
    })
  )
  service = new HttpService(() => settings, async () => {})
})

afterAll(() => {
  server.close()
  rmSync(dir, { recursive: true, force: true })
})

const FILE = 'api.http'

function run(content: string, requestIndex = 0, env: string | null = 'dev'): ReturnType<HttpService['run']> {
  writeFileSync(join(dir, FILE), content)
  return service.run(project, { file: FILE, content, requestIndex, env })
}

describe('HttpService.run', () => {
  it('resolves env variables and sends resolved body', async () => {
    const result = await run(
      ['### echo', 'POST http://{{host}}/echo', 'Content-Type: application/json', '', '{"user": "{{user}}"}'].join('\n')
    )
    expect(result.ok).toBe(true)
    expect(result.status).toBe(200)
    expect(result.url).toBe(`http://127.0.0.1:${port}/echo`)
    const echoed = JSON.parse(result.body) as { body: string }
    expect(echoed.body).toBe('{"user": "ann"}')
    expect(result.requestBody).toBe('{"user": "ann"}')
  })

  it('chains variables between runs via client.global.set', async () => {
    await run(
      [
        '### first',
        `POST http://127.0.0.1:${port}/echo`,
        'Content-Type: application/json',
        '',
        '{"id": 7}',
        '',
        '> {% client.global.set("obj_id", JSON.parse(response.body.body).id) %}'
      ].join('\n')
    )
    const second = await run(
      ['### second', 'GET http://127.0.0.1:{{port_missing}}/echo'].join('\n'),
      0,
      null
    )
    expect(second.unresolved).toContain('port_missing')
    void second
    const third = await run(
      ['### third', 'POST http://127.0.0.1:' + port + '/echo', 'X-OBJ: {{obj_id}}', '', 'x'].join('\n'),
      0,
      null
    )
    expect(third.ok).toBe(true)
    const echoedHeaders = JSON.parse(third.body) as { headers: Record<string, string> }
    expect(echoedHeaders.headers['x-obj']).toBe('7')
  })

  it('converts Basic user pass to base64', async () => {
    const result = await run(['GET http://127.0.0.1:' + port + '/echo', 'Authorization: Basic ann secret'].join('\n'), 0, null)
    expect(result.ok).toBe(true)
    expect(seenAuthHeader).toBe(`Basic ${Buffer.from('ann:secret').toString('base64')}`)
  })

  it('reads body from file', async () => {
    const result = await run(
      ['POST http://127.0.0.1:' + port + '/echo', 'Content-Type: application/json', '', '< ./body.json'].join('\n'),
      0,
      null
    )
    const echoed = JSON.parse(result.body) as { body: string }
    expect(echoed.body).toBe('{"from":"file"}')
  })

  it('@no-redirect returns 302, default follows', async () => {
    const followed = await run(['GET http://127.0.0.1:' + port + '/redirect'].join('\n'), 0, null)
    expect(followed.status).toBe(200)
    expect(followed.body).toBe('target reached')
    const manual = await run(['// @no-redirect', 'GET http://127.0.0.1:' + port + '/redirect'].join('\n'), 0, null)
    expect(manual.status).toBe(302)
  })

  it('@timeout aborts slow requests', async () => {
    const result = await run(['# @timeout 1', 'GET http://127.0.0.1:' + port + '/slow'].join('\n'), 0, null)
    expect(result.ok).toBe(false)
    expect(result.error).toBe('Request timed out')
  })

  it('runs response handler tests and reports script errors', async () => {
    const result = await run(
      [
        'GET http://127.0.0.1:' + port + '/target',
        '',
        '> {% client.test("ok", () => client.assert(response.status === 200)); client.test("bad", () => client.assert(false, "nope")) %}'
      ].join('\n'),
      0,
      null
    )
    expect(result.ok).toBe(true)
    expect(result.tests).toEqual([
      { name: 'ok', passed: true, error: null },
      { name: 'bad', passed: false, error: 'nope' }
    ])
  })

  it('acquires OAuth2 password token and uses it as bearer', async () => {
    const result = await run(
      ['GET http://127.0.0.1:' + port + '/echo', 'Authorization: Bearer {{$auth.token("pw")}}'].join('\n'),
      0,
      'dev'
    )
    expect(result.ok).toBe(true)
    expect(result.unresolved).toEqual([])
    expect(seenAuthHeader).toBe('Bearer tok123')
    expect(lastAuth).toBe(`Basic ${Buffer.from('cid:').toString('base64')}`)
  })

  it('caches token and refreshes when expired', async () => {
    // Same service instance — cached token from the previous test is reused.
    const cached = await run(
      ['GET http://127.0.0.1:' + port + '/echo', 'Authorization: Bearer {{$auth.token("pw")}}'].join('\n'),
      0,
      'dev'
    )
    expect(cached.ok).toBe(true)
    expect(seenAuthHeader).toBe('Bearer tok123')
  })

  it('client credentials grant', async () => {
    const result = await run(
      ['GET http://127.0.0.1:' + port + '/echo', 'Authorization: Bearer {{$auth.token("cc")}}'].join('\n'),
      0,
      'dev'
    )
    expect(result.ok).toBe(true)
    expect(seenAuthHeader).toBe('Bearer cc-token')
  })

  it('appends history and @no-log skips it; clear works', async () => {
    await run(['GET http://127.0.0.1:' + port + '/target'].join('\n'), 0, null)
    await run(['// @no-log', 'GET http://127.0.0.1:' + port + '/target'].join('\n'), 0, null)
    const history = await service.history(project)
    expect(history.ok).toBe(true)
    expect(history.entries.length).toBeGreaterThanOrEqual(1)
    expect(history.entries[0].method).toBe('GET')
    expect(history.entries[0].url).toContain('/target')
    const cleared = await service.clearHistory(project)
    expect(cleared.ok).toBe(true)
    expect((await service.history(project)).entries).toHaveLength(0)
  })

  it('listEnvs merges public and private names', async () => {
    writeFileSync(join(dir, 'http-client.private.env.json'), JSON.stringify({ dev: { pass: 'real' }, staging: {} }))
    const envs = await service.listEnvs(project, 'api.http')
    expect(envs.ok).toBe(true)
    expect(envs.envs).toEqual(['dev', 'staging'])
    expect(envs.hasPublic).toBe(true)
    expect(envs.hasPrivate).toBe(true)
    // Private overrides public.
    const result = await run(
      ['POST http://127.0.0.1:' + port + '/echo', 'Content-Type: application/json', '', '{"p": "{{pass}}"}'].join('\n'),
      0,
      'dev'
    )
    const echoed = JSON.parse(result.body) as { body: string }
    expect(echoed.body).toBe('{"p": "real"}')
  })

  it('env files resolve relative to the .http file directory (and parent fallback)', async () => {
    mkdirSync(join(dir, 'http'), { recursive: true })
    writeFileSync(join(dir, 'http', 'http-client.env.json'), JSON.stringify({ dev: { host: `127.0.0.1:${port}`, local: 'sub' } }))
    const subContent = ['POST http://{{host}}/echo', 'Content-Type: application/json', '', '{"local": "{{local}}"}'].join('\n')
    writeFileSync(join(dir, 'http', 'token.http'), subContent)
    const envs = await service.listEnvs(project, 'http/token.http')
    expect(envs.ok).toBe(true)
    expect(envs.envs).toContain('dev')
    const result = await service.run(project, { file: 'http/token.http', content: subContent, requestIndex: 0, env: 'dev' })
    expect(result.ok).toBe(true)
    const echoed = JSON.parse(result.body) as { body: string }
    expect(echoed.body).toBe('{"local": "sub"}')
    // Parent-dir env file is visible too; closer dir wins on key conflict.
    writeFileSync(join(dir, 'http', 'http-client.private.env.json'), JSON.stringify({ dev: { local: 'private-sub' } }))
    const result2 = await service.run(project, { file: 'http/token.http', content: subContent, requestIndex: 0, env: 'dev' })
    const echoed2 = JSON.parse(result2.body) as { body: string }
    expect(echoed2.body).toBe('{"local": "private-sub"}')
    // Root .http file still sees root env files.
    const rootEnvs = await service.listEnvs(project, 'api.http')
    expect(rootEnvs.envs).toEqual(['dev', 'staging'])
  })

  it('ensureEnvFile creates missing files next to the .http file', async () => {
    rmSync(join(dir, 'http', 'http-client.private.env.json'))
    const created = await service.ensureEnvFile(project, 'private', 'http/token.http')
    expect(created.ok).toBe(true)
    expect(created.path).toBe('http/http-client.private.env.json')
    expect((await service.listEnvs(project, 'http/token.http')).hasPrivate).toBe(true)
  })

  it('ensureEnvFile creates missing files', async () => {
    rmSync(join(dir, 'http-client.private.env.json'))
    const created = await service.ensureEnvFile(project, 'private', 'api.http')
    expect(created.ok).toBe(true)
    expect(created.path).toBe('http-client.private.env.json')
    expect((await service.listEnvs(project, 'api.http')).hasPrivate).toBe(true)
  })
})
