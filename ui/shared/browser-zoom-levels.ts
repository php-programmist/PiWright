/** Лестница зума как в Chrome: уровень Chromium → проценты (уровень n ≈ 1.1^n).
 *  Все ступени — целые уровни; шаг меню/попапа — соседняя ступень. */
export const ZOOM_LEVELS = [-7, -3, -2, -1, 0, 1, 2, 3, 5, 7, 10]
export const ZOOM_MIN = -7
export const ZOOM_MAX = 10

/** Проценты ступени (1.1^level); вне диапазона — ближайшая граница. */
export function zoomPercentOf(level: number): number {
  const clamped = Math.min(Math.max(level, ZOOM_MIN), ZOOM_MAX)
  return Math.round(Math.pow(1.1, clamped) * 100)
}

/** Проценты → ближайшая ступень лестницы. */
export function zoomLevelForPercent(percent: number): number {
  let best = 0
  let bestDiff = Number.POSITIVE_INFINITY
  for (const level of ZOOM_LEVELS) {
    const diff = Math.abs(Math.pow(1.1, level) * 100 - percent)
    if (diff < bestDiff) {
      bestDiff = diff
      best = level
    }
  }
  return best
}

/** Проценты отображаемых ступеней для попапа (без дублей). */
export const ZOOM_STEP_PERCENTS = Array.from(new Set(ZOOM_LEVELS.map((level) => zoomPercentOf(level)))).sort((a, b) => a - b)
