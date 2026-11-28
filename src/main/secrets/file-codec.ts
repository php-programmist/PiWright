/** Кодек секретов для headless-хоста (чистый node, без Electron safeStorage): AES-256-GCM
 *  с ключом из файла в userData (32 случайных байта, 0600 на posix). Формат 'enc1:' —
 *  общий с десктопным кодеком (enc1.ts). Расшифровка понимает и фолбэк 'b64:' (секрет мог быть
 *  записан до появления ключа); safeStorage-блобы (DPAPI/keyring) в node нечитаемы — ясная ошибка. */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname } from 'node:path'
import { decryptEnc1, encryptEnc1, ENC1_KEY_BYTES, ENC1_PREFIX } from './enc1'
import type { SecretCodec } from './secret-codec'

function readOrCreateKey(keyFile: string): Buffer {
  if (existsSync(keyFile)) {
    const key = readFileSync(keyFile)
    if (key.length === ENC1_KEY_BYTES) return key
    // Чужой/битый файл ключа: секреты под ним всё равно нечитаемы, но замена должна быть видна.
    console.error(`[secrets] ${keyFile} has wrong length (${key.length} bytes, expected ${ENC1_KEY_BYTES}) — replacing it; secrets encrypted with the old key are lost`)
  }
  const key = randomBytes(ENC1_KEY_BYTES)
  mkdirSync(dirname(keyFile), { recursive: true })
  writeFileSync(keyFile, key, { mode: 0o600 })
  try {
    chmodSync(keyFile, 0o600)
  } catch {
    // windows: права не применяются — файл и так в профиле юзера
  }
  return key
}

export function createFileSecretCodec(keyFile: string): SecretCodec {
  const key = readOrCreateKey(keyFile)
  return {
    encrypt(value: string): Buffer {
      return encryptEnc1(key, value)
    },
    decrypt(buffer: Buffer): string {
      const text = buffer.toString('utf8')
      if (text.startsWith('b64:')) {
        return Buffer.from(text.slice(4), 'base64').toString('utf8')
      }
      if (!text.startsWith(ENC1_PREFIX)) {
        throw new Error('Secret was encrypted with safeStorage — unavailable in node host')
      }
      return decryptEnc1(key, buffer)
    }
  }
}
