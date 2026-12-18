import {
  forwardRef,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import type { ProjectEntry } from '../../../shared/ipc-contracts'
import type { TokenSpan } from './token-layout'
import { truncateTitle, useSessionTitle, useTaskRef } from './LinkChips'
import { useT } from '../lib/i18n'
import {
  CHIP_CHAR,
  applyDisplayEdit,
  displayIndexToReal,
  layoutLinkText,
  realIndexToDisplay,
  realTextForDisplayRange
} from './token-layout'

/** Вычисленные стили textarea, которые надо скопировать в бэкдроп, чтобы текст
 *  совпал попиксельно (font, межбуквенные расстояния, padding, толщина рамки). */
const MIRRORED_PROPS = [
  'fontFamily',
  'fontSize',
  'fontWeight',
  'fontStyle',
  'lineHeight',
  'letterSpacing',
  'wordSpacing',
  'textIndent',
  'textTransform',
  'tabSize',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'borderTopWidth',
  'borderRightWidth',
  'borderBottomWidth',
  'borderLeftWidth',
  'boxSizing'
] as const

const PROBE_CHARS = 20

/** offsetWidth чипа (с padding+border) в nbsp-символы; +1 не даёт последнему глифу стать многоточием. */
function useChipMeasure(raw: string, nbspPx: number, onMeasured: (raw: string, chars: number) => void) {
  const ref = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (el === null || nbspPx <= 0) return
    onMeasured(raw, Math.ceil(el.offsetWidth / nbspPx) + 1)
  })
  return ref
}

function TaskTokenSlot({
  project,
  taskId,
  span,
  nbspPx,
  onMeasured
}: {
  project: ProjectEntry
  taskId: string
  span: TokenSpan
  nbspPx: number
  onMeasured: (raw: string, chars: number) => void
}): React.JSX.Element {
  const t = useT()
  const raw = `kanban:task:${taskId}`
  const ref = useTaskRef(project, taskId)
  const missing = ref === null
  const text = missing ? t('Task not found') : ref !== undefined ? truncateTitle(ref.title) : truncateTitle(taskId)
  const className = missing ? 'board-chip missing' : 'board-chip task'
  const measurerRef = useChipMeasure(raw, nbspPx, onMeasured)
  return (
    <span className="token-slot" data-display-start={span.displayStart} data-display-end={span.displayEnd}>
      {CHIP_CHAR.repeat(span.displayEnd - span.displayStart)}
      <span className={`${className} token-badge`}>{text}</span>
      <span ref={measurerRef} className={`${className} token-badge-measure`} aria-hidden>
        {text}
      </span>
    </span>
  )
}

function SessionTokenSlot({
  project,
  sessionId,
  span,
  nbspPx,
  onMeasured
}: {
  project: ProjectEntry
  sessionId: string
  span: TokenSpan
  nbspPx: number
  onMeasured: (raw: string, chars: number) => void
}): React.JSX.Element {
  const raw = `session:${sessionId}`
  const title = useSessionTitle(project, sessionId)
  const text = truncateTitle(title ?? sessionId.slice(0, 8))
  const measurerRef = useChipMeasure(raw, nbspPx, onMeasured)
  return (
    <span className="token-slot" data-display-start={span.displayStart} data-display-end={span.displayEnd}>
      {CHIP_CHAR.repeat(span.displayEnd - span.displayStart)}
      <span className="board-chip session token-badge">{text}</span>
      <span ref={measurerRef} className="board-chip session token-badge-measure" aria-hidden>
        {text}
      </span>
    </span>
  )
}

interface TokenFieldProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  project: ProjectEntry | null
}

/**
 * Textarea с живыми бейджами токенов-ссылок (kanban:task:c-xxxxxxxx, session:<id>):
 * DOM-текст поля — строка nbsp шириной с чип, бэкдроп лежит поверх. React value и
 * onChange — настоящие строки с токенами.
 */
export const TokenField = forwardRef<HTMLTextAreaElement, TokenFieldProps>(function TokenField(props, ref) {
  const { onScroll, onKeyDown, onChange, project, ...rest } = props
  const value = typeof rest.value === 'string' ? rest.value : ''
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const backdropRef = useRef<HTMLDivElement>(null)
  useImperativeHandle(ref, () => textareaRef.current as HTMLTextAreaElement, [])

  const [widths, setWidths] = useState<ReadonlyMap<string, number>>(new Map())
  const [nbspPx, setNbspPx] = useState(0)
  const pendingCaretRef = useRef<{ start: number; end: number } | null>(null)
  const prevValueRef = useRef(value)
  const prevDisplayRef = useRef('')
  const prevSpansRef = useRef<TokenSpan[]>([])
  const mountedRef = useRef(false)
  const handledInputRef = useRef(false)
  const ownUpdateRef = useRef(false)
  const undoRef = useRef<{ value: string; caret: number }[]>([])
  const redoRef = useRef<{ value: string; caret: number }[]>([])

  const charsForRaw = useCallback((raw: string): number => widths.get(raw) ?? raw.length, [widths])
  const layout = useMemo(() => layoutLinkText(value, charsForRaw), [value, charsForRaw])

  const handleMeasured = useCallback((raw: string, chars: number): void => {
    setWidths((prev) => {
      if (prev.get(raw) === chars) return prev
      const next = new Map(prev)
      next.set(raw, chars)
      return next
    })
  }, [])

  useLayoutEffect(() => {
    const ta = textareaRef.current
    const backdrop = backdropRef.current
    if (ta === null || backdrop === null) return
    const cs = getComputedStyle(ta)
    for (const prop of MIRRORED_PROPS) {
      backdrop.style[prop] = cs[prop as keyof CSSStyleDeclaration] as string
    }
    backdrop.style.borderStyle = 'solid'
    backdrop.style.borderColor = 'transparent'
    const probe = backdrop.querySelector<HTMLElement>('.token-nbsp-probe')
    const px = probe !== null ? probe.offsetWidth / PROBE_CHARS : 0
    if (px > 0 && px !== nbspPx) setNbspPx(px)
  })

  useLayoutEffect(() => {
    const ta = textareaRef.current
    if (ta === null) return
    const caret = pendingCaretRef.current
    if (caret !== null) {
      pendingCaretRef.current = null
      ta.setSelectionRange(realIndexToDisplay(caret.start, layout.spans), realIndexToDisplay(caret.end, layout.spans))
    } else if (mountedRef.current && prevValueRef.current === value && prevDisplayRef.current !== layout.display) {
      const start = displayIndexToReal(ta.selectionStart, prevSpansRef.current)
      const end = displayIndexToReal(ta.selectionEnd, prevSpansRef.current)
      const nextStart = realIndexToDisplay(start, layout.spans)
      const nextEnd = realIndexToDisplay(end, layout.spans)
      if (nextStart !== ta.selectionStart || nextEnd !== ta.selectionEnd) ta.setSelectionRange(nextStart, nextEnd)
    }
    if (mountedRef.current && !ownUpdateRef.current && prevValueRef.current !== value) {
      undoRef.current = []
      redoRef.current = []
    }
    ownUpdateRef.current = false
    mountedRef.current = true
    prevValueRef.current = value
    prevDisplayRef.current = layout.display
    prevSpansRef.current = layout.spans
  })

  const emit = (nextValue: string, caretReal: number, recordHistory = true): void => {
    const ta = textareaRef.current
    if (nextValue === value) {
      if (ta !== null) {
        const pos = realIndexToDisplay(caretReal, layout.spans)
        ta.setSelectionRange(pos, pos)
      }
      return
    }
    if (recordHistory) {
      const caret = ta !== null ? displayIndexToReal(ta.selectionStart, layout.spans) : 0
      undoRef.current.push({ value, caret })
      if (undoRef.current.length > 100) undoRef.current.shift()
      redoRef.current = []
    }
    ownUpdateRef.current = true
    pendingCaretRef.current = { start: caretReal, end: caretReal }
    onChange?.({ target: { value: nextValue }, currentTarget: { value: nextValue } } as React.ChangeEvent<HTMLTextAreaElement>)
  }

  const applyEdit = (start: number, end: number, insert: string): void => {
    const { value: nextValue, caretReal } = applyDisplayEdit(value, layout.spans, { start, end, insert })
    if (nextValue === value) {
      const ta = textareaRef.current
      if (ta !== null && ta.value !== layout.display) ta.value = layout.display
      return
    }
    emit(nextValue, caretReal)
  }

  const applyHistory = (inputType: string): void => {
    const undo = inputType === 'historyUndo'
    const stack = undo ? undoRef.current : redoRef.current
    const other = undo ? redoRef.current : undoRef.current
    const item = stack.pop()
    if (item === undefined) return
    const ta = textareaRef.current
    const caret = ta !== null ? displayIndexToReal(ta.selectionStart, layout.spans) : value.length
    other.push({ value, caret })
    emit(item.value, item.caret, false)
  }

  const markHandled = (): void => {
    handledInputRef.current = true
    queueMicrotask(() => {
      handledInputRef.current = false
    })
  }

  const handleBeforeInput = (e: React.InputEvent<HTMLTextAreaElement>): void => {
    const ne = e.nativeEvent
    if (ne.isComposing) return
    const ta = textareaRef.current
    if (ta === null) return
    const start = ta.selectionStart
    const end = ta.selectionEnd
    switch (ne.inputType) {
      case 'insertText':
      case 'insertFromPaste': {
        if (ne.data === null) return
        e.preventDefault()
        markHandled()
        applyEdit(start, end, ne.data)
        return
      }
      case 'insertLineBreak': {
        e.preventDefault()
        markHandled()
        applyEdit(start, end, '\n')
        return
      }
      case 'deleteContentBackward': {
        if (start === 0 && start === end) return
        e.preventDefault()
        markHandled()
        applyEdit(start === end ? start - 1 : start, end, '')
        return
      }
      case 'deleteContentForward': {
        if (start === end && end >= layout.display.length) return
        e.preventDefault()
        markHandled()
        applyEdit(start, start === end ? end + 1 : end, '')
        return
      }
      case 'historyUndo':
      case 'historyRedo':
        // Browser undo restores nbsp runs, not kanban:task:/session: tokens.
        e.preventDefault()
        markHandled()
        applyHistory(ne.inputType)
        return
      default:
        return
    }
  }

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>): void => {
    if (handledInputRef.current) return
    const ta = e.currentTarget
    const newDisplay = ta.value
    if (newDisplay === layout.display) return
    const oldLen = layout.display.length
    const newLen = newDisplay.length
    const caret = ta.selectionStart
    if (newLen < oldLen) {
      applyEdit(caret, caret + (oldLen - newLen), '')
      return
    }
    if (newLen > oldLen) {
      const pos = caret - (newLen - oldLen)
      applyEdit(pos, pos, newDisplay.slice(pos, pos + newLen - oldLen))
      return
    }
    let a = 0
    while (a < oldLen && a < newLen && layout.display[a] === newDisplay[a]) a++
    let b = 0
    while (b < oldLen - a && b < newLen - a && layout.display[oldLen - 1 - b] === newDisplay[newLen - 1 - b]) b++
    applyEdit(a, oldLen - b, newDisplay.slice(a, newLen - b))
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    const ta = textareaRef.current
    if (ta !== null && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const right = e.key === 'ArrowRight'
      const pos = right ? ta.selectionEnd : ta.selectionStart
      const anchor = right ? ta.selectionStart : ta.selectionEnd
      let jump: number | null = null
      for (const span of layout.spans) {
        if (right) {
          if (pos < span.displayEnd && pos + 1 >= span.displayStart) {
            jump = span.displayEnd
            break
          }
        } else if (pos > span.displayStart && pos - 1 < span.displayEnd) {
          jump = span.displayStart
          break
        }
      }
      if (jump !== null) {
        e.preventDefault()
        if (e.shiftKey) ta.setSelectionRange(Math.min(anchor, jump), Math.max(anchor, jump))
        else ta.setSelectionRange(jump, jump)
      }
    }
    onKeyDown?.(e)
  }

  const putClipboard = (e: React.ClipboardEvent<HTMLTextAreaElement>): string | null => {
    const ta = textareaRef.current
    if (ta === null) return null
    const text = realTextForDisplayRange(value, layout.spans, ta.selectionStart, ta.selectionEnd)
    e.preventDefault()
    e.clipboardData.setData('text/plain', text)
    return text
  }

  const handleCopy = (e: React.ClipboardEvent<HTMLTextAreaElement>): void => {
    putClipboard(e)
  }

  const handleCut = (e: React.ClipboardEvent<HTMLTextAreaElement>): void => {
    const ta = textareaRef.current
    if (ta === null || putClipboard(e) === null) return
    markHandled()
    applyEdit(ta.selectionStart, ta.selectionEnd, '')
  }

  const syncScroll = (e: React.UIEvent<HTMLTextAreaElement>): void => {
    const backdrop = backdropRef.current
    if (backdrop !== null) {
      backdrop.scrollTop = e.currentTarget.scrollTop
      backdrop.scrollLeft = e.currentTarget.scrollLeft
    }
    onScroll?.(e)
  }

  const backdropNodes: React.JSX.Element[] = []
  let last = 0
  layout.spans.forEach((span, i) => {
    if (span.displayStart > last) backdropNodes.push(<span key={`t${i}`}>{layout.display.slice(last, span.displayStart)}</span>)
    if (project !== null) {
      backdropNodes.push(
        span.raw.startsWith('session:') ? (
          <SessionTokenSlot
            key={i}
            project={project}
            sessionId={span.raw.slice('session:'.length)}
            span={span}
            nbspPx={nbspPx}
            onMeasured={handleMeasured}
          />
        ) : (
          <TaskTokenSlot key={i} project={project} taskId={span.raw.slice('kanban:task:'.length)} span={span} nbspPx={nbspPx} onMeasured={handleMeasured} />
        )
      )
    }
    last = span.displayEnd
  })
  if (last < layout.display.length) backdropNodes.push(<span key="tail">{layout.display.slice(last)}</span>)

  return (
    <div className="token-field" data-real={value}>
      <textarea
        ref={textareaRef}
        {...rest}
        value={layout.display}
        onChange={handleChange}
        onBeforeInput={handleBeforeInput}
        onKeyDown={handleKeyDown}
        onCopy={handleCopy}
        onCut={handleCut}
        onScroll={syncScroll}
      />
      <div ref={backdropRef} className="token-backdrop" aria-hidden>
        <span className="token-badge-measure token-nbsp-probe" aria-hidden>
          {CHIP_CHAR.repeat(PROBE_CHARS)}
        </span>
        {backdropNodes}
        {layout.display.endsWith('\n') ? '\u200b' : null}
      </div>
    </div>
  )
})