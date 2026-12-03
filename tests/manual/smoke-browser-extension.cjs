/* Smoke: тулы встроенного расширения браузера против живого CDP-прокси приложения.
 * Требует: electron с --smoke --remote-debugging-port=9223 и PIWRIGHT_BROWSER_CDP_PORT=9225.
 * Запуск: node tests/manual/smoke-browser-extension.cjs
 * Файлы расширения (.ts) копируются во tmp с расширениями-импортами — node 24 сам снимает типы. */
const { chromium } = require('playwright-core')
const { browserCdpEndpoint } = require('./browser-cdp-endpoint.cjs')
const { mkdtempSync, copyFileSync, readFileSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')

const APP_CDP = process.env.SMOKE_CDP || 'http://localhost:9223'

const log = (name, ok, extra = '') => console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`)
let failed = false
const check = (name, ok, extra) => {
  if (!ok) failed = true
  log(name, ok, extra)
}

;(async () => {
  const b = await chromium.connectOverCDP(APP_CDP)
  let p = null
  for (const candidate of b.contexts()[0].pages()) {
    const isApp = await candidate
      .evaluate(() => typeof window.piwright === 'object' && window.piwright !== null)
      .catch(() => false)
    if (isApp) {
      p = candidate
      break
    }
  }
  if (p === null) throw new Error('app window not found among CDP targets')

  // 1. Флаг + панель + чистые табы
  await p.evaluate(() => window.piwright.setSettings({ browserEnabled: true }))
  await p.reload()
  await p.waitForTimeout(1500)
  if ((await p.locator('[data-testid="browser-panel"]').count()) === 0) {
    await p.evaluate(() => document.querySelector('[data-testid="browser-toggle"]').click())
    await p.waitForTimeout(500)
  }
  while ((await p.locator('[data-testid="browser-tab-close"]').count()) > 0) {
    await p.locator('[data-testid="browser-tab-close"]').first().click()
    await p.waitForTimeout(250)
  }
  await p.locator('[data-testid="browser-tab-add"]').click()
  await p.waitForFunction(() => document.querySelectorAll('[data-testid="browser-tab"]').length >= 1, null, { timeout: 5000 })
  check('panel open with a fresh tab', (await p.locator('[data-testid="browser-tab"].active').count()) === 1)

  // 2. Прокси поднялся на закреплённом порту; токен — в пути, не в SMOKE_BROWSER_CDP.
  const browserCdp = await browserCdpEndpoint(p)
  let list = []
  for (let i = 0; i < 20; i++) {
    list = await fetch(`http://${browserCdp}/json/list`).then((r) => r.json()).catch(() => [])
    if (list.length > 0) break
    await p.waitForTimeout(500)
  }
  check('cdp proxy serves /json/list', list.length === 1, JSON.stringify(list.map((t) => t.url)))

  // 3. Тулы расширения: копия во tmp с явными расширениями импортов (node type-stripping)
  const tmp = mkdtempSync(join(tmpdir(), 'piwright-bext-smoke-'))
  copyFileSync('resources/browser/lib/cdp.ts', join(tmp, 'cdp.ts'))
  const toolsSrc = readFileSync('resources/browser/lib/tools.ts', 'utf8').replace("from './cdp'", "from './cdp.ts'")
  writeFileSync(join(tmp, 'tools.ts'), toolsSrc)
  process.env.PIWRIGHT_BROWSER_CDP = browserCdp
  const tools = await import(pathToFileURL(join(tmp, 'tools.ts')).href)

  // 4. navigate: агент открывает example.com — видно в адресной строке UI
  const nav = await tools.browserNavigate({ url: 'https://example.com' })
  check('browser_navigate', nav.text.includes('Title: Example Domain'), nav.text.split('\n')[0])
  await p.waitForFunction(() => document.querySelector('[data-testid="browser-url"]')?.value.includes('example.com'), null, { timeout: 10000 })
  check('navigate visible in UI address bar', true)

  // 5. snapshot: a11y-дерево с refs
  const snap = await tools.browserSnapshot()
  const linkRef = (snap.text.match(/- link "[^"]+" url=[^ ]+ \[ref=(e\d+)\]/) || [])[1]
  check('browser_snapshot has refs', typeof linkRef === 'string', `ref=${linkRef ?? 'none'}`)

  // 6. click по ref — агент кликает ссылку, UI уходит на iana.org
  const click = await tools.browserClick({ ref: linkRef })
  check('browser_click', click.text.includes(`Clicked ${linkRef}`), click.text)
  await p.waitForFunction(() => document.querySelector('[data-testid="browser-url"]')?.value.includes('iana.org'), null, { timeout: 15000 })
  check('click visible in UI address bar', true)

  // 7. fill на странице с инпутом (duckduckgo)
  await tools.browserNavigate({ url: 'https://duckduckgo.com' })
  await p.waitForTimeout(2500)
  const snap2 = await tools.browserSnapshot()
  const boxRef = (snap2.text.match(/- (?:searchbox|textbox|combobox)[^\n]*\[ref=(e\d+)\]/) || [])[1]
  check('duckduckgo snapshot has a textbox', typeof boxRef === 'string', `ref=${boxRef ?? 'none'}`)
  if (typeof boxRef === 'string') {
    const fill = await tools.browserFill({ ref: boxRef, text: 'piwright smoke' })
    check('browser_fill', fill.text.includes('Filled'), fill.text.split('\n')[0])
    const ddg = b.contexts()[0].pages().find((x) => x.url().includes('duckduckgo'))
    const value = await ddg.evaluate(() => (document.querySelector('input[name="q"], textarea[name="q"]')?.value ?? ''))
    check('fill visible in the real input', value === 'piwright smoke', `value=${JSON.stringify(value)}`)
  }

  // 8. screenshot: png-блок
  const shot = await tools.browserScreenshot()
  const bytes = Buffer.from(shot.images?.[0]?.data ?? '', 'base64').length
  check('browser_screenshot png', shot.images?.[0]?.mimeType === 'image/png' && bytes > 1000, `${bytes} bytes`)

  console.log(failed ? 'SMOKE FAILED' : 'SMOKE PASSED')
  process.exit(failed ? 1 : 0)
})().catch((err) => {
  console.error('SMOKE ERROR', err)
  process.exit(1)
})
