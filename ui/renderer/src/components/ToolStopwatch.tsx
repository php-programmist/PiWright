import { useEffect, useState } from 'react'
import { formatCompactDuration } from '../lib/duration'
import { STOPWATCH_SHOW_MS, stopwatchTone } from '../lib/stopwatch'

/** Секундомер под ещё идущим инструментом; появляется после минуты. */
export function ToolStopwatch({ startedAt }: { startedAt: number }): React.JSX.Element | null {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const elapsed = now - startedAt
  if (elapsed < STOPWATCH_SHOW_MS) return null
  return <span className={`tool-stopwatch ${stopwatchTone(elapsed)}`}>⏱ {formatCompactDuration(elapsed)}</span>
}
