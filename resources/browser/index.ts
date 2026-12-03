import { Type } from 'typebox'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { browserClick, browserFill, browserNavigate, browserScreenshot, browserSnapshot, type BrowserToolResult } from './lib/tools'

/** Расширение браузера PiWright: тулзы агента поверх CDP-прокси встроенного браузера
 *  (spec/browser-plan.md, задача 4). Endpoint — env PIWRIGHT_BROWSER_CDP (инжектит bootstrap,
 *  когда browserEnabled и прокси поднят). Логика — lib/ (cdp/tools), тесты — против фейк-CDP. */

const REF_PARAM = Type.String({ description: 'Element ref from the last browser_snapshot of the same tab, e.g. "e12".' })
const TAB_PARAM = Type.Optional(
  Type.String({
    description:
      'Tab to use: id or 1-based index from the browser_snapshot tab list (e.g. "2" or the id= value). Omit to use the first tab.'
  })
)

function run(result: Promise<BrowserToolResult>) {
  return result.then((resolved) => ({
    content: [
      { type: 'text' as const, text: resolved.text },
      ...(resolved.images ?? []).map((image) => ({
        type: 'image' as const,
        data: image.data,
        mimeType: image.mimeType
      }))
    ],
    details: resolved.details
  }))
}

export default function (pi: ExtensionAPI): void {
  // Панель открывает агент: тулза регистрируется только когда main инъектировал
  // PIWRIGHT_BROWSER_PANEL (настройка «агент может открывать панель браузера»).
  if (process.env['PIWRIGHT_BROWSER_PANEL'] === '1') {
    pi.registerTool({
      name: 'browser_open_panel',
      label: 'Browser: open panel',
      description:
        'Open the built-in browser panel in the PiWright window so the user (and you) can see the browser tabs. Call it before browser tools when the panel is closed — tabs you create are invisible until the panel is open.',
      promptSnippet: 'browser_open_panel: open the built-in browser panel in the app window',
      parameters: Type.Object({}),
      async execute() {
        pi.appendEntry('piwright:browser-open', {})
        return {
          content: [{ type: 'text' as const, text: 'Browser panel opened in the PiWright window.' }],
          details: { status: 'opened' }
        }
      }
    })
  }

  pi.registerTool({
    name: 'browser_navigate',
    label: 'Browser: navigate',
    description:
      'Navigate a built-in browser tab to a URL, wait for load, return the page title. Omit tab to use the first tab. Run browser_snapshot afterwards to see interactive elements.',
    promptSnippet: 'browser_navigate: open a URL in a built-in browser tab',
    parameters: Type.Object({
      url: Type.String({ description: 'Absolute URL to open, e.g. "https://example.com".' }),
      tab: TAB_PARAM
    }),
    async execute(_toolCallId, params) {
      return run(browserNavigate(params))
    }
  })

  pi.registerTool({
    name: 'browser_snapshot',
    label: 'Browser: snapshot',
    description:
      'Accessibility snapshot of a built-in browser tab: lists open tabs (index, title, url, id) and a compact element tree with refs (e.g. [ref=e12]). Refs belong to the snapshotted tab only. Omit tab to snapshot the first tab. Take a new snapshot after navigation — old refs go stale.',
    promptSnippet: 'browser_snapshot: tab list plus a11y tree with element refs',
    promptGuidelines: [
      'Take browser_snapshot before browser_click/browser_fill — refs are only valid for the last snapshot of that same tab. Pass the same tab id or index to click, fill, navigate, and screenshot. After navigation or clicks that change the page, snapshot again.'
    ],
    parameters: Type.Object({
      tab: TAB_PARAM
    }),
    async execute(_toolCallId, params) {
      return run(browserSnapshot(params))
    }
  })

  pi.registerTool({
    name: 'browser_click',
    label: 'Browser: click',
    description:
      'Click an element by ref from the last browser_snapshot of the same tab. Pass tab when the ref came from a tab other than the first.',
    promptSnippet: 'browser_click: click a browser element by snapshot ref',
    parameters: Type.Object({
      ref: REF_PARAM,
      tab: TAB_PARAM
    }),
    async execute(_toolCallId, params) {
      return run(browserClick(params))
    }
  })

  pi.registerTool({
    name: 'browser_fill',
    label: 'Browser: fill',
    description:
      'Fill an element by ref from the last browser_snapshot of the same tab: focuses the element, selects its content and inserts the text (replacing it). Pass tab when the ref came from a tab other than the first.',
    promptSnippet: 'browser_fill: fill a browser input by snapshot ref',
    parameters: Type.Object({
      ref: REF_PARAM,
      text: Type.String({ description: 'Text to insert into the element.' }),
      tab: TAB_PARAM
    }),
    async execute(_toolCallId, params) {
      return run(browserFill(params))
    }
  })

  pi.registerTool({
    name: 'browser_screenshot',
    label: 'Browser: screenshot',
    description: 'PNG screenshot of a built-in browser tab, returned as an image block. Omit tab to capture the first tab.',
    promptSnippet: 'browser_screenshot: PNG screenshot of a browser tab',
    parameters: Type.Object({
      tab: TAB_PARAM
    }),
    async execute(_toolCallId, params) {
      return run(browserScreenshot(params))
    }
  })
}
