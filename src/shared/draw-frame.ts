/** Frame pixels of a viewport screenshot vs CSS viewport pixels.
 *  One multiplier covers devicePixelRatio and page zoom: imageWidth / cssViewportWidth.
 *  At multiplier 1, frame pixels are viewport coordinates (clip scale 1). */

export interface FrameRect {
  x: number
  y: number
  width: number
  height: number
}

export interface CaptureClip {
  x: number
  y: number
  width: number
  height: number
  scale: number
}

export type DrawShape =
  | { kind: 'rect'; x: number; y: number; w: number; h: number }
  | { kind: 'arrow'; x1: number; y1: number; x2: number; y2: number }
  | { kind: 'pen'; points: Array<{ x: number; y: number }> }
  | { kind: 'text'; x: number; y: number; text: string }

export function frameMultiplier(imageWidth: number, cssViewportWidth: number): number | null {
  if (!Number.isFinite(imageWidth) || !Number.isFinite(cssViewportWidth) || imageWidth <= 0 || cssViewportWidth <= 0) return null
  return imageWidth / cssViewportWidth
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

/** Map a rectangle in frame pixels to a CDP clip in CSS pixels. null — empty after clamp. */
export function clipFromFrameRect(rect: FrameRect, multiplier: number, frameWidth: number, frameHeight: number): CaptureClip | null {
  if (!Number.isFinite(multiplier) || multiplier <= 0) return null
  const nums = [rect.x, rect.y, rect.width, rect.height, frameWidth, frameHeight]
  if (!nums.every((n) => Number.isFinite(n))) return null
  if (rect.width <= 0 || rect.height <= 0 || frameWidth <= 0 || frameHeight <= 0) return null
  const x0 = Math.min(Math.max(rect.x, 0), frameWidth)
  const y0 = Math.min(Math.max(rect.y, 0), frameHeight)
  const x1 = Math.min(Math.max(rect.x + rect.width, 0), frameWidth)
  const y1 = Math.min(Math.max(rect.y + rect.height, 0), frameHeight)
  const w = x1 - x0
  const h = y1 - y0
  if (w <= 0 || h <= 0) return null
  return { x: round3(x0 / multiplier), y: round3(y0 / multiplier), width: round3(w / multiplier), height: round3(h / multiplier), scale: 1 }
}

export function rectOfDrag(x0: number, y0: number, x1: number, y1: number): { x: number; y: number; w: number; h: number } {
  return { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) }
}

export function lastRect(shapes: readonly DrawShape[]): FrameRect | null {
  for (let i = shapes.length - 1; i >= 0; i--) {
    const shape = shapes[i]
    if (shape !== undefined && shape.kind === 'rect' && shape.w > 0 && shape.h > 0) {
      return { x: shape.x, y: shape.y, width: shape.w, height: shape.h }
    }
  }
  return null
}

export function undoShape(shapes: readonly DrawShape[]): DrawShape[] {
  return shapes.slice(0, -1)
}
