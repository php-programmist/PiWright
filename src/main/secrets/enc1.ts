/** Формат 'enc1:' — общий для десктопного и headless-кодека секретов: AES-256-GCM,
 *  тело base64(iv ‖ authTag ‖ ciphertext) с префиксом. Ключ — 32 байта (secrets.key в
 *  userData); десктоп и headless с одним userData читают секреты друг друга. */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

export const ENC1_PREFIX = 'enc1:'
export const ENC1_KEY_BYTES = 32

const IV_BYTES = 12
const TAG_BYTES = 16

export function encryptEnc1(key: Buffer, value: string): Buffer {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  const body = Buffer.concat([iv, cipher.getAuthTag(), encrypted])
  return Buffer.from(ENC1_PREFIX + body.toString('base64'), 'utf8')
}

export function decryptEnc1(key: Buffer, buffer: Buffer): string {
  const text = buffer.toString('utf8')
  if (!text.startsWith(ENC1_PREFIX)) {
    throw new Error('Secret blob is not in the enc1: format')
  }
  const body = Buffer.from(text.slice(ENC1_PREFIX.length), 'base64')
  if (body.length < IV_BYTES + TAG_BYTES) throw new Error('Corrupted secret blob')
  const iv = body.subarray(0, IV_BYTES)
  const tag = body.subarray(IV_BYTES, IV_BYTES + TAG_BYTES)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(body.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8')
}
