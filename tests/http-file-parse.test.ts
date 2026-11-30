/** Parser of .http files: separators, names, comments, in-place variables, tags, scripts,
 *  headers, bodies (in place / from file), redirects, URL continuation. */
import { describe, expect, it } from 'vitest'
import { findRequestIndexAtLine, parseHttpFile, requestDisplayName } from '../src/shared/http/http-file'

describe('parseHttpFile', () => {
  it('parses a single request without separator', () => {
    const file = parseHttpFile('GET https://example.com/api\nAuthorization: Bearer tok')
    expect(file.requests).toHaveLength(1)
    const request = file.requests[0]
    expect(request.method).toBe('GET')
    expect(request.url).toBe('https://example.com/api')
    expect(request.headers).toEqual([{ name: 'Authorization', value: 'Bearer tok', line: 2 }])
    expect(request.body).toBeNull()
    expect(request.startLine).toBe(1)
    expect(request.endLine).toBe(2)
  })

  it('parses short GET form (bare URL)', () => {
    const file = parseHttpFile('https://example.com/a/')
    expect(file.requests[0].method).toBe('GET')
    expect(file.requests[0].url).toBe('https://example.com/a/')
  })

  it('parses multiple requests with ### separators and names', () => {
    const text = [
      '### create user',
      'POST {{host}}/users',
      'Content-Type: application/json',
      '',
      '{"name": "ann"}',
      '',
      '###',
      '# list users',
      'GET {{host}}/users',
      '###',
      'GET {{host}}/stats'
    ].join('\n')
    const file = parseHttpFile(text)
    expect(file.requests).toHaveLength(3)
    expect(file.requests[0].name).toBe('create user')
    expect(file.requests[0].body?.kind).toBe('text')
    expect(file.requests[0].body?.value).toBe('{"name": "ann"}')
    expect(file.requests[1].name).toBe('list users')
    expect(file.requests[2].name).toBeNull()
    expect(requestDisplayName(file.requests[2])).toBe('#3')
  })

  it('supports # @name comment form', () => {
    const file = parseHttpFile('# @name = login\nPOST /login')
    expect(file.requests[0].name).toBe('login')
  })

  it('ignores comments and collects in-place variables', () => {
    const text = [
      '// top comment',
      '# another',
      '@host = example.org',
      '@port = 8080',
      'GET {{host}}:{{port}}/x'
    ].join('\n')
    const file = parseHttpFile(text)
    expect(file.variables).toEqual([
      { name: 'host', value: 'example.org', line: 3 },
      { name: 'port', value: '8080', line: 4 }
    ])
    expect(file.requests[0].url).toBe('{{host}}:{{port}}/x')
  })

  it('collects metadata tags from comment lines', () => {
    const file = parseHttpFile(['# @timeout 30', '// @no-redirect', 'GET example.com/301'].join('\n'))
    expect(file.requests[0].tags).toEqual([
      { name: 'timeout', arg: '30', line: 1 },
      { name: 'no-redirect', arg: null, line: 2 }
    ])
  })

  it('parses single-line and multiline scripts', () => {
    const text = [
      '< {% request.variables.set("a", "b") %}',
      'POST /x',
      '> {%',
      '  client.global.set("t", response.body.id);',
      '  client.test("ok", () => client.assert(response.status === 200));',
      '%}'
    ].join('\n')
    const file = parseHttpFile(text)
    expect(file.requests[0].preScript?.code).toBe('request.variables.set("a", "b")')
    expect(file.requests[0].postScript?.code).toContain('client.global.set')
    expect(file.requests[0].postScript?.line).toBe(3)
  })

  it('parses body from file reference', () => {
    const text = ['POST /upload', 'Content-Type: application/json', '', '< ./input.json'].join('\n')
    const file = parseHttpFile(text)
    expect(file.requests[0].body).toEqual({ kind: 'file', value: './input.json', line: 4 })
  })

  it('parses response redirect after body', () => {
    const text = ['GET /data', '', 'some body', '', '> ./out.json'].join('\n')
    const file = parseHttpFile(text)
    expect(file.requests[0].redirect).toEqual({ path: './out.json', mode: 'write', line: 5 })
    expect(file.requests[0].body?.value).toBe('some body')
  })

  it('joins indented URL continuation lines', () => {
    const text = ['GET https://example.com/api', '  /html', '  ?id=123', '  &value=content', 'Accept: text/html'].join('\n')
    const file = parseHttpFile(text)
    expect(file.requests[0].url).toBe('https://example.com/api/html?id=123&value=content')
    expect(file.requests[0].headers).toHaveLength(1)
  })

  it('keeps multipart body with blank lines inside', () => {
    const text = [
      'POST /upload',
      'Content-Type: multipart/form-data; boundary=boundary',
      '',
      '--boundary',
      'Content-Disposition: form-data; name="a"',
      '',
      'value',
      '--boundary--'
    ].join('\n')
    const file = parseHttpFile(text)
    expect(file.requests[0].body?.value).toContain('--boundary')
    expect(file.requests[0].body?.value).toContain('--boundary--')
  })

  it('finds request at line and strips HTTP version', () => {
    const text = ['### a', 'GET /one', '', '### b', 'POST /two HTTP/1.1', 'X: 1', '', 'body'].join('\n')
    const file = parseHttpFile(text)
    expect(findRequestIndexAtLine(file, 2)).toBe(0)
    expect(findRequestIndexAtLine(file, 7)).toBe(1)
    expect(findRequestIndexAtLine(file, 99)).toBeNull()
    expect(file.requests[1].method).toBe('POST')
    expect(file.requests[1].url).toBe('/two')
    expect(file.requests[1].endLine).toBe(8)
  })

  it('discards preamble-only blocks (variables before first separator)', () => {
    const text = ['@host = example.org', '###', 'GET {{host}}/'].join('\n')
    const file = parseHttpFile(text)
    expect(file.variables).toHaveLength(1)
    expect(file.requests).toHaveLength(1)
    expect(file.requests[0].url).toBe('{{host}}/')
  })
})
