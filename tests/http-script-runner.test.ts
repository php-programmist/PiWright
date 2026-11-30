/** Script runner ({% %} handlers): client API, response view, crypto, dynamic vars, tests. */
import { describe, expect, it } from 'vitest'
import { runHttpScript, type HttpResponseView } from '../src/main/http/script-runner'

const RESPONSE: HttpResponseView = {
  body: { id: 42, token: 'abc' },
  status: 200,
  statusText: 'OK',
  headers: [
    { name: 'Content-Type', value: 'application/json' },
    { name: 'Set-Cookie', value: 'a=1' },
    { name: 'Set-Cookie', value: 'b=2' }
  ],
  contentType: { mimeType: 'application/json', charset: 'utf-8' }
}

function state(): { globals: Record<string, string>; globalHeaders: Record<string, string>; requestVars: Record<string, string> } {
  return { globals: {}, globalHeaders: {}, requestVars: {} }
}

describe('runHttpScript', () => {
  it('client.global.set and response.body access', async () => {
    const s = state()
    const result = await runHttpScript('client.global.set("id", response.body.id); client.log("got " + response.body.token)', {
      response: RESPONSE,
      request: null,
      state: s,
      envVars: {},
      fileVars: {}
    })
    expect(result.error).toBeNull()
    expect(s.globals['id']).toBe('42')
    expect(result.logs).toEqual(['got abc'])
  })

  it('client.test collects pass/fail, assert throws message', async () => {
    const s = state()
    const result = await runHttpScript(
      `client.test("status", () => client.assert(response.status === 200));
       client.test("shape", () => client.assert(response.body.missing === 1, "field missing"))`,
      { response: RESPONSE, request: null, state: s, envVars: {}, fileVars: {} }
    )
    expect(result.tests).toEqual([
      { name: 'status', passed: true, error: null },
      { name: 'shape', passed: false, error: 'field missing' }
    ])
  })

  it('pre-request script sets request variables and reads environment', async () => {
    const s = state()
    const result = await runHttpScript('request.variables.set("sig", "x1"); client.log(request.environment.get("secret"))', {
      response: null,
      request: { method: 'POST', url: 'https://x/', headers: [], body: '{"a":1}' },
      state: s,
      envVars: { secret: 'top' },
      fileVars: {}
    })
    expect(result.error).toBeNull()
    expect(s.requestVars['sig']).toBe('x1')
    expect(result.logs).toEqual(['top'])
  })

  it('crypto.hmac.sha256 and hash match node crypto', async () => {
    const s = state()
    const result = await runHttpScript(
      'client.global.set("h", crypto.hmac.sha256().withTextSecret("key").updateWithText("msg").digest().toHex());' +
        'client.global.set("h2", crypto.sha256().updateWithText("msg").digest().toBase64())',
      { response: null, request: null, state: s, envVars: {}, fileVars: {} }
    )
    expect(result.error).toBeNull()
    const { createHmac, createHash } = await import('node:crypto')
    expect(s.globals['h']).toBe(createHmac('sha256', 'key').update('msg').digest('hex'))
    expect(s.globals['h2']).toBe(createHash('sha256').update('msg').digest('base64'))
  })

  it('dynamic variables available as identifiers, await sleep works', async () => {
    const s = state()
    const result = await runHttpScript(
      'client.global.set("u", String($uuid).length > 0); await sleep(10); client.global.set("i", String($randomInt).length > 0)',
      { response: null, request: null, state: s, envVars: {}, fileVars: {} }
    )
    expect(result.error).toBeNull()
    expect(s.globals['u']).toBe('true')
    expect(s.globals['i']).toBe('true')
  })

  it('exit stops the script, headers.valueOf works', async () => {
    const s = state()
    const result = await runHttpScript(
      'client.global.set("a", response.headers.valueOf("content-type")); client.exit(); client.global.set("b", "never")',
      { response: RESPONSE, request: null, state: s, envVars: {}, fileVars: {} }
    )
    expect(result.exited).toBe(true)
    expect(s.globals['a']).toBe('application/json')
    expect(s.globals['b']).toBeUndefined()
  })

  it('script syntax error is reported', async () => {
    const result = await runHttpScript('this is not ( valid', {
      response: null,
      request: null,
      state: state(),
      envVars: {},
      fileVars: {}
    })
    expect(result.error).not.toBeNull()
  })
})
