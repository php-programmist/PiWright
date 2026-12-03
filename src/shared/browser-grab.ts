import type { BrowserElementGrab } from './ipc-contracts'

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function fenceFor(html: string): string {
  let run = 0
  let longest = 0
  for (const ch of html) {
    if (ch === '`') {
      run += 1
      if (run > longest) longest = run
    } else {
      run = 0
    }
  }
  return '`'.repeat(Math.max(3, longest + 1))
}

function boxText(box: { width: number; height: number; x: number; y: number }): string {
  return `${box.width}×${box.height} at (${box.x}, ${box.y})`
}

/** Composer markdown. Stable fields: url, title, tab, tag, selector, role, name, rect, text, nearby, styles, html. */
export function formatBrowserGrab(grab: BrowserElementGrab): string {
  const fence = fenceFor(grab.htmlSnippet)
  const styles = Object.entries(grab.styles)
    .map(([name, value]) => `${name}: ${value}`)
    .join('; ')
  return [
    fence + 'element',
    `url: ${grab.url}`,
    `title: ${grab.title}`,
    `tab: ${grab.tabId}`,
    `tag: ${grab.tag}`,
    `selector: ${grab.selector}`,
    `role: ${grab.role ?? ''}`,
    `name: ${grab.name ?? ''}`,
    `rect: viewport ${boxText(grab.rect.viewport)}; page ${boxText(grab.rect.page)}`,
    `text: ${oneLine(grab.text)}`,
    `nearby: ${oneLine(grab.nearby)}`,
    `styles: ${styles}`,
    'html:',
    grab.htmlSnippet,
    fence
  ].join('\n')
}

/** Drops query and hash. A URL that fails to parse is cut at the first ? or #. */
export function stripPageUrl(raw: string): string {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return raw.split(/[?#]/)[0] ?? raw
    return `${url.origin}${url.pathname}`
  } catch {
    return raw.split(/[?#]/)[0] ?? raw
  }
}
