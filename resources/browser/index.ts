import { Type } from 'typebox'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { browserClick, browserFill, browserNavigate, browserScreenshot, browserSnapshot, type BrowserToolResult } from './lib/tools'

/** Расширение браузера PiWright: тулзы агента поверх CDP-прокси встроенного браузера
 *  (spec/browser-plan.md, задача 4). Endpoint — env PIWRIGHT_BROWSER_CDP (инжектит bootstrap,
 *  когда browserEnabled и прокси поднят). Логика — lib/ (cdp/tools), тесты — против фейк-CDP. */

const REF_PARAM = Type.String({ description: 'Element ref from the last browser_snapshot, e.g. "e12".' })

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
      'Navigate the first tab of the built-in browser to a URL, wait for load, return the page title. Run browser_snapshot afterwards to see interactive elements.',
    promptSnippet: 'browser_navigate: open a URL in the built-in browser tab',
    parameters: Type.Object({
      url: Type.String({ description: 'Absolute URL to open, e.g. "https://example.com".' })
    }),
    async execute(_toolCallId, params) {
      return run(browserNavigate(params))
    }
  })

  pi.registerTool({
    name: 'browser_snapshot',
    label: 'Browser: snapshot',
    description:
      'Accessibility snapshot of the first browser tab: compact element tree with refs (e.g. [ref=e12]). Refs are used by browser_click/browser_fill. Take a new snapshot after navigation — old refs go stale.',
    promptSnippet: 'browser_snapshot: a11y tree of the browser tab with element refs',
    promptGuidelines: [
      'Take browser_snapshot before browser_click/browser_fill — refs are only valid for the last snapshot. After navigation or clicks that change the page, snapshot again.'
    ],
    parameters: Type.Object({}),
    async execute() {
      return run(browserSnapshot())
    }
  })

  pi.registerTool({
    name: 'browser_click',
    label: 'Browser: click',
    description: 'Click an element of the first browser tab by ref from the last browser_snapshot.',
    promptSnippet: 'browser_click: click a browser element by snapshot ref',
    parameters: Type.Object({
      ref: REF_PARAM
    }),
    async execute(_toolCallId, params) {
      return run(browserClick(params))
    }
  })

  pi.registerTool({
    name: 'browser_fill',
    label: 'Browser: fill',
    description:
      'Fill an element of the first browser tab by ref from the last browser_snapshot: focuses the element, selects its content and inserts the text (replacing it).',
    promptSnippet: 'browser_fill: fill a browser input by snapshot ref',
    parameters: Type.Object({
      ref: REF_PARAM,
      text: Type.String({ description: 'Text to insert into the element.' })
    }),
    async execute(_toolCallId, params) {
      return run(browserFill(params))
    }
  })

  pi.registerTool({
    name: 'browser_screenshot',
    label: 'Browser: screenshot',
    description: 'PNG screenshot of the first browser tab, returned as an image block.',
    promptSnippet: 'browser_screenshot: PNG screenshot of the browser tab',
    parameters: Type.Object({}),
    async execute() {
      return run(browserScreenshot())
    }
  })
}
