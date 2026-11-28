/** Кодек секретов поверх Electron safeStorage. Windows — DPAPI всегда доступен. Linux —
 *  libsecret/kwallet; без keyring safeStorage.encryptString бросает — фолбэк basic_text:
 *  base64 с префиксом 'b64:' (файл в userData, не в облаке; читается только этим юзером).
 *  Расшифровка понимает три формата: без префикса — safeStorage, с 'b64:' — фолбэк
 *  (keyring мог появиться после записи фолбэка), с 'enc1:' — файловый кодек headless
 *  (общий формат, ключ из secrets.key того же userData; см. enc1.ts). В headless-хосте
 *  (чистый node, веб-режим) safeStorage недоступен — там используется только файловый кодек.
 *  Модуль 'electron' резолвится лениво (см. electron-optional): статический импорт убил бы
 *  общий чанк в чистом node (MODULE_NOT_FOUND). */
import { existsSync, readFileSync } from 'node:fs'
import { optionalElectron } from '../electron-optional'
import { decryptEnc1, ENC1_KEY_BYTES } from './enc1'

/** Минимальный интерфейс safeStorage (инжектится в тестах). */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(value: string): Buffer
  decryptString(buffer: Buffer): string
}

const FALLBACK_PREFIX = 'b64:'

export interface SecretCodec {
  encrypt(value: string): Buffer
  decrypt(buffer: Buffer): string
}

/** Ключ 'enc1:' читается лениво и кэшируется: файла может не быть до первой записи headless. */
function createEnc1KeyReader(keyFile: string): () => Buffer {
  let cached: Buffer | null = null
  return () => {
    if (cached !== null) return cached
    if (!existsSync(keyFile)) {
      throw new Error(`Secret was encrypted with the file codec (enc1:) — key file is missing: ${keyFile}`)
    }
    const key = readFileSync(keyFile)
    if (key.length !== ENC1_KEY_BYTES) {
      throw new Error(`Secret key file has wrong length (${key.length} bytes, expected ${ENC1_KEY_BYTES}): ${keyFile}`)
    }
    cached = key
    return cached
  }
}

export function createSecretCodec(safe?: SafeStorageLike, enc1KeyFile?: string): SecretCodec {
  const storage = safe ?? optionalElectron()?.safeStorage
  const readEnc1Key = enc1KeyFile === undefined ? null : createEnc1KeyReader(enc1KeyFile)
  return {
    encrypt(value: string): Buffer {
      if (storage !== undefined && storage.isEncryptionAvailable()) return storage.encryptString(value)
      return Buffer.from(FALLBACK_PREFIX + Buffer.from(value, 'utf8').toString('base64'), 'utf8')
    },
    decrypt(buffer: Buffer): string {
      const text = buffer.toString('utf8')
      if (text.startsWith(FALLBACK_PREFIX)) {
        return Buffer.from(text.slice(FALLBACK_PREFIX.length), 'base64').toString('utf8')
      }
      if (text.startsWith('enc1:')) {
        if (readEnc1Key === null) throw new Error('Secret was encrypted with the file codec (enc1:) — no key file configured')
        return decryptEnc1(readEnc1Key(), buffer)
      }
      if (storage === undefined) throw new Error('Secret was encrypted with safeStorage — unavailable in node host')
      return storage.decryptString(buffer)
    }
  }
}
