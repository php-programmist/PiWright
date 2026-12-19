/** Сырой текст ошибки (HTML-страница прокси, многострочный stderr) к однострочному виду:
 *  теги и HTML-сущности раскрываются, пробелы схлопываются, хвост обрезается. */
const ERROR_TEXT_LIMIT = 600

const HTML_ENTITIES: Record<string, string> = {
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'"
}

export function sanitizeErrorText(text: string): string {
  const clean = text
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(?:nbsp|amp|lt|gt|quot|#39|apos);/g, (m) => HTML_ENTITIES[m] ?? m)
    .replace(/\s+/g, ' ')
    .trim()
  return clean.length > ERROR_TEXT_LIMIT ? `${clean.slice(0, ERROR_TEXT_LIMIT)}…` : clean
}

/** Текст ошибки для UI. AggregateError (multi-address connect Node) имеет пустой message —
 *  реальный смысл только в errors[]; пустой итог заменяем на String(err). */
export function errorMessage(err: unknown): string {
  if (err instanceof AggregateError) {
    const inner = [...new Set((err.errors ?? []).map((item) => (item instanceof Error ? item.message : String(item))).filter((m) => m.length > 0))]
    if (inner.length > 0) return inner.join('; ')
  }
  if (err instanceof Error && err.message.length > 0) return err.message
  return String(err)
}
