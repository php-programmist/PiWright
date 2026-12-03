import { describe, expect, it } from 'vitest'
import { clipFromFrameRect, frameMultiplier, lastRect, rectOfDrag, undoShape, type DrawShape } from '../src/shared/draw-frame'

describe('draw-frame', () => {
  it('multiplier is image width over css viewport width', () => {
    expect(frameMultiplier(200, 100)).toBe(2)
    expect(frameMultiplier(0, 100)).toBeNull()
    expect(frameMultiplier(100, 0)).toBeNull()
  })

  it('scale 1 clip matches the frame rect when multiplier is 1', () => {
    expect(clipFromFrameRect({ x: 10, y: 20, width: 30, height: 40 }, 1, 200, 100)).toEqual({
      x: 10,
      y: 20,
      width: 30,
      height: 40,
      scale: 1
    })
  })

  it('divides frame pixels by the single multiplier and clamps', () => {
    expect(clipFromFrameRect({ x: 10, y: 20, width: 30, height: 40 }, 2, 200, 100)).toEqual({
      x: 5,
      y: 10,
      width: 15,
      height: 20,
      scale: 1
    })
    expect(clipFromFrameRect({ x: -10, y: 90, width: 40, height: 40 }, 1, 100, 100)).toEqual({
      x: 0,
      y: 90,
      width: 30,
      height: 10,
      scale: 1
    })
    expect(clipFromFrameRect({ x: 200, y: 0, width: 10, height: 10 }, 1, 100, 100)).toBeNull()
  })

  it('undo drops the last shape and lastRect walks back to a rect', () => {
    const shapes: DrawShape[] = [
      { kind: 'rect', x: 1, y: 2, w: 3, h: 4 },
      { kind: 'text', x: 0, y: 0, text: 'hi' },
      { kind: 'arrow', x1: 0, y1: 0, x2: 5, y2: 5 }
    ]
    expect(lastRect(shapes)).toEqual({ x: 1, y: 2, width: 3, height: 4 })
    expect(undoShape(shapes)).toEqual(shapes.slice(0, 2))
    expect(lastRect([])).toBeNull()
    expect(rectOfDrag(8, 1, 2, 9)).toEqual({ x: 2, y: 1, w: 6, h: 8 })
  })
})
