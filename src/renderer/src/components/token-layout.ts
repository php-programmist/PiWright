export const LINK_TOKEN_RE = /kanban:task:([A-Za-z0-9-]+)|session:([A-Za-z0-9-]+)/g

export const CHIP_CHAR = '\u00a0'

export type TokenSpan = {
  raw: string
  realStart: number
  realEnd: number
  displayStart: number
  displayEnd: number
}

export function layoutLinkText(real: string, charsForRaw: (raw: string) => number): { display: string; spans: TokenSpan[] } {
  const re = new RegExp(LINK_TOKEN_RE.source, 'g')
  const spans: TokenSpan[] = []
  let display = ''
  let last = 0
  for (const m of real.matchAll(re)) {
    const start = m.index ?? 0
    if (start > last) display += real.slice(last, start)
    const displayStart = display.length
    display += CHIP_CHAR.repeat(Math.max(1, charsForRaw(m[0])))
    spans.push({ raw: m[0], realStart: start, realEnd: start + m[0].length, displayStart, displayEnd: display.length })
    last = start + m[0].length
  }
  if (last < real.length) display += real.slice(last)
  return { display, spans }
}

/** Индекс в display → индекс в real. Внутри чипа — realStart; на displayEnd — realEnd; в зазоре — 1:1 со смещением. */
export function displayIndexToReal(index: number, spans: TokenSpan[]): number {
  for (const span of spans) {
    if (index >= span.displayStart && index < span.displayEnd) return span.realStart
    if (index === span.displayEnd) return span.realEnd
    if (index < span.displayStart) return index - (span.displayStart - span.realStart)
  }
  const last = spans.length > 0 ? spans[spans.length - 1] : undefined
  return last !== undefined ? index - (last.displayEnd - last.realEnd) : index
}

/** Индекс в real → индекс в display. Внутри токена — displayStart; на realEnd — displayEnd. */
export function realIndexToDisplay(index: number, spans: TokenSpan[]): number {
  for (const span of spans) {
    if (index >= span.realStart && index < span.realEnd) return span.displayStart
    if (index === span.realEnd) return span.displayEnd
    if (index < span.realStart) return index + (span.displayStart - span.realStart)
  }
  const last = spans.length > 0 ? spans[spans.length - 1] : undefined
  return last !== undefined ? index + (last.displayEnd - last.realEnd) : index
}

/** Каретка внутри чипа расширяется до всего чипа; диапазон захватывает все чипы, с которыми пересекается строго. */
export function expandDisplayRange(start: number, end: number, spans: TokenSpan[]): { start: number; end: number } {
  if (start === end) {
    for (const span of spans) {
      if (start >= span.displayStart && start < span.displayEnd) return { start: span.displayStart, end: span.displayEnd }
    }
    return { start, end }
  }
  let s = start
  let e = end
  for (const span of spans) {
    if (s < span.displayEnd && e > span.displayStart) {
      if (span.displayStart < s) s = span.displayStart
      if (span.displayEnd > e) e = span.displayEnd
    }
  }
  return { start: s, end: e }
}

export function applyDisplayEdit(
  real: string,
  spans: TokenSpan[],
  edit: { start: number; end: number; insert: string }
): { value: string; caretReal: number } {
  const { start, end } = expandDisplayRange(edit.start, edit.end, spans)
  const realStart = displayIndexToReal(start, spans)
  const realEnd = displayIndexToReal(end, spans)
  return {
    value: real.slice(0, realStart) + edit.insert + real.slice(realEnd),
    caretReal: realStart + edit.insert.length
  }
}

export function realTextForDisplayRange(real: string, spans: TokenSpan[], start: number, end: number): string {
  const { start: s, end: e } = expandDisplayRange(start, end, spans)
  return real.slice(displayIndexToReal(s, spans), displayIndexToReal(e, spans))
}