const { chromium } = require('playwright-core')
const { browserCdpEndpoint } = require('./browser-cdp-endpoint.cjs')

const CDP_PORT = process.env.SMOKE_CDP_PORT || '9229'

;(async () => {
  const b = await chromium.connectOverCDP('http://localhost:9223')
  // Electron выставляет все webContents (включая табы браузера) как CDP-цели —
  // окно приложения ищем по window.piwright.
  let p = null
  for (const candidate of b.contexts()[0].pages()) {
    const isApp = await candidate.evaluate(() => typeof window.piwright === 'object' && window.piwright !== null).catch(() => false)
    if (isApp) { p = candidate; break }
  }
  if (p === null) throw new Error('app window not found among CDP targets')
  await p.waitForTimeout(1000)

  const log = (name, ok, extra = '') => console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`)

  // 1. Флаг + панель (персист мог оставить открытой с прошлого прогона)
  await p.evaluate(() => window.piwright.setSettings({ browserEnabled: true }))
  await p.reload()
  await p.waitForTimeout(1500)
  if ((await p.locator('[data-testid="browser-panel"]').count()) === 0) {
    await p.evaluate(() => document.querySelector('[data-testid="browser-toggle"]').click())
    await p.waitForTimeout(500)
  }
  log('panel opens', (await p.locator('[data-testid="browser-panel"]').count()) === 1)

  // 1b. Закрыть табы прошлых прогонов
  while ((await p.locator('[data-testid="browser-tab-close"]').count()) > 0) {
    await p.locator('[data-testid="browser-tab-close"]').first().click()
    await p.waitForTimeout(250)
  }
  log('no stale tabs', (await p.locator('[data-testid="browser-tab"]').count()) === 0)

  // 2. Новый таб через «+» (UI-флоу: store.activeId выставляется только им)
  await p.locator('[data-testid="browser-tab-add"]').click()
  await p.waitForFunction(() => document.querySelectorAll('[data-testid="browser-tab"]').length >= 1, null, { timeout: 5000 })
  log('new tab active', (await p.locator('[data-testid="browser-tab"].active').count()) === 1)

  // 3. Навигация через адресную строку
  await p.fill('[data-testid="browser-url"]', 'https://example.com')
  await p.press('[data-testid="browser-url"]', 'Enter')
  await p.waitForFunction(() => document.querySelector('[data-testid="browser-url"]')?.value.includes('example.com'), null, { timeout: 15000 })
  log('UI navigate works', true)
  await p.waitForTimeout(1500)

  // 4. Агент подключается по CDP и видит ту же страницу. Порт по-прежнему SMOKE_CDP_PORT;
  // токен берём у приложения — голый порт больше не пускает.
  const browserCdp = await browserCdpEndpoint(p)
  if (!browserCdp.endsWith(CDP_PORT) && !browserCdp.includes(`:${CDP_PORT}/`)) {
    throw new Error(`browser CDP port mismatch: ${browserCdp} (expected ${CDP_PORT})`)
  }
  const agent = await chromium.connectOverCDP(`http://${browserCdp}`)
  const ctx = agent.contexts()[0]
  const pages = ctx.pages()
  log('agent sees the panel page', pages.length === 1 && pages[0].url().includes('example.com'), JSON.stringify(pages.map((x) => x.url())))
  const page = pages[0]

  // 5. Навигация агента видна в UI (адресная строка)
  await page.goto('https://example.org', { waitUntil: 'load', timeout: 20000 })
  await p.waitForFunction(() => document.querySelector('[data-testid="browser-url"]')?.value.includes('example.org'), null, { timeout: 8000 })
  log('agent navigate visible in UI', true)

  // 6. Навигация из UI видна агенту
  await p.fill('[data-testid="browser-url"]', 'https://example.com')
  await p.press('[data-testid="browser-url"]', 'Enter')
  await page.waitForURL(/example\.com/, { timeout: 15000 })
  log('UI navigate visible to agent', true, page.url())

  // 7. Клик агента виден в UI (ссылка "More information" на example.com ведёт на iana.org)
  await page.click('a', { timeout: 10000 })
  await p.waitForFunction(() => document.querySelector('[data-testid="browser-url"]')?.value.includes('iana.org'), null, { timeout: 15000 })
  log('agent click visible in UI', true)

  // 8. Browser.close от агента не гасит прокси и табы
  await agent.close()
  const tabs = await p.evaluate(() => window.piwright.browserList())
  log('tabs survive agent disconnect', tabs.ok && tabs.tabs.length === 1)

  // 9. Уборка
  await p.locator('[data-testid="browser-tab-close"]').click()
  await p.waitForTimeout(300)
  await p.evaluate(() => document.querySelector('[data-testid="browser-panel"] .git-head .icon').click())
  await p.waitForTimeout(300)
  log('cleanup', (await p.locator('[data-testid="browser-panel"]').count()) === 0)

  await b.close()
  console.log('DONE')
})().catch((e) => {
  console.error('SMOKE ERROR', e.message?.split('\n')[0] ?? e)
  process.exit(1)
})
