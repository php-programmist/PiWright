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

  // 8. UI: новый таб через +
  await p.locator('[data-testid="browser-tab-add"]').click()
  await p.waitForFunction(() => document.querySelectorAll('[data-testid="browser-tab"]').length === 1, null, { timeout: 5000 })
  log('new tab appears', true)
  const url0 = await p.inputValue('[data-testid="browser-url"]')
  log('address shows new tab url', url0 === 'about:blank', url0)

  // 9. Навигация по URL из адресной строки (без схемы — нормализация в https://)
  await p.fill('[data-testid="browser-url"]', 'example.com')
  await p.press('[data-testid="browser-url"]', 'Enter')
  await p.waitForFunction(() => {
    const el = document.querySelector('[data-testid="browser-url"]')
    return el instanceof HTMLInputElement && el.value.includes('example.com')
  }, null, { timeout: 10000 })
  log('address bar navigation', true)

  // 10. Back: возврат на about:blank
  await p.waitForFunction(() => {
    const el = document.querySelector('[data-testid="browser-back"]')
    return el instanceof HTMLButtonElement && !el.disabled
  }, null, { timeout: 10000 })
  await p.locator('[data-testid="browser-back"]').click()
  await p.waitForFunction(() => {
    const el = document.querySelector('[data-testid="browser-url"]')
    return el instanceof HTMLInputElement && el.value === 'about:blank'
  }, null, { timeout: 10000 })
  log('back returns to about:blank', true)

  // 11. Forward: снова example.com
  await p.locator('[data-testid="browser-forward"]').click()
  await p.waitForFunction(() => {
    const el = document.querySelector('[data-testid="browser-url"]')
    return el instanceof HTMLInputElement && el.value.includes('example.com')
  }, null, { timeout: 10000 })
  log('forward returns to example.com', true)

  // 12. Reload: индикатор загрузки появляется и исчезает
  await p.locator('[data-testid="browser-reload"]').click()
  await p.waitForSelector('[data-testid="browser-progress"]', { state: 'visible', timeout: 5000 }).catch(() => null)
  const progressSeen = (await p.locator('[data-testid="browser-progress"]').count()) > 0
  await p.waitForSelector('[data-testid="browser-progress"]', { state: 'detached', timeout: 15000 })
  log('reload shows loading indicator', progressSeen)

  // 13. Второй таб и переключение кликом
  await p.locator('[data-testid="browser-tab-add"]').click()
  await p.waitForFunction(() => document.querySelectorAll('[data-testid="browser-tab"]').length === 2, null, { timeout: 5000 })
  const tabs2 = await p.locator('[data-testid="browser-tab"]')
  await tabs2.nth(0).click()
  await p.waitForFunction(() => {
    const el = document.querySelector('[data-testid="browser-url"]')
    return el instanceof HTMLInputElement && el.value.includes('example.com')
  }, null, { timeout: 5000 })
  const firstActive = await tabs2.nth(0).evaluate((el) => el.classList.contains('active'))
  log('tab switch activates first', firstActive)

  // 14. Закрытие активного таба крестиком: остаётся второй, он активен
  await tabs2.nth(0).locator('[data-testid="browser-tab-close"]').click()
  await p.waitForFunction(() => document.querySelectorAll('[data-testid="browser-tab"]').length === 1, null, { timeout: 5000 })
  const remaining = await p.locator('[data-testid="browser-tab"]')
  const remainingActive = await remaining.nth(0).evaluate((el) => el.classList.contains('active'))
  const remainingUrl = await p.inputValue('[data-testid="browser-url"]')
  log('close tab keeps remaining active', remainingActive && remainingUrl === 'about:blank', remainingUrl)

  // 15. Нет горизонтального переполнения
  const overflow = await p.evaluate(() => {
    const doc = document.documentElement
    const panel = document.querySelector('[data-testid="browser-panel"]')
    return {
      doc: doc.scrollWidth - doc.clientWidth,
      panel: panel === null ? 0 : panel.scrollWidth - panel.clientWidth
    }
  })
  log('no horizontal overflow', overflow.doc <= 1 && overflow.panel <= 1, JSON.stringify(overflow))

  // 16. История: визит записывается, попап из адресной строки показывает его
  const stamp = Date.now()
  const histUrl = `https://example.org/?piwright-smoke=${stamp}`
  await p.fill('[data-testid="browser-url"]', histUrl)
  await p.press('[data-testid="browser-url"]', 'Enter')
  await p.waitForFunction((u) => {
    const el = document.querySelector('[data-testid="browser-url"]')
    return el instanceof HTMLInputElement && el.value.includes('piwright-smoke')
  }, null, histUrl, { timeout: 10000 })
  await p.locator('[data-testid="browser-history-btn"]').click()
  await p.waitForSelector('[data-testid="browser-history"]', { timeout: 5000 })
  await p.waitForSelector(`[data-testid="browser-history-item"][title="${histUrl}"]`, { timeout: 5000 })
  log('visit recorded and shown in history popup', true)

  // 17. Поиск по подстроке фильтрует; пустой результат — заглушка
  await p.fill('[data-testid="browser-history-search"]', `piwright-smoke=${stamp}`)
  await p.waitForFunction(
    () => document.querySelectorAll('[data-testid="browser-history-item"]').length === 1,
    null,
    { timeout: 5000 }
  )
  log('history search filters by substring', true)
  await p.fill('[data-testid="browser-history-search"]', 'no-such-entry-xyz')
  await p.waitForSelector('.browser-history-empty', { timeout: 5000 })
  log('history search empty state', true)
  const popupOverflow = await p.evaluate(() => {
    const panel = document.querySelector('[data-testid="browser-panel"]')
    return panel === null ? 0 : panel.scrollWidth - panel.clientWidth
  })
  log('no overflow with history popup open', popupOverflow <= 1, String(popupOverflow))

  // 18. Клик по элементу истории — переход активного таба на URL
  // (фокус в адресной строке закрывает попап истории — переоткрываем после навигации)
  await p.fill('[data-testid="browser-url"]', 'example.com')
  await p.press('[data-testid="browser-url"]', 'Enter')
  await p.waitForFunction(() => {
    const el = document.querySelector('[data-testid="browser-url"]')
    return el instanceof HTMLInputElement && el.value.includes('example.com')
  }, null, { timeout: 10000 })
  await p.locator('[data-testid="browser-history-btn"]').click()
  await p.waitForSelector('[data-testid="browser-history"]', { timeout: 5000 })
  await p.fill('[data-testid="browser-history-search"]', `piwright-smoke=${stamp}`)
  await p.waitForSelector('[data-testid="browser-history-item"]', { timeout: 5000 })
  await p.locator('[data-testid="browser-history-item"]').first().click()
  await p.waitForFunction(() => {
    const el = document.querySelector('[data-testid="browser-url"]')
    return el instanceof HTMLInputElement && el.value.includes('piwright-smoke')
  }, null, { timeout: 10000 })
  log('history item click navigates', true)

  // 19. Переоткрытие закрытого таба кнопкой: тот же URL
  await p.locator('[data-testid="browser-tab"]').first().locator('[data-testid="browser-tab-close"]').click()
  await p.waitForFunction(() => document.querySelectorAll('[data-testid="browser-tab"]').length === 0, null, { timeout: 5000 })
  await p.locator('[data-testid="browser-reopen"]').click()
  await p.waitForFunction(() => document.querySelectorAll('[data-testid="browser-tab"]').length === 1, null, { timeout: 5000 })
  const reopenedUrl = await p.inputValue('[data-testid="browser-url"]')
  log('reopen button restores same url', reopenedUrl.includes('piwright-smoke'), reopenedUrl)

  // 20. Ctrl+Shift+T — переоткрытие с клавиатуры
  await p.locator('[data-testid="browser-tab"]').first().locator('[data-testid="browser-tab-close"]').click()
  await p.waitForFunction(() => document.querySelectorAll('[data-testid="browser-tab"]').length === 0, null, { timeout: 5000 })
  await p.keyboard.press('Control+Shift+T')
  await p.waitForFunction(() => document.querySelectorAll('[data-testid="browser-tab"]').length === 1, null, { timeout: 5000 })
  log('ctrl+shift+t reopens tab', true)

  // 21. Автодополнение: топ-сайты на фокусе пустого поля
  await p.fill('[data-testid="browser-url"]', 'example.com')
  await p.press('[data-testid="browser-url"]', 'Enter')
  await p.waitForFunction(() => {
    const el = document.querySelector('[data-testid="browser-url"]')
    return el instanceof HTMLInputElement && el.value.includes('example.com')
  }, null, { timeout: 10000 })
  await p.locator('[data-testid="browser-tab-add"]').click()
  await p.waitForFunction(() => document.querySelectorAll('[data-testid="browser-tab"]').length === 2, null, { timeout: 5000 })
  await p.focus('[data-testid="browser-url"]')
  await p.waitForSelector('[data-testid="browser-suggest"]', { timeout: 5000 })
  const topSites = await p.locator('[data-testid="browser-suggest-item"]').count()
  log('focus shows top-sites suggestions', topSites >= 1, String(topSites))

  // 22. Esc закрывает дропдаун
  await p.press('[data-testid="browser-url"]', 'Escape')
  await p.waitForSelector('[data-testid="browser-suggest"]', { state: 'detached', timeout: 5000 })
  log('escape closes suggestions', true)

  // 23. Ввод префикса — подсказки из истории с подсветкой совпадения
  await p.fill('[data-testid="browser-url"]', 'exam')
  await p.waitForSelector('[data-testid="browser-suggest-item"][title="https://example.com/"]', { timeout: 5000 })
  const highlighted = await p.evaluate(() => {
    const el = document.querySelector('[data-testid="browser-suggest-item"] .browser-suggest-url')
    return el === null ? '' : el.innerHTML
  })
  log('prefix input shows history suggestions', highlighted.includes('<b>'), highlighted.slice(0, 60))

  // 24. Стрелка вниз выделяет первую подсказку; нет переполнения с открытым дропдауном
  await p.press('[data-testid="browser-url"]', 'ArrowDown')
  await p.waitForSelector('[data-testid="browser-suggest-item"].current', { timeout: 5000 })
  log('arrow down highlights first suggestion', true)
  const suggestOverflow = await p.evaluate(() => {
    const panel = document.querySelector('[data-testid="browser-panel"]')
    return panel === null ? 0 : panel.scrollWidth - panel.clientWidth
  })
  log('no overflow with suggestions open', suggestOverflow <= 1, String(suggestOverflow))

  // 25. Enter на выделенной подсказке — переход на её URL
  const picked = await p.evaluate(() => document.querySelector('[data-testid="browser-suggest-item"].current')?.getAttribute('title') ?? '')
  await p.press('[data-testid="browser-url"]', 'Enter')
  await p.waitForFunction((u) => {
    const el = document.querySelector('[data-testid="browser-url"]')
    return el instanceof HTMLInputElement && el.value === u
  }, picked, { timeout: 10000 })
  log('enter on suggestion navigates', picked !== '', picked)

  // 26. Esc после ввода закрывает дропдаун повторно
  await p.fill('[data-testid="browser-url"]', 'exam')
  await p.waitForSelector('[data-testid="browser-suggest"]', { timeout: 5000 })
  await p.press('[data-testid="browser-url"]', 'Escape')
  await p.waitForSelector('[data-testid="browser-suggest"]', { state: 'detached', timeout: 5000 })
  log('escape closes suggestions after typing', true)

  // Уборка: выключить флаг
  await p.evaluate(() => window.piwright.setSettings({ browserEnabled: false, panels: { browser: { open: false } } }))
  await b.close()
})().catch((e) => {
  console.error(e.message)
  process.exit(1)
})
