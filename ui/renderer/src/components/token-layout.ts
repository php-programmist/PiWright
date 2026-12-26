export const LINK_TOKEN_RE = /kanban:task:([A-Za-z0-9-]+)|session:([A-Za-z0-9-]+)/g

export const CHIP_CHAR = '\u00a0'

export type LinkSegment =
  | { kind: 'text'; text: string }
  | { kind: 'task'; id: string }
  | { kind: 'session'; id: string }

export function markdownCodeRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  let fence: { char: string; len: number; start: number } | null = null
  let pos = 0
  for (const line of text.split('\n')) {
    const lineEnd = pos + line.length
    const m = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (fence === null) {
      if (m !== null) fence = { char: m[1][0], len: m[1].length, start: pos }
    } else if (m !== null && m[1][0] === fence.char && m[1].length >= fence.len) {
      ranges.push([fence.start, lineEnd])
      fence = null
    }
    pos = lineEnd + 1
  }
  if (fence !== null) ranges.push([fence.start, text.length])
  const gaps: Array<[number, number]> = []
  let from = 0
  for (const [start, end] of ranges) {
    if (start > from) gaps.push([from, start])
    from = end
  }
  if (from < text.length) gaps.push([from, text.length])
  for (const [start, end] of gaps) inlineCodeRanges(text, start, end, ranges)
  return ranges
}

function inlineCodeRanges(text: string, from: number, to: number, out: Array<[number, number]>): void {
  let i = from
  while (i < to) {
    if (text[i] !== '`') {
      i++
      continue
    }
    let len = 0
    while (i + len < to && text[i + len] === '`') len++
    let close = -1
    let j = i + len
    while (j < to) {
      if (text[j] !== '`') {
        j++
        continue
      }
      let run = 0
      while (j + run < to && text[j + run] === '`') run++
      if (run === len) {
        close = j
        break
      }
      j += run
    }
    if (close === -1) {
      i += len
      continue
    }
    out.push([i, close + len])
    i = close + len
  }
}

function inRanges(ranges: Array<[number, number]>, index: number): boolean {
  return ranges.some(([start, end]) => index >= start && index < end)
}

export function splitLinkTokens(text: string): LinkSegment[] {
  const parts: LinkSegment[] = []
  const code = markdownCodeRanges(text)
  let last = 0
  for (const m of text.matchAll(LINK_TOKEN_RE)) {
    const start = m.index ?? 0
    if (inRanges(code, start)) continue
    if (start > last) parts.push({ kind: 'text', text: text.slice(last, start) })
    parts.push(m[1] !== undefined ? { kind: 'task', id: m[1] } : { kind: 'session', id: m[2] ?? '' })
    last = start + m[0].length
  }
  if (last < text.length) parts.push({ kind: 'text', text: text.slice(last) })
  return parts
}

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