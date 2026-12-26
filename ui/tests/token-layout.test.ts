import { describe, expect, it } from 'vitest'
import {
  CHIP_CHAR,
  applyDisplayEdit,
  displayIndexToReal,
  expandDisplayRange,
  layoutLinkText,
  realIndexToDisplay,
  realTextForDisplayRange,
  splitLinkTokens
} from '../renderer/src/components/token-layout'

const REAL = 'a kanban:task:c-1 b session:s-2 c'
const THREE = (): number => 3

describe('layoutLinkText', () => {
  it('replaces each token with a nbsp run, copies other chars', () => {
    const { display, spans } = layoutLinkText(REAL, THREE)
    expect(display).toBe(`a ${CHIP_CHAR.repeat(3)} b ${CHIP_CHAR.repeat(3)} c`)
    expect(spans).toEqual([
      { raw: 'kanban:task:c-1', realStart: 2, realEnd: 17, displayStart: 2, displayEnd: 5 },
      { raw: 'session:s-2', realStart: 20, realEnd: 31, displayStart: 8, displayEnd: 11 }
    ])
  })

  it('uses at least one char per token', () => {
    const { display, spans } = layoutLinkText('x kanban:task:c-1', () => 0)
    expect(display).toBe(`x ${CHIP_CHAR}`)
    expect(spans[0]?.displayEnd - spans[0]?.displayStart).toBe(1)
  })

  it('is repeatable (no lastIndex leak)', () => {
    const a = layoutLinkText(REAL, THREE)
    const b = layoutLinkText(REAL, THREE)
    expect(b).toEqual(a)
  })
})

describe('index mapping', () => {
  const spans = layoutLinkText(REAL, THREE).spans

  it('maps display to real inside and outside a chip', () => {
    expect(displayIndexToReal(2, spans)).toBe(2)
    expect(displayIndexToReal(4, spans)).toBe(2)
    expect(displayIndexToReal(5, spans)).toBe(17)
    expect(displayIndexToReal(6, spans)).toBe(18)
    expect(displayIndexToReal(8, spans)).toBe(20)
    expect(displayIndexToReal(11, spans)).toBe(31)
    expect(displayIndexToReal(12, spans)).toBe(32)
  })

  it('maps real to display inside and outside a token', () => {
    expect(realIndexToDisplay(2, spans)).toBe(2)
    expect(realIndexToDisplay(16, spans)).toBe(2)
    expect(realIndexToDisplay(17, spans)).toBe(5)
    expect(realIndexToDisplay(18, spans)).toBe(6)
    expect(realIndexToDisplay(20, spans)).toBe(8)
    expect(realIndexToDisplay(31, spans)).toBe(11)
    expect(realIndexToDisplay(32, spans)).toBe(12)
  })
})

describe('expandDisplayRange', () => {
  const spans = layoutLinkText(REAL, THREE).spans

  it('caret inside a chip expands to the whole chip', () => {
    expect(expandDisplayRange(2, 2, spans)).toEqual({ start: 2, end: 5 })
    expect(expandDisplayRange(4, 4, spans)).toEqual({ start: 2, end: 5 })
  })

  it('caret at displayEnd is after the chip', () => {
    expect(expandDisplayRange(5, 5, spans)).toEqual({ start: 5, end: 5 })
    expect(expandDisplayRange(11, 11, spans)).toEqual({ start: 11, end: 11 })
  })

  it('range clips a chip on both sides', () => {
    expect(expandDisplayRange(4, 7, spans)).toEqual({ start: 2, end: 7 })
  })

  it('plain caret in text stays put', () => {
    expect(expandDisplayRange(6, 6, spans)).toEqual({ start: 6, end: 6 })
  })
})

describe('applyDisplayEdit', () => {
  const { spans } = layoutLinkText(REAL, THREE)

  it('backspace of one nbsp inside a chip removes the whole token', () => {
    const { value, caretReal } = applyDisplayEdit(REAL, spans, { start: 4, end: 5, insert: '' })
    expect(value).toBe('a  b session:s-2 c')
    expect(caretReal).toBe(2)
  })

  it('typing a letter inside a chip replaces the token', () => {
    const { value, caretReal } = applyDisplayEdit(REAL, spans, { start: 3, end: 3, insert: 'x' })
    expect(value).toBe('a x b session:s-2 c')
    expect(caretReal).toBe(3)
  })

  it('a range clipping a chip deletes the chip plus outside chars', () => {
    const { value } = applyDisplayEdit(REAL, spans, { start: 4, end: 7, insert: '' })
    expect(value).toBe('a  session:s-2 c')
  })

  it('insert outside tokens is plain', () => {
    const { value, caretReal } = applyDisplayEdit(REAL, spans, { start: 7, end: 7, insert: '!' })
    expect(value).toBe('a kanban:task:c-1 b! session:s-2 c')
    expect(caretReal).toBe(20)
  })

  it('pasted text containing a token is stored intact', () => {
    const insert = 'see kanban:task:c-9 now'
    const { value } = applyDisplayEdit('a b', layoutLinkText('a b', THREE).spans, { start: 0, end: 0, insert })
    expect(value).toBe(`${insert}a b`)
    expect(value).toContain('kanban:task:c-9')
  })
})

describe('realTextForDisplayRange', () => {
  const { spans } = layoutLinkText(REAL, THREE)

  it('partial selection inside a chip copies the whole token', () => {
    expect(realTextForDisplayRange(REAL, spans, 2, 3)).toBe('kanban:task:c-1')
  })

  it('selection over a chip and outside chars copies them all', () => {
    expect(realTextForDisplayRange(REAL, spans, 4, 7)).toBe('kanban:task:c-1 b')
  })

  it('selection outside tokens is copied as-is', () => {
    expect(realTextForDisplayRange(REAL, spans, 5, 8)).toBe(' b ')
  })
})

describe('splitLinkTokens', () => {
  it('splits tokens outside code', () => {
    expect(splitLinkTokens('a session:s-1 b')).toEqual([
      { kind: 'text', text: 'a ' },
      { kind: 'session', id: 's-1' },
      { kind: 'text', text: ' b' }
    ])
  })

  it('ignores tokens inside inline code spans', () => {
    const text = '- `session:queue-clear` — clear\n- `session:queue-remove` — remove'
    expect(splitLinkTokens(text)).toEqual([{ kind: 'text', text }])
  })

  it('ignores tokens inside fenced code blocks', () => {
    const text = '```\nkanban:task:c-1\n```\nsession:s-2'
    expect(splitLinkTokens(text)).toEqual([
      { kind: 'text', text: '```\nkanban:task:c-1\n```\n' },
      { kind: 'session', id: 's-2' }
    ])
  })

  it('keeps a token after an unpaired backtick', () => {
    expect(splitLinkTokens('` session:s-1')).toEqual([
      { kind: 'text', text: '` ' },
      { kind: 'session', id: 's-1' }
    ])
  })
})