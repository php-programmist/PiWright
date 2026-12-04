import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ProjectEntry } from '../../../shared/ipc-contracts'
import { clipFromFrameRect, lastRect, rectOfDrag, undoShape, type DrawShape } from '../../../shared/draw-frame'
import { injectAttachment } from '../lib/attachment-inject'
import { useT } from '../lib/i18n'

const STROKE = '#e23b3b'
const MIN_DRAG = 3

export interface DrawSession {
  tabId: string
  src: string
  width: number
  height: number
  multiplier: number
}

function paintShapes(ctx: CanvasRenderingContext2D, shapes: readonly DrawShape[]): void {
  ctx.save()
  ctx.strokeStyle = STROKE
  ctx.fillStyle = STROKE
  ctx.lineWidth = 3
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.font = '20px sans-serif'
  for (const shape of shapes) {
    if (shape.kind === 'rect') {
      ctx.strokeRect(shape.x, shape.y, shape.w, shape.h)
    } else if (shape.kind === 'arrow') {
      const angle = Math.atan2(shape.y2 - shape.y1, shape.x2 - shape.x1)
      const head = 14
      ctx.beginPath()
      ctx.moveTo(shape.x1, shape.y1)
      ctx.lineTo(shape.x2, shape.y2)
      ctx.stroke()
      ctx.beginPath()
      ctx.moveTo(shape.x2, shape.y2)
      ctx.lineTo(shape.x2 - head * Math.cos(angle - Math.PI / 6), shape.y2 - head * Math.sin(angle - Math.PI / 6))
      ctx.lineTo(shape.x2 - head * Math.cos(angle + Math.PI / 6), shape.y2 - head * Math.sin(angle + Math.PI / 6))
      ctx.closePath()
      ctx.fill()
    } else if (shape.kind === 'pen' && shape.points.length > 1) {
      ctx.beginPath()
      ctx.moveTo(shape.points[0]?.x ?? 0, shape.points[0]?.y ?? 0)
      for (const point of shape.points.slice(1)) ctx.lineTo(point.x, point.y)
      ctx.stroke()
    } else if (shape.kind === 'text') {
      ctx.fillText(shape.text, shape.x, shape.y)
    }
  }
  ctx.restore()
}

function framePoint(canvas: HTMLCanvasElement, clientX: number, clientY: number): { x: number; y: number } {
  const box = canvas.getBoundingClientRect()
  const sx = box.width > 0 ? canvas.width / box.width : 1
  const sy = box.height > 0 ? canvas.height / box.height : 1
  return { x: (clientX - box.left) * sx, y: (clientY - box.top) * sy }
}

export function DrawOverlay({
  session,
  project,
  onClose
}: {
  session: DrawSession
  project: ProjectEntry | null
  onClose: () => void
}): React.JSX.Element {
  const t = useT()
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const shapesRef = useRef<DrawShape[]>([])
  const textRef = useRef<{ x: number; y: number; text: string } | null>(null)
  const dragRef = useRef<{ x: number; y: number; points: Array<{ x: number; y: number }> } | null>(null)
  const [tool, setTool] = useState<'rect' | 'arrow' | 'pen' | 'text'>('rect')
  const [shapes, setShapes] = useState<DrawShape[]>([])
  const [live, setLive] = useState<DrawShape | null>(null)
  const [textDraft, setTextDraft] = useState<{ x: number; y: number; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    shapesRef.current = shapes
  }, [shapes])
  useEffect(() => {
    textRef.current = textDraft
  }, [textDraft])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      if (textRef.current !== null) {
        textRef.current = null
        setTextDraft(null)
        return
      }
      onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  useEffect(() => {
    const canvas = canvasRef.current
    const ctx = canvas?.getContext('2d')
    if (canvas === null || ctx === null || ctx === undefined) return
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    paintShapes(ctx, shapes)
    if (live !== null) paintShapes(ctx, [live])
  }, [shapes, live])

  const commitText = (): void => {
    const draft = textRef.current
    if (draft === null) return
    textRef.current = null
    setTextDraft(null)
    const text = draft.text.trim()
    if (text === '') return
    const next: DrawShape[] = [...shapesRef.current, { kind: 'text', x: draft.x, y: draft.y, text }]
    shapesRef.current = next
    setShapes(next)
  }

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    if (busy) return
    const point = framePoint(e.currentTarget, e.clientX, e.clientY)
    if (tool === 'text') {
      commitText()
      const draft = { x: point.x, y: point.y, text: '' }
      textRef.current = draft
      setTextDraft(draft)
      return
    }
    commitText()
    dragRef.current = { x: point.x, y: point.y, points: [point] }
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    const drag = dragRef.current
    if (drag === null) return
    const point = framePoint(e.currentTarget, e.clientX, e.clientY)
    if (tool === 'pen') {
      drag.points.push(point)
      setLive({ kind: 'pen', points: drag.points.slice() })
      return
    }
    if (tool === 'rect') {
      const box = rectOfDrag(drag.x, drag.y, point.x, point.y)
      setLive({ kind: 'rect', ...box })
      return
    }
    setLive({ kind: 'arrow', x1: drag.x, y1: drag.y, x2: point.x, y2: point.y })
  }

  const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    const drag = dragRef.current
    dragRef.current = null
    setLive(null)
    if (drag === null) return
    const point = framePoint(e.currentTarget, e.clientX, e.clientY)
    if (tool === 'pen') {
      if (drag.points.length > 1) setShapes((prev) => [...prev, { kind: 'pen', points: drag.points.slice() }])
      return
    }
    if (Math.hypot(point.x - drag.x, point.y - drag.y) < MIN_DRAG) return
    if (tool === 'rect') {
      const box = rectOfDrag(drag.x, drag.y, point.x, point.y)
      setShapes((prev) => [...prev, { kind: 'rect', ...box }])
      return
    }
    setShapes((prev) => [...prev, { kind: 'arrow', x1: drag.x, y1: drag.y, x2: point.x, y2: point.y }])
  }

  const exportPng = (): string | null => {
    const img = imgRef.current
    const canvas = document.createElement('canvas')
    canvas.width = session.width
    canvas.height = session.height
    const ctx = canvas.getContext('2d')
    if (img === null || ctx === null) return null
    ctx.drawImage(img, 0, 0, session.width, session.height)
    paintShapes(ctx, shapesRef.current)
    const url = canvas.toDataURL('image/png')
    const comma = url.indexOf(',')
    return comma >= 0 ? url.slice(comma + 1) : null
  }

  const insert = async (): Promise<void> => {
    if (busy) return
    commitText()
    if (project === null) {
      setError(t('Open a project to attach the screenshot'))
      return
    }
    const b64 = exportPng()
    if (b64 === null) {
      setError(t('Screenshot failed'))
      return
    }
    setBusy(true)
    const res = await window.piwright.putAttachment(project, 'draw.png', b64)
    setBusy(false)
    injectAttachment(res)
    if (res.ok) onClose()
    else setError(res.error ?? t('Screenshot failed'))
  }

  const crop = async (): Promise<void> => {
    if (busy) return
    commitText()
    const rect = lastRect(shapesRef.current)
    if (rect === null) return
    if (project === null) {
      setError(t('Open a project to attach the screenshot'))
      return
    }
    const clip = clipFromFrameRect(rect, session.multiplier, session.width, session.height)
    if (clip === null) return
    setBusy(true)
    setError(null)
    await window.piwright.browserActivate(session.tabId)
    const shot = await window.piwright.browserCapture(session.tabId, clip)
    await window.piwright.browserActivate(null)
    if (!shot.ok) {
      setBusy(false)
      setError(shot.error ?? t('Screenshot failed'))
      return
    }
    const res = await window.piwright.putAttachment(project, 'crop.png', shot.data)
    setBusy(false)
    injectAttachment(res)
    if (!res.ok) setError(res.error ?? t('Screenshot failed'))
  }

  const toolBtn = (id: 'rect' | 'arrow' | 'pen' | 'text', label: string): React.JSX.Element => (
    <button
      type="button"
      className={`draw-tool${tool === id ? ' active' : ''}`}
      data-testid={`draw-tool-${id}`}
      aria-pressed={tool === id}
      title={label}
      onClick={() => {
        commitText()
        setTool(id)
      }}
    >
      {label}
    </button>
  )

  const rectReady = lastRect(shapes) !== null

  return createPortal(
    <div className="draw-overlay" data-testid="draw-overlay" role="dialog" aria-label={t('Draw')}>
      <div className="draw-toolbar">
        {toolBtn('rect', t('Rectangle'))}
        {toolBtn('arrow', t('Arrow'))}
        {toolBtn('pen', t('Pen'))}
        {toolBtn('text', t('Text'))}
        <button
          type="button"
          className="draw-tool"
          data-testid="draw-undo"
          title={t('Undo')}
          disabled={shapes.length === 0 || busy}
          onClick={() => setShapes((prev) => undoShape(prev))}
        >
          {t('Undo')}
        </button>
        <button
          type="button"
          className="draw-tool"
          data-testid="draw-crop"
          title={t('Crop rectangle')}
          disabled={!rectReady || busy}
          onClick={() => void crop()}
        >
          {t('Crop rectangle')}
        </button>
        <button type="button" className="draw-tool draw-insert" data-testid="draw-insert" disabled={busy} onClick={() => void insert()}>
          {t('Insert screenshot')}
        </button>
      </div>
      {error !== null && (
        <div className="draw-error" data-testid="draw-error">
          {error}
        </div>
      )}
      <div className="draw-stage">
        <img ref={imgRef} src={session.src} alt="" draggable={false} />
        <canvas
          ref={canvasRef}
          width={session.width}
          height={session.height}
          data-testid="draw-canvas"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
        />
        {textDraft !== null && (
          <input
            className="draw-text-input"
            data-testid="draw-text-input"
            style={{ left: `${(textDraft.x / session.width) * 100}%`, top: `${(textDraft.y / session.height) * 100}%` }}
            autoFocus
            value={textDraft.text}
            onChange={(e) => {
              const next = { ...textDraft, text: e.target.value }
              textRef.current = next
              setTextDraft(next)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                commitText()
              }
            }}
          />
        )}
      </div>
    </div>,
    document.body
  )
}
