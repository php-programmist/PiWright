import { describe, expect, it } from 'vitest'
import { stopwatchTone } from '../renderer/src/lib/stopwatch'

const MIN = 60_000

describe('stopwatchTone', () => {
  it('below 5 min → neutral', () => {
    expect(stopwatchTone(0)).toBe('neutral')
    expect(stopwatchTone(59_999)).toBe('neutral')
    expect(stopwatchTone(60_000)).toBe('neutral')
    expect(stopwatchTone(5 * MIN - 1)).toBe('neutral')
  })

  it('5 min → yellow', () => {
    expect(stopwatchTone(5 * MIN)).toBe('yellow')
    expect(stopwatchTone(10 * MIN - 1)).toBe('yellow')
  })

  it('10 min → orange', () => {
    expect(stopwatchTone(10 * MIN)).toBe('orange')
    expect(stopwatchTone(30 * MIN - 1)).toBe('orange')
  })

  it('30 min and above → red', () => {
    expect(stopwatchTone(30 * MIN)).toBe('red')
    expect(stopwatchTone(2 * 60 * MIN)).toBe('red')
  })
})
