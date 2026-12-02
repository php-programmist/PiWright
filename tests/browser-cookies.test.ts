/** Профили браузера: реестр (default встроен, санитизация имён, удаление) и парсеры
 *  импорта кук (Netscape/JSON), чтение cookies Chrome (AES-GCM + инъекция DPAPI),
 *  запись в партицию (фейковая electron-сессия). */
import { describe, expect, it, vi, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCipheriv, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const electronState = vi.hoisted(() => ({ session: null as Record<string, unknown> | null }))
vi.mock('../src/main/electron-optional', () => ({
  optionalElectron: () =>
    electronState.session === null ? null : { session: { fromPartition: () => electronState.session } },
  optionalElectronUpdater: () => null
}))

import { parseNetscapeCookies, parseJsonCookies, parseCookieFile, readChromeCookies, importCookiesToSession } from '../src/main/browser/cookies'
import { BrowserProfileStore, sanitizeProfileName, DEFAULT_BROWSER_PROFILE_ID } from '../src/main/browser/browser-profiles'

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

describe('parseNetscapeCookies', () => {
  it('парсит стандартные строки, #HttpOnly_ и значения с табами', () => {
    const text = [
      '# Netscape HTTP Cookie File',
      '# This is a generated file! Do not edit.',
      '',
      '.example.com\tTRUE\t/\tTRUE\t1893456000\tsid\tabc123',
      'example.com\tFALSE\t/sub\tFALSE\t0\tempty\tpart1\tpart2',
      '#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t1893456000\tVISITOR\txyz'
    ].join('\n')
    const cookies = parseNetscapeCookies(text)
    expect(cookies).toEqual([
      { name: 'sid', value: 'abc123', domain: '.example.com', path: '/', secure: true, httpOnly: false, expires: 1893456000 },
      { name: 'empty', value: 'part1\tpart2', domain: 'example.com', path: '/sub', secure: false, httpOnly: false, expires: -1 },
      { name: 'VISITOR', value: 'xyz', domain: '.youtube.com', path: '/', secure: true, httpOnly: true, expires: 1893456000 }
    ])
  })

  it('выбрасывает битые строки (меньше 7 полей, пустое имя)', () => {
    const text = 'only\tthree\tfields\n.example.com\tTRUE\t/\tTRUE\t100\t\tnovalue\n.example.com\tTRUE\t/\tTRUE\t100\tok\tfine'
    expect(parseNetscapeCookies(text)).toEqual([
      { name: 'ok', value: 'fine', domain: '.example.com', path: '/', secure: true, httpOnly: false, expires: 100 }
    ])
  })
})

describe('parseJsonCookies', () => {
  it('парсит EditThisCookie-подобный экспорт', () => {
    const text = JSON.stringify([
      { name: 'a', value: '1', domain: '.example.com', path: '/', secure: true, httpOnly: true, expirationDate: 1893456000.5 },
      { name: 'b', value: '2', domain: 'example.com', hostOnly: true, session: true },
      { name: 'c', value: '3', host: 'other.com', expiry: 2e12 },
      { name: '', value: 'x', domain: 'example.com' },
      'garbage',
      { value: 'no-name', domain: 'example.com' }
    ])
    expect(parseJsonCookies(text)).toEqual([
      { name: 'a', value: '1', domain: '.example.com', path: '/', secure: true, httpOnly: true, expires: 1893456000 },
      { name: 'b', value: '2', domain: 'example.com', path: '/', secure: false, httpOnly: false, expires: -1 },
      { name: 'c', value: '3', domain: 'other.com', path: '/', secure: false, httpOnly: false, expires: 2000000000 }
    ])
  })

  it('битый JSON и не-массив — пусто', () => {
    expect(parseJsonCookies('{oops')).toEqual([])
    expect(parseJsonCookies('{"a":1}')).toEqual([])
  })
})

describe('parseCookieFile', () => {
  it('различает форматы', () => {
    expect(parseCookieFile('[{"name":"a"}]').format).toBe('json')
    expect(parseCookieFile('.example.com\tTRUE\t/\tTRUE\t100\ta\tb').format).toBe('netscape')
    expect(parseCookieFile('[]').cookies).toEqual([])
  })
})

describe('readChromeCookies', () => {
  const key = randomBytes(32)

  function encryptV10(value: string): Buffer {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, nonce)
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
    return Buffer.concat([Buffer.from('v10', 'ascii'), nonce, ciphertext, cipher.getAuthTag()])
  }

  function seedChromeProfile(
    root: string,
    rows: Array<{ host_key: string; name: string; value: string; encrypted_value: Buffer | null; path: string; is_secure: number; is_httponly: number; expires_utc: number; is_persistent: number }>,
    encryptedKey?: Buffer
  ): string {
    const userData = join(root, 'User Data')
    const profileDir = join(userData, 'Default')
    mkdirSync(join(profileDir, 'Network'), { recursive: true })
    const wrapped = Buffer.concat([Buffer.from('DPAPI', 'ascii'), key])
    writeFileSync(
      join(userData, 'Local State'),
      JSON.stringify({ os_crypt: { encrypted_key: (encryptedKey ?? wrapped).toString('base64') } })
    )
    const db = new DatabaseSync(join(profileDir, 'Network', 'Cookies'))
    db.exec(
      'CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, is_secure INTEGER, is_httponly INTEGER, expires_utc INTEGER, is_persistent INTEGER)'
    )
    const insert = db.prepare(
      'INSERT INTO cookies (host_key, name, value, encrypted_value, path, is_secure, is_httponly, expires_utc, is_persistent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    for (const row of rows) {
      insert.run(
        row['host_key'],
        row['name'],
        row['value'],
        row['encrypted_value'],
        row['path'],
        row['is_secure'],
        row['is_httponly'],
        row['expires_utc'],
        row['is_persistent']
      )
    }
    db.close()
    return profileDir
  }

  let root: string
  beforeAll(() => {
    root = tempDir('piwright-chrome-cookies-')
  })
  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('расшифровывает v10, пропускает v20 с предупреждением, берёт plaintext', async () => {
    const profileDir = seedChromeProfile(root, [
      { host_key: '.example.com', name: 'plain', value: 'pv', encrypted_value: null, path: '/', is_secure: 1, is_httponly: 0, expires_utc: 0, is_persistent: 0 },
      { host_key: '.example.com', name: 'enc', value: '', encrypted_value: encryptV10('secret'), path: '/', is_secure: 1, is_httponly: 1, expires_utc: 13560000000000000, is_persistent: 1 },
      { host_key: '.google.com', name: 'appbound', value: '', encrypted_value: Buffer.concat([Buffer.from('v20', 'ascii'), randomBytes(32)]), path: '/', is_secure: 1, is_httponly: 0, expires_utc: 1893456000000000, is_persistent: 1 },
      { host_key: '.old.com', name: 'legacy', value: '', encrypted_value: Buffer.from('v10garbage-not-encrypted'), path: '/', is_secure: 0, is_httponly: 0, expires_utc: 1893456000000000, is_persistent: 1 },
      { host_key: '.new.com', name: 'm129', value: '', encrypted_value: encryptV10('unix-epoch'), path: '/', is_secure: 1, is_httponly: 0, expires_utc: 1893456000000000, is_persistent: 1 }
    ])
    const { cookies, warnings } = await readChromeCookies(profileDir, {
      decryptDpapi: async () => key
    })
    const enc = cookies.find((c) => c.name === 'enc')
    expect(enc).toMatchObject({ value: 'secret', domain: '.example.com', secure: true, httpOnly: true })
    // 13560000000000000 µs от 1601 → unix-секунды
    expect(enc?.expires).toBe(1915526400)
    expect(cookies.find((c) => c.name === 'plain')).toMatchObject({ value: 'pv', expires: -1 })
    // 1893456000000000 < 1e16 — уже unix-эпоха (Chrome M129+)
    expect(cookies.find((c) => c.name === 'm129')).toMatchObject({ value: 'unix-epoch', expires: 1893456000 })
    expect(cookies.find((c) => c.name === 'appbound')).toBeUndefined()
    expect(cookies.find((c) => c.name === 'legacy')).toBeUndefined()
    expect(warnings.some((w) => w.includes('app-bound'))).toBe(true)
    expect(warnings.some((w) => w.includes('could not be decrypted'))).toBe(true)
  })

  it('нет Local State — предупреждение и только plaintext-куки', async () => {
    const profileDir = join(root, 'NoState', 'Default')
    mkdirSync(join(profileDir, 'Network'), { recursive: true })
    const db = new DatabaseSync(join(profileDir, 'Network', 'Cookies'))
    db.exec('CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, is_secure INTEGER, is_httponly INTEGER, expires_utc INTEGER, is_persistent INTEGER)')
    db.prepare('INSERT INTO cookies (host_key, name, value, encrypted_value, path, is_secure, is_httponly, expires_utc, is_persistent) VALUES (?,?,?,?,?,?,?,?,?)')
      .run('.a.com', 'x', 'y', null, '/', 0, 0, 0, 0)
    db.close()
    const { cookies, warnings } = await readChromeCookies(profileDir, { decryptDpapi: async () => key })
    expect(cookies).toEqual([{ name: 'x', value: 'y', domain: '.a.com', path: '/', secure: false, httpOnly: false, expires: -1 }])
    expect(warnings.some((w) => w.includes('Local State not found'))).toBe(true)
  })

  it('нет базы Cookies — ошибка', async () => {
    const empty = join(root, 'Empty')
    mkdirSync(empty, { recursive: true })
    await expect(readChromeCookies(empty, { decryptDpapi: async () => key })).rejects.toThrow('Cookies database not found')
  })
})

describe('importCookiesToSession', () => {
  it('пишет куки в партицию, ошибки отдельных кук — skipped', async () => {
    const setCalls: unknown[] = []
    electronState.session = {
      cookies: {
        set: async (options: unknown) => {
          setCalls.push(options)
          if ((options as { name: string }).name === 'bad') throw new Error('nope')
        }
      }
    }
    try {
      const result = await importCookiesToSession('work', [
        { name: 'a', value: '1', domain: '.example.com', path: '/', secure: true, httpOnly: false, expires: 1893456000 },
        { name: 's', value: '2', domain: 'example.com', path: '', secure: false, httpOnly: true, expires: -1 },
        { name: 'bad', value: '3', domain: '.example.com', path: '/', secure: true, httpOnly: false, expires: 1893456000 },
        { name: '', value: '4', domain: '.example.com', path: '/', secure: false, httpOnly: false, expires: -1 }
      ])
      expect(result).toEqual({ imported: 2, skipped: 2 })
      expect(setCalls[0]).toMatchObject({
        url: 'https://example.com/',
        domain: '.example.com',
        expirationDate: 1893456000
      })
      expect(setCalls[1]).toMatchObject({ url: 'http://example.com/', httpOnly: true })
      expect(setCalls[1]).not.toHaveProperty('expirationDate')
    } finally {
      electronState.session = null
    }
  })

  it('без electron — ошибка', async () => {
    await expect(importCookiesToSession('work', [])).rejects.toThrow('Electron session is not available')
  })
})

describe('BrowserProfileStore', () => {
  it('default всегда первый и не удаляется', () => {
    const dir = tempDir('piwright-profiles-')
    try {
      const store = new BrowserProfileStore(join(dir, 'profiles.json'))
      expect(store.list()).toEqual([{ id: 'default', name: 'Default' }])
      expect(store.exists('default')).toBe(true)
      expect(store.delete('default')).toBe(false)
      expect(store.exists('nope')).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('создание, персист, удаление', () => {
    const dir = tempDir('piwright-profiles-')
    try {
      const store = new BrowserProfileStore(join(dir, 'profiles.json'))
      const work = store.create('  Work   Space ')
      expect(work).not.toBeNull()
      expect(work?.name).toBe('Work Space')
      const reopened = new BrowserProfileStore(join(dir, 'profiles.json'))
      expect(reopened.list()).toEqual([
        { id: DEFAULT_BROWSER_PROFILE_ID, name: 'Default' },
        { id: work?.id, name: 'Work Space' }
      ])
      expect(reopened.exists(work?.id ?? '')).toBe(true)
      expect(reopened.delete(work?.id ?? '')).toBe(true)
      expect(reopened.list()).toEqual([{ id: 'default', name: 'Default' }])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('пустое имя — null; битый файл — пустой реестр', () => {
    const dir = tempDir('piwright-profiles-')
    try {
      const file = join(dir, 'profiles.json')
      const store = new BrowserProfileStore(file)
      expect(store.create('   ')).toBeNull()
      writeFileSync(file, 'not json at all')
      expect(new BrowserProfileStore(file).list()).toEqual([{ id: 'default', name: 'Default' }])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('sanitizeProfileName: схлопывание пробелов и лимит', () => {
    expect(sanitizeProfileName('  a \t b  ')).toBe('a b')
    expect(sanitizeProfileName('x'.repeat(60)).length).toBe(40)
  })
})
