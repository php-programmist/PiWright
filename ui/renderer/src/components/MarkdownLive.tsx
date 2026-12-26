/** Markdown live-preview в стиле Obsidian (фича 29): блоки рендерятся, клик по блоку
 *  открывает его исходник в textarea, уход фокуса/Escape/Ctrl+S — запись в файл. */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ProjectEntry } from '../../../shared/ipc-contracts'
import { joinMarkdownDoc, markdownTargetAtLine, splitMarkdownDoc } from '../../../shared/markdown-blocks'
import { continueListItem } from '../../../shared/markdown-enter'
import { useFilesStore } from '../stores/files'
import { projectKey } from '../stores/sessions'
import { domScrollKey, peekDomScroll, saveDomScroll } from '../views/files/file-scroll'
import { Markdown } from './Markdown'

function flashElement(root: HTMLElement, blockIndex: number, lineInPiece: number): HTMLElement | null {
  const block = root.querySelector<HTMLElement>(`[data-md-block="${blockIndex}"]`)
  if (block === null) return null
  let best: HTMLElement | null = null
  let bestSpan = Infinity
  for (const node of block.querySelectorAll<HTMLElement>('[data-md-line]')) {
    const start = Number(node.dataset.mdLine)
    const end = Number(node.dataset.mdLineEnd)
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue
    if (lineInPiece < start || lineInPiece > end) continue
    const span = end - start
    if (span < bestSpan) {
      best = node
      bestSpan = span
    }
  }
  return best ?? block
}

function offsetOfLine(text: string, lineInPiece: number): number {
  if (lineInPiece <= 1) return 0
  let line = 1
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) !== 10) continue
    line++
    if (line === lineInPiece) return i + 1
  }
  return text.length
}

interface MarkdownLiveProps {
  project: ProjectEntry
  path: string
  content: string
  wordWrap: boolean
}

export function MarkdownLive({ project, path, content, wordWrap }: MarkdownLiveProps): React.JSX.Element {
  const doc = useMemo(() => splitMarkdownDoc(content), [content])
  const [activeIdx, setActiveIdx] = useState<number | null>(null)
  const [draft, setDraft] = useState('')
  const activeRef = useRef<number | null>(null)
  const draftRef = useRef('')
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const caretRef = useRef<number | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const flashElRef = useRef<HTMLElement | null>(null)
  const saveContent = useFilesStore((s) => s.saveContent)
  const jump = useFilesStore((s) => (s.jump?.path === path ? s.jump : null))
  const loaded = useFilesStore((s) => s.contents[path] !== undefined)
  const scrollKey = domScrollKey(projectKey(project), path, 'md')
  const scrollRestoredRef = useRef(false)

  const restoreScroll = useCallback((): void => {
    const el = rootRef.current
    if (el === null) return
    const saved = peekDomScroll(scrollKey)
    if (saved === undefined) {
      scrollRestoredRef.current = true
      return
    }
    el.scrollTop = saved.top
    el.scrollLeft = saved.left
    const topStuck = saved.top > 0 && el.scrollTop === 0
    const leftStuck = saved.left > 0 && el.scrollLeft === 0
    scrollRestoredRef.current = !topStuck && !leftStuck
  }, [scrollKey])

  useLayoutEffect(() => {
    if (!loaded || scrollRestoredRef.current) return
    restoreScroll()
  }, [loaded, doc, scrollKey, restoreScroll])

  useLayoutEffect(() => {
    return () => {
      const el = rootRef.current
      if (el !== null && scrollRestoredRef.current) saveDomScroll(scrollKey, el.scrollTop, el.scrollLeft)
    }
  }, [scrollKey])

  useLayoutEffect(() => {
    const pos = caretRef.current
    if (pos === null) return
    caretRef.current = null
    textareaRef.current?.setSelectionRange(pos, pos)
  }, [draft])

  useEffect(() => {
    activeRef.current = activeIdx
  }, [activeIdx])
  useEffect(() => {
    draftRef.current = draft
  }, [draft])

  const commit = (): void => {
    const idx = activeRef.current
    if (idx === null) return
    activeRef.current = null
    setActiveIdx(null)
    const next = draftRef.current
    if (next === doc.blocks[idx]) return
    const blocks = doc.blocks.slice()
    blocks[idx] = next
    const text = joinMarkdownDoc({ ...doc, blocks })
    if (text !== content) void saveContent(project, path, text)
  }

  const startEdit = (i: number): void => {
    setDraft(doc.blocks[i])
    setActiveIdx(i)
  }

  useEffect(() => {
    if (!loaded || jump === null) return
    const target = markdownTargetAtLine(doc, jump.line)
    const root = rootRef.current
    if (target === null || root === null) {
      useFilesStore.getState().clearJump()
      return
    }
    const el =
      target.kind === 'front'
        ? root.querySelector<HTMLElement>('.md-frontmatter')
        : flashElement(root, target.index, target.lineInPiece)
    if (el === null) return
    flashElRef.current?.classList.remove('md-flash')
    if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current)
    if (el instanceof HTMLTextAreaElement) {
      const pos = offsetOfLine(el.value, target.lineInPiece)
      el.focus()
      el.setSelectionRange(pos, pos)
    } else {
      el.tabIndex = -1
      el.focus({ preventScroll: true })
    }
    el.scrollIntoView({ block: 'center', inline: 'nearest' })
    el.classList.remove('md-flash')
    void el.offsetWidth
    el.classList.add('md-flash')
    flashElRef.current = el
    flashTimerRef.current = setTimeout(() => {
      el.classList.remove('md-flash')
      if (flashElRef.current === el) flashElRef.current = null
      flashTimerRef.current = null
    }, 2000)
    useFilesStore.getState().clearJump()
  }, [loaded, jump, content, doc])

  useEffect(() => {
    return () => {
      if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current)
      flashElRef.current?.classList.remove('md-flash')
    }
  }, [])

  const toggleCheckbox = (i: number, line: number): void => {
    const lines = doc.blocks[i].split('\n')
    const idx = line - 1
    const target = lines[idx]
    if (target === undefined) return
    const m = /^\s*(?:[-*+]|\d{1,9}[.)])\s+\[[ xX]\]/
    if (!m.test(target)) return
    lines[idx] = target.replace(/^(\s*(?:[-*+]|\d{1,9}[.)])\s+\[)([ xX])(\])/, (_, a, c, b) => `${a}${c === ' ' ? 'x' : ' '}${b}`)
    const blocks = doc.blocks.slice()
    blocks[i] = lines.join('\n')
    const text = joinMarkdownDoc({ ...doc, blocks })
    if (text !== content) void saveContent(project, path, text)
  }

  return (
    <div
      ref={rootRef}
      className={`md-live${wordWrap ? ' wrap' : ''}`}
      onScroll={() => {
        if (!scrollRestoredRef.current) return
        const el = rootRef.current
        if (el !== null) saveDomScroll(scrollKey, el.scrollTop, el.scrollLeft)
      }}
      onMouseDown={() => {
        if (activeRef.current !== null) commit()
      }}
    >
      {doc.frontMatter !== null && <pre className="md-frontmatter">{doc.frontMatter.replace(/\n+$/, '')}</pre>}
      {doc.blocks.map((block, i) =>
        i === activeIdx ? (
          <textarea
            key={i}
            ref={textareaRef}
            data-md-block={i}
            className="md-edit"
            value={draft}
            autoFocus
            onMouseDown={(e) => e.stopPropagation()}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                commit()
              } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                e.preventDefault()
                commit()
              } else if (
                e.key === 'Enter' &&
                !e.shiftKey &&
                !e.altKey &&
                !e.ctrlKey &&
                !e.metaKey &&
                !e.nativeEvent.isComposing
              ) {
                const el = e.currentTarget
                const next = continueListItem(draft, el.selectionStart ?? 0, el.selectionEnd ?? 0)
                if (next === null) return
                e.preventDefault()
                caretRef.current = next.caret
                setDraft(next.text)
              }
            }}
          />
        ) : (
          <div
            key={i}
            data-md-block={i}
            className="md-block"
            onMouseDown={(e) => {
              e.preventDefault()
              e.stopPropagation()
              if (activeRef.current !== null) commit()
              startEdit(i)
            }}
          >
            <Markdown
              text={block.replace(/\s+$/, '')}
              onToggleCheckbox={(line) => toggleCheckbox(i, line)}
              project={project}
              imageBase={path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''}
            />
          </div>
        )
      )}
    </div>
  )
}
