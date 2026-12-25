/** Порог показа секундомера под последним инструментом. */
export const STOPWATCH_SHOW_MS = 60_000

const YELLOW_MS = 5 * 60_000
const ORANGE_MS = 10 * 60_000
const RED_MS = 30 * 60_000

export type StopwatchTone = 'neutral' | 'yellow' | 'orange' | 'red'

/** Тон пилюли по прошедшему времени: 5 мин — жёлтый, 10 — оранжевый, 30 — красный. */
export function stopwatchTone(elapsedMs: number): StopwatchTone {
  if (elapsedMs >= RED_MS) return 'red'
  if (elapsedMs >= ORANGE_MS) return 'orange'
  if (elapsedMs >= YELLOW_MS) return 'yellow'
  return 'neutral'
}
