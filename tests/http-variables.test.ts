/** Variable resolution: scope priority, nested env lookup, dynamic variables, unresolved. */
import { describe, expect, it } from 'vitest'
import {
  composeLookup,
  envScope,
  lookupEnvVar,
  mapScope,
  parseAuthTokenVar,
  resolveDynamic,
  resolveVars
} from '../src/shared/http/variables'

describe('lookupEnvVar', () => {
  it('reads flat and nested values', () => {
    const env = { host: 'example.org', client: { host: { url: 'nested.org' } }, n: 42 }
    expect(lookupEnvVar(env, 'host')).toBe('example.org')
    expect(lookupEnvVar(env, 'client.host.url')).toBe('nested.org')
    expect(lookupEnvVar(env, 'n')).toBe('42')
    expect(lookupEnvVar(env, 'missing')).toBeUndefined()
  })
})

describe('resolveDynamic', () => {
  it('generates core dynamic variables', () => {
    expect(resolveDynamic('$uuid')).toMatch(/^[0-9a-f-]{36}$/)
    expect(resolveDynamic('$random.uuid')).toMatch(/^[0-9a-f-]{36}$/)
    expect(Number(resolveDynamic('$timestamp'))).toBeGreaterThan(1_700_000_000)
    expect(resolveDynamic('$isoTimestamp')).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(Number(resolveDynamic('$randomInt'))).toBeGreaterThanOrEqual(0)
    expect(Number(resolveDynamic('$randomInt'))).toBeLessThanOrEqual(1000)
  })

  it('generates parameterized random values', () => {
    expect(resolveDynamic('$random.integer(10, 12)')).toMatch(/^1[01]$/)
    expect(resolveDynamic('$random.alphabetic(5)')).toMatch(/^[A-Za-z]{5}$/)
    expect(resolveDynamic('$random.hexadecimal(8)')).toMatch(/^[0-9a-f]{8}$/)
    expect(resolveDynamic('$random.email')).toContain('@')
    expect(resolveDynamic('$unknown')).toBeUndefined()
  })
})

describe('resolveVars', () => {
  it('substitutes via lookup and reports unresolved', () => {
    const lookup = composeLookup([mapScope('global', { token: 'abc' })])
    const result = resolveVars('Bearer {{token}} on {{host}}', lookup)
    expect(result.text).toBe('Bearer abc on {{host}}')
    expect(result.unresolved).toEqual(['host'])
  })

  it('dynamic variables win over scopes', () => {
    const lookup = composeLookup([mapScope('global', { $uuid: 'x' })])
    expect(resolveVars('{{ $uuid }}', lookup).text).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('scope priority: environment → global → file → request', () => {
    const lookup = composeLookup([
      envScope({ a: 'env', b: 'env' }),
      mapScope('global', { b: 'global', c: 'global' }),
      mapScope('file', { c: 'file', d: 'file' }),
      mapScope('request', { d: 'request' })
    ])
    expect(lookup('a')).toBe('env')
    expect(lookup('b')).toBe('env')
    expect(lookup('c')).toBe('global')
    expect(lookup('d')).toBe('file')
  })

  it('parses auth token variables', () => {
    expect(parseAuthTokenVar('$auth.token("my-auth")')).toBe('my-auth')
    expect(parseAuthTokenVar('$auth.token( "x" )')).toBe('x')
    expect(parseAuthTokenVar('regular')).toBeNull()
  })
})
