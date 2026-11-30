/** cURL converter: tokenization with quotes/escapes, flags, form, auth, --get, --json. */
import { describe, expect, it } from 'vitest'
import { curlToHttpText, parseCurlCommand } from '../src/shared/http/curl'

describe('parseCurlCommand', () => {
  it('parses plain GET', () => {
    const request = parseCurlCommand('curl https://example.com/a')
    expect(request).toEqual({ method: 'GET', url: 'https://example.com/a', headers: [], body: null })
  })

  it('parses method, headers and data', () => {
    const request = parseCurlCommand(
      `curl -X POST 'https://api.example.com/v1/users' -H 'Content-Type: application/json' -H 'Authorization: Bearer tok' --data-raw '{"name":"ann"}'`
    )
    expect(request?.method).toBe('POST')
    expect(request?.url).toBe('https://api.example.com/v1/users')
    expect(request?.headers).toEqual([
      { name: 'Content-Type', value: 'application/json' },
      { name: 'Authorization', value: 'Bearer tok' }
    ])
    expect(request?.body).toBe('{"name":"ann"}')
  })

  it('handles multiline with backslash continuations and double quotes', () => {
    const request = parseCurlCommand([
      'curl -X PUT "https://example.com/x" \\',
      '  -H "X-A: 1" \\',
      "  -d 'k=v'"
    ].join('\n'))
    expect(request?.method).toBe('PUT')
    expect(request?.headers).toEqual([
      { name: 'X-A', value: '1' },
      { name: 'Content-Type', value: 'application/x-www-form-urlencoded' }
    ])
    expect(request?.body).toBe('k=v')
  })

  it('converts -u to base64 Authorization', () => {
    const request = parseCurlCommand('curl -u ann:secret https://example.com')
    expect(request?.headers[0].name).toBe('Authorization')
    expect(request?.headers[0].value).toBe(`Basic ${Buffer.from('ann:secret').toString('base64')}`)
  })

  it('builds multipart body from -F', () => {
    const request = parseCurlCommand(`curl -F "name=ann" -F "file=@./data.txt" https://example.com/upload`)
    expect(request?.method).toBe('POST')
    expect(request?.headers[0].name).toBe('Content-Type')
    expect(request?.headers[0].value).toContain('multipart/form-data; boundary=')
    expect(request?.body).toContain('name="file"')
    expect(request?.body).toContain('< ./data.txt')
    expect(request?.body).toContain('--')
  })

  it('moves -d into query with -G', () => {
    const request = parseCurlCommand('curl -G -d "a=1" -d "b=2" https://example.com/search')
    expect(request?.method).toBe('GET')
    expect(request?.url).toBe('https://example.com/search?a=1&b=2')
    expect(request?.body).toBeNull()
  })

  it('handles --json', () => {
    const request = parseCurlCommand(`curl --json '{"x":1}' https://example.com`)
    expect(request?.method).toBe('POST')
    expect(request?.body).toBe('{"x":1}')
    expect(request?.headers.map((h) => h.name)).toContain('Content-Type')
    expect(request?.headers.map((h) => h.name)).toContain('Accept')
  })

  it('skips unknown flags with separate values', () => {
    const request = parseCurlCommand('curl --retry 3 --max-time 5 https://example.com')
    expect(request?.url).toBe('https://example.com')
    expect(request?.method).toBe('GET')
  })

  it('returns null without URL', () => {
    expect(parseCurlCommand('curl -X POST')).toBeNull()
    expect(parseCurlCommand('')).toBeNull()
  })
})

describe('curlToHttpText', () => {
  it('renders .http text', () => {
    const text = curlToHttpText(`curl -X POST https://example.com/api -H 'A: b' -d 'x=1'`)
    expect(text).toBe('### Imported cURL\nPOST https://example.com/api\nA: b\nContent-Type: application/x-www-form-urlencoded\n\nx=1\n')
  })
})
