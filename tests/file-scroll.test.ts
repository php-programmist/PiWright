import { describe, expect, it } from 'vitest'
import type * as monaco from 'monaco-editor'
import {
  domScrollKey,
  editorScrollKey,
  peekDomScroll,
  peekEditorView,
  saveDomScroll,
  saveEditorView
} from '../src/renderer/src/views/files/file-scroll'

const fakeState = { scrollToTop: 0 } as unknown as monaco.editor.ICodeEditorViewState

describe('file-scroll', () => {
  it('peek returns undefined for a missing key', () => {
    expect(peekEditorView('nope')).toBeUndefined()
    expect(peekDomScroll('nope')).toBeUndefined()
  })

  it('saveEditorView then peek returns the same object; keys are isolated', () => {
    const keyA = editorScrollKey('p1', 'a.txt')
    const keyB = editorScrollKey('p1', 'b.txt')
    saveEditorView(keyA, fakeState)
    expect(peekEditorView(keyA)).toBe(fakeState)
    expect(peekEditorView(keyB)).toBeUndefined()
  })

  it('saveEditorView(null) does not remove a previously saved state', () => {
    const key = editorScrollKey('p2', 'c.txt')
    saveEditorView(key, fakeState)
    saveEditorView(key, null)
    expect(peekEditorView(key)).toBe(fakeState)
  })

  it('saveDomScroll / peekDomScroll roundtrip', () => {
    const key = domScrollKey('p3', 'd.md', 'md')
    saveDomScroll(key, 120.5, 30)
    expect(peekDomScroll(key)).toEqual({ top: 120.5, left: 30 })
  })

  it('saveDomScroll ignores NaN and negative values without overwriting', () => {
    const key = domScrollKey('p4', 'e.png', 'image')
    saveDomScroll(key, 50, 10)
    saveDomScroll(key, NaN, 0)
    saveDomScroll(key, -1, 0)
    expect(peekDomScroll(key)).toEqual({ top: 50, left: 10 })
  })
})