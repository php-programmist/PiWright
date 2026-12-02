/** Cookies встроенного браузера: парсеры импорта (Netscape/JSON), чтение cookies Chrome/Edge
 *  (SQLite через node:sqlite, DPAPI-расшифровка ключа через PowerShell, AES-256-GCM для v10/v11)
 *  и запись в партицию профиля (electron session.cookies.set). Chrome 127+ (префикс v20,
 *  app-bound encryption) не расшифровывается без COM-сервиса Chrome — такие cookies
 *  пропускаются с предупреждением (деградация: импорт из файла Netscape/JSON).
 *  Electron-зависимость ленивая (optionalElectron) — общий чанк грузится и в headless. */
import { spawn } from 'node:child_process'
import { createDecipheriv } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, type Dirent } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { optionalElectron } from '../electron-optional'
import type { BrowserImportSource } from '../../shared/ipc-contracts'

/** Универсальная cookie для импорта; expires — unix-секунды, -1 = session cookie. */
export interface ParsedCookie {
  name: string
  value: string
  /** С ведущей точкой — domain cookie, без — host-only. */
  domain: string
  path: string
  secure: boolean
  httpOnly: boolean
  expires: number
}

const WINDOWS_EPOCH_OFFSET_SEC = 11644473600

/** Строка Netscape: domain, includeSubdomains, path, secure, expires, name, value. */
export function parseNetscapeCookies(text: string): ParsedCookie[] {
  const out: ParsedCookie[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    if (rawLine.startsWith('#HttpOnly_')) {
      const cookie = parseNetscapeLine(rawLine.slice('#HttpOnly_'.length))
      if (cookie !== null) out.push({ ...cookie, httpOnly: true })
      continue
    }
    if (rawLine.startsWith('#') || rawLine.trim() === '') continue
    const cookie = parseNetscapeLine(rawLine)
    if (cookie !== null) out.push(cookie)
  }
  return out
}

function parseNetscapeLine(line: string): ParsedCookie | null {
  const parts = line.split('\t')
  if (parts.length < 7) return null
  const [domain, , path, secure, expires, name] = parts
  const value = parts.slice(6).join('\t')
  if (name === '' || domain === '') return null
  const exp = Number(expires)
  return {
    name,
    value,
    domain,
    path: path === '' ? '/' : path,
    secure: secure.toUpperCase() === 'TRUE',
    httpOnly: false,
    expires: Number.isFinite(exp) && exp > 0 ? Math.floor(exp) : -1
  }
}

/** JSON-экспорт (EditThisCookie, cookie-editor и т.п.): массив объектов; ключи tolerant. */
export function parseJsonCookies(text: string): ParsedCookie[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const out: ParsedCookie[] = []
  for (const item of parsed) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const raw = item as Record<string, unknown>
    const name = typeof raw['name'] === 'string' ? raw['name'] : ''
    const value = typeof raw['value'] === 'string' ? raw['value'] : ''
    const domain = typeof raw['domain'] === 'string' ? raw['domain'] : typeof raw['host'] === 'string' ? raw['host'] : ''
    if (name === '' || domain === '') continue
    const hostOnly = raw['hostOnly'] === true
    const expires = pickExpires(raw)
    out.push({
      name,
      value,
      domain: hostOnly ? domain.replace(/^\./, '') : domain,
      path: typeof raw['path'] === 'string' && raw['path'] !== '' ? raw['path'] : '/',
      secure: raw['secure'] === true,
      httpOnly: raw['httpOnly'] === true,
      expires: raw['session'] === true ? -1 : expires
    })
  }
  return out
}

function pickExpires(raw: Record<string, unknown>): number {
  for (const key of ['expirationDate', 'expires', 'expiry', 'expiration']) {
    const value = raw[key]
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) continue
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value)
  }
  return -1
}

/** Формат файла: валидный JSON-массив — JSON, иначе пробуем Netscape. */
export function parseCookieFile(text: string): { format: 'netscape' | 'json'; cookies: ParsedCookie[] } {
  const trimmed = text.trimStart()
  if (trimmed.startsWith('[')) return { format: 'json', cookies: parseJsonCookies(text) }
  return { format: 'netscape', cookies: parseNetscapeCookies(text) }
}

export interface ChromeImportOutcome {
  cookies: ParsedCookie[]
  warnings: string[]
}

export interface ChromeImportOptions {
  /** DPAPI-расшифровка base64 → байты (инъекция для тестов; дефолт — PowerShell). */
  decryptDpapi?: (base64: string) => Promise<Buffer>
}

/** Cookies профиля Chrome/Edge: <user data>/Local State (ключ) + <profileDir>/Network/Cookies.
 *  База копируется во tmp (живой браузер держит lock). v10/v11 расшифровываются AES-256-GCM,
 *  v20 (app-bound, Chrome 127+) пропускается с предупреждением. */
export async function readChromeCookies(profileDir: string, options: ChromeImportOptions = {}): Promise<ChromeImportOutcome> {
  const warnings: string[] = []
  const dbPath = findCookieDb(profileDir)
  if (dbPath === null) throw new Error('Cookies database not found in the selected profile')
  const key = await loadAesKey(dirname(profileDir), options, warnings)
  const rows = queryCookieRows(dbPath)
  const cookies: ParsedCookie[] = []
  let appBound = 0
  let failed = 0
  for (const row of rows) {
    const expires = chromeExpiresToUnix(toNumber(row.expires_utc), toNumber(row.is_persistent))
    const base: ParsedCookie = {
      name: row.name,
      value: '',
      domain: row.host_key,
      path: row.path === '' ? '/' : row.path,
      secure: toNumber(row.is_secure) === 1,
      httpOnly: toNumber(row.is_httponly) === 1,
      expires
    }
    if (row.value !== '') {
      cookies.push({ ...base, value: row.value })
      continue
    }
    const rawBlob = row.encrypted_value
    if (rawBlob === null || rawBlob.length <= 3) {
      skippedNameless(base, cookies)
      continue
    }
    const blob = Buffer.from(rawBlob)
    const prefix = blob.subarray(0, 3).toString('ascii')
    if (prefix === 'v20') {
      appBound++
      continue
    }
    if ((prefix === 'v10' || prefix === 'v11') && key !== null) {
      const value = decryptAesGcm(key, blob.subarray(3))
      if (value === null) failed++
      else cookies.push({ ...base, value })
      continue
    }
    failed++
  }
  if (appBound > 0) {
    warnings.push(
      `${appBound} cookie(s) use app-bound encryption (Chrome 127+) and were skipped — export them to a Netscape/JSON file and import from file instead`
    )
  }
  if (failed > 0) warnings.push(`${failed} cookie(s) could not be decrypted`)
  return { cookies, warnings }
}

function skippedNameless(base: ParsedCookie, out: ParsedCookie[]): void {
  if (base.name !== '') out.push({ ...base, value: '' })
}

function findCookieDb(profileDir: string): string | null {
  for (const candidate of [join(profileDir, 'Network', 'Cookies'), join(profileDir, 'Cookies')]) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

async function loadAesKey(
  userDataDir: string,
  options: ChromeImportOptions,
  warnings: string[]
): Promise<Buffer | null> {
  const localStatePath = join(userDataDir, 'Local State')
  if (!existsSync(localStatePath)) {
    warnings.push('Local State not found — encrypted cookies were skipped')
    return null
  }
  let encryptedKey: string | null = null
  try {
    const state = JSON.parse(readLocalState(localStatePath)) as Record<string, unknown>
    const osCrypt = state['os_crypt']
    if (osCrypt !== null && typeof osCrypt === 'object' && !Array.isArray(osCrypt)) {
      const raw = (osCrypt as Record<string, unknown>)['encrypted_key']
      if (typeof raw === 'string' && raw.length > 0) encryptedKey = raw
    }
  } catch {
    warnings.push('Local State is unreadable — encrypted cookies were skipped')
    return null
  }
  if (encryptedKey === null) {
    warnings.push('No os_crypt.encrypted_key in Local State — encrypted cookies were skipped')
    return null
  }
  const wrapped = Buffer.from(encryptedKey, 'base64')
  if (wrapped.subarray(0, 5).toString('ascii') !== 'DPAPI') {
    warnings.push('Unexpected key wrapper in Local State — encrypted cookies were skipped')
    return null
  }
  const decrypt = options.decryptDpapi ?? dpapiUnprotect
  try {
    const key = await decrypt(wrapped.subarray(5).toString('base64'))
    return key.length === 32 ? key : null
  } catch (error) {
    warnings.push(`DPAPI decryption failed: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

function readLocalState(path: string): string {
  return readFileSync(path, 'utf8')
}

function decryptAesGcm(key: Buffer, payload: Buffer): string | null {
  try {
    const nonce = payload.subarray(0, 12)
    const tag = payload.subarray(payload.length - 16)
    const ciphertext = payload.subarray(12, payload.length - 16)
    const decipher = createDecipheriv('aes-256-gcm', key, nonce)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
  } catch {
    return null
  }
}

/** Chrome хранит expires_utc в микросекундах; до M129 — от 1601 года, после — от unix epoch. */
function chromeExpiresToUnix(raw: number, isPersistent: number): number {
  if (!Number.isFinite(raw) || raw <= 0 || isPersistent === 0) return -1
  const micros = raw > 1e16 ? raw / 1e6 - WINDOWS_EPOCH_OFFSET_SEC : raw / 1e6
  return Math.floor(micros)
}

interface ChromeCookieRow {
  host_key: string
  name: string
  value: string
  /** node:sqlite отдаёт BLOB как Uint8Array — перед расшифровкой конвертируется в Buffer. */
  encrypted_value: Uint8Array | null
  path: string
  is_secure: number | bigint
  is_httponly: number | bigint
  expires_utc: number | bigint
  is_persistent: number | bigint
}

function toNumber(value: number | bigint): number {
  return typeof value === 'bigint' ? Number(value) : value
}

function queryCookieRows(dbPath: string): ChromeCookieRow[] {
  const tmpDir = mkdtempSync(join(tmpdir(), 'piwright-cookies-'))
  const tmpDb = join(tmpDir, 'Cookies')
  try {
    copyFileSync(dbPath, tmpDb)
    // readBigInts: далёкие expiry (например, 4000 год) превышают MAX_SAFE_INTEGER —
    // без BigInt node:sqlite кидает «Value is too large».
    const db = new DatabaseSync(tmpDb, { readOnly: true, readBigInts: true })
    try {
      const rows = db
        .prepare(
          'SELECT host_key, name, value, encrypted_value, path, is_secure, is_httponly, expires_utc, is_persistent FROM cookies'
        )
        .all() as unknown as ChromeCookieRow[]
      return rows.map((row) => ({
        ...row,
        is_secure: toNumber(row.is_secure),
        is_httponly: toNumber(row.is_httponly),
        expires_utc: toNumber(row.expires_utc),
        is_persistent: toNumber(row.is_persistent)
      }))
    } finally {
      db.close()
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

/** DPAPI (CurrentUser) через PowerShell — без нативных зависимостей; только Windows. */
export function dpapiUnprotect(base64: string): Promise<Buffer> {
  if (process.platform !== 'win32') return Promise.reject(new Error('DPAPI is only available on Windows'))
  const script =
    'Add-Type -AssemblyName System.Security; ' +
    '$s=[Console]::In.ReadToEnd().Trim(); ' +
    '[Console]::Out.Write([Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($s),$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)))'
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    let out = ''
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8')
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`exit code ${code}`))
      try {
        resolve(Buffer.from(out.trim(), 'base64'))
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
    child.stdin.end(base64)
  })
}

/** Профили Chrome/Edge на этой машине (только Windows): каталоги User Data с базой Cookies. */
export function listBrowserImportSources(): BrowserImportSource[] {
  if (process.platform !== 'win32') return []
  const root = process.env['LOCALAPPDATA']
  if (root === undefined || root === '') return []
  const browsers: Array<{ browser: 'chrome' | 'edge'; label: string; userData: string }> = [
    { browser: 'chrome', label: 'Chrome', userData: join(root, 'Google', 'Chrome', 'User Data') },
    { browser: 'edge', label: 'Edge', userData: join(root, 'Microsoft', 'Edge', 'User Data') }
  ]
  const out: BrowserImportSource[] = []
  for (const { browser, label, userData } of browsers) {
    const names = readProfileNames(userData)
    let entries: Dirent[] = []
    try {
      entries = readdirSync(userData, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const dir = join(userData, entry.name)
      if (findCookieDb(dir) === null) continue
      const pretty = names.get(entry.name) ?? entry.name
      out.push({ browser, dir, name: `${label} — ${pretty}` })
    }
  }
  return out
}

function readProfileNames(userData: string): Map<string, string> {
  const out = new Map<string, string>()
  try {
    const state = JSON.parse(readLocalState(join(userData, 'Local State'))) as Record<string, unknown>
    const profile = state['profile']
    if (profile === null || typeof profile !== 'object' || Array.isArray(profile)) return out
    const infoCache = (profile as Record<string, unknown>)['info_cache']
    if (infoCache === null || typeof infoCache !== 'object' || Array.isArray(infoCache)) return out
    for (const [dir, info] of Object.entries(infoCache as Record<string, unknown>)) {
      if (info === null || typeof info !== 'object' || Array.isArray(info)) continue
      const name = (info as Record<string, unknown>)['name']
      if (typeof name === 'string' && name.trim() !== '') out.set(dir, name.trim())
    }
  } catch {
    // Нет Local State — имена каталогов.
  }
  return out
}

/** Записать cookies в партицию профиля; ошибки отдельных cookies считаются skipped. */
export async function importCookiesToSession(
  profileId: string,
  cookies: ParsedCookie[]
): Promise<{ imported: number; skipped: number }> {
  const electron = optionalElectron()
  const session = electron?.session?.fromPartition(`persist:browser-${profileId}`)
  if (session === undefined || session === null) throw new Error('Electron session is not available')
  let imported = 0
  let skipped = 0
  for (const cookie of cookies) {
    if (cookie.name === '') {
      skipped++
      continue
    }
    const path = cookie.path === '' ? '/' : cookie.path
    const host = cookie.domain.replace(/^\./, '')
    try {
      await session.cookies.set({
        url: `${cookie.secure ? 'https' : 'http'}://${host}${path}`,
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path,
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
        ...(cookie.expires > 0 ? { expirationDate: cookie.expires } : {})
      })
      imported++
    } catch {
      skipped++
    }
  }
  return { imported, skipped }
}

/** Вычистить storage партиции удалённого профиля (best-effort, fire-and-forget). */
export function clearBrowserPartition(profileId: string): void {
  try {
    const session = optionalElectron()?.session?.fromPartition(`persist:browser-${profileId}`)
    void session?.clearStorageData().catch(() => {})
  } catch {
    // Headless или партиция недоступна — не критично.
  }
}
