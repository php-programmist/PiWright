import { describe, expect, it } from 'vitest'
import { base64FromBytes, base64FromBytesAsync } from '../shared/attachments'

function bytesOf(length: number): Uint8Array {
  const bytes = new Uint8Array(length)
  for (let i = 0; i < length; i += 1) bytes[i] = i % 251
  return bytes
}

describe('base64FromBytesAsync', () => {
  it.each([0, 1, 2, 3, 4, 32766, 32767, 8 * 32766 + 1])('matches base64FromBytes for length %i', async (length) => {
    const bytes = bytesOf(length)
    await expect(base64FromBytesAsync(bytes)).resolves.toBe(base64FromBytes(bytes))
  })
})
