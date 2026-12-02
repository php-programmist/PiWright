const { chromium } = require('playwright-core')

;(async () => {
  const b = await chromium.connectOverCDP('http://localhost:9223')
  const p = b.contexts()[0].pages()[0]
  await p.waitForTimeout(1000)

  const log = (name, ok, extra = '') => console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`)

  // 1. Флаг выключен — кнопки нет
  let count = await p.locator('[data-testid="browser-toggle"]').count()
  log('button hidden when flag off', count === 0)

  // 2. Включить флаг программно + reload (setSettings из evaluate не обновляет zustand-драфт)
  await p.evaluate(() => window.piwright.setSettings({ browserEnabled: true }))
  await p.reload()
  await p.waitForTimeout(1500)
  count = await p.locator('[data-testid="browser-toggle"]').count()
  log('button visible when flag on', count === 1)

  // 3. Клик — панель открылась
  await p.evaluate(() => document.querySelector('[data-testid="browser-toggle"]').click())
  await p.waitForTimeout(500)
  let panel = await p.locator('[data-testid="browser-panel"]').count()
  log('panel opens', panel === 1)

  // 4. Персист open
  let s = await p.evaluate(() => window.piwright.getSettings())
  log('open persisted', s.panels?.browser?.open === true, JSON.stringify(s.panels?.browser))

  // 5. Закрыть крестиком
  await p.evaluate(() => document.querySelector('[data-testid="browser-panel"] .git-head .icon').click())
  await p.waitForTimeout(500)
  panel = await p.locator('[data-testid="browser-panel"]').count()
  log('panel closes', panel === 0)
  s = await p.evaluate(() => window.piwright.getSettings())
  log('close persisted', s.panels?.browser?.open === false)

  // 6. Ядро main: create/list/activate/bounds/navigate/back/close через IPC
  const tab = await p.evaluate(() => window.piwright.browserCreate('https://example.com'))
  log('browserCreate', tab.ok && tab.tab !== null && typeof tab.tab.id === 'string', JSON.stringify(tab.tab))
  const list1 = await p.evaluate(() => window.piwright.browserList())
  log('browserList', list1.ok && list1.tabs.length === 1)
  const act = await p.evaluate((id) => window.piwright.browserActivate(id), tab.tab.id)
  log('browserActivate', act.ok)
  await p.evaluate((id) => window.piwright.browserSetBounds(id, { x: 0, y: 0, width: 300, height: 300 }), tab.tab.id)
  const nav = await p.evaluate((id) => window.piwright.browserNavigate(id, 'https://example.org'), tab.tab.id)
  log('browserNavigate', nav.ok)
  const ev = await p.evaluate((id) => new Promise((resolve) => {
    const off = window.piwright.onBrowserEvent((m) => {
      if (m.tabId === id && m.event.type === 'navigated') { off(); resolve(m.event) }
    })
    setTimeout(() => { off(); resolve(null) }, 8000)
  }), tab.tab.id)
  log('browser event navigated', ev !== null && ev.url.includes('example.org'), JSON.stringify(ev))
  const back = await p.evaluate((id) => window.piwright.browserBack(id), tab.tab.id)
  log('browserBack', back.ok)
  const unknown = await p.evaluate(() => window.piwright.browserClose('__nonexistent__'))
  log('browserClose unknown is no-op ok', unknown.ok)
  const closed = await p.evaluate((id) => window.piwright.browserClose(id), tab.tab.id)
  log('browserClose', closed.ok)
  const list2 = await p.evaluate(() => window.piwright.browserList())
  log('list empty after close', list2.ok && list2.tabs.length === 0)

  // 7. Персист ширины и открытого состояния: настройки + reload
  await p.evaluate(() => window.piwright.setSettings({ panels: { browser: { open: true, width: 500 } } }))
  await p.reload()
  await p.waitForTimeout(1500)
  panel = await p.locator('[data-testid="browser-panel"]').count()
  log('panel restored open after reload', panel === 1)
  const width = await p.evaluate(() => document.querySelector('[data-testid="browser-panel"]').style.width)
  log('width restored', width === '500px', width)

  // Уборка: выключить флаг
  await p.evaluate(() => window.piwright.setSettings({ browserEnabled: false, panels: { browser: { open: false } } }))
  await b.close()
})().catch((e) => {
  console.error(e.message)
  process.exit(1)
})
