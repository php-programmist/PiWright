/** parseCheckoutBlockedFiles: разбор stderr git о блокировке чекаута локальными изменениями. */
import { describe, expect, it } from 'vitest'
import { parseCheckoutBlockedFiles } from '../src/shared/checkout-problem'

describe('parseCheckoutBlockedFiles', () => {
  it('extracts the file list from a blocked checkout error', () => {
    const error = [
      'error: Your local changes to the following files would be overwritten by checkout:',
      '\tcore/.gitignore',
      '\tsrc/app.ts',
      'Please commit your changes or stash them before you switch branches.',
      'Aborting'
    ].join('\n')
    expect(parseCheckoutBlockedFiles(error)).toEqual(['core/.gitignore', 'src/app.ts'])
  })

  it('returns an empty list when git lists no files', () => {
    const error = [
      'error: Your local changes to the following files would be overwritten by checkout:',
      'Please commit your changes or stash them before you switch branches.'
    ].join('\n')
    expect(parseCheckoutBlockedFiles(error)).toEqual([])
  })

  it('handles the untracked-files variant', () => {
    const error = [
      'error: The following untracked working tree files would be overwritten by checkout:',
      '\ttmp.log',
      'Please move or remove them before you switch branches.'
    ].join('\n')
    expect(parseCheckoutBlockedFiles(error)).toEqual(['tmp.log'])
  })

  it('returns null for unrelated errors', () => {
    expect(parseCheckoutBlockedFiles("error: pathspec 'x' did not match any file(s)")).toBeNull()
    expect(parseCheckoutBlockedFiles('')).toBeNull()
  })

  it('stops the file list at the first non-tab line', () => {
    const error = [
      'error: Your local changes to the following files would be overwritten by checkout:',
      '\ta.txt',
      'Please commit your changes or stash them before you switch branches.',
      '\tnot-a-file.txt'
    ].join('\n')
    expect(parseCheckoutBlockedFiles(error)).toEqual(['a.txt'])
  })
})
