const { chromium } = require('playwright-core')

const PORT = process.env.SMOKE_CDP ? new URL(process.env.SMOKE_CDP).port : '9223'

/** Смоук дока «Журнал передачи файлов»: тоггл в правом рельсе, эксклюзивность с терминалом,
 *  фильтры, пустое состояние, персист открытости после reload. */
;(async () => {
  const b = await chromium.connectOverCDP(`http://localhost:${PORT}`)
  const p = b.contexts()[0].pages()[0]
  await p.waitForTimeout(1500)

  let failed = false
  const check = (name, ok, detail) => {
    console.log(`${name}: ${ok ? 'OK' : `FAIL — ${detail}`}`)
    if (!ok) failed = true
  }

  const tlogToggle = p.locator('[data-testid="tlog-toggle"]')
  check('toggle-button', (await tlogToggle.count()) === 1, 'button not found')

  // Открытие: док с заголовком и тремя фильтрами, пустое состояние.
  await tlogToggle.click()
  await p.waitForTimeout(400)
  const dock = p.locator('.tlog-dock')
  check('dock-opens', (await dock.count()) === 1, 'dock not rendered')
  const title = await p.locator('.tlog-title').textContent().catch(() => null)
  check('title', title === 'File Transfer' || title === 'Журнал передачи файлов', `title=${title}`)
  const filters = await p.locator('.tlog-filter-btn').allTextContents()
  check('filters', filters.length === 3, `filters=${JSON.stringify(filters)}`)
  const hint = await p.locator('.tlog-dock .panel-hint').count()
  check('empty-hint', hint === 1, 'no empty-state hint')

  // Фильтр переключается (активный класс), строки отсутствуют — ошибок нет.
  await p.locator('.tlog-filter-btn').nth(1).click()
  await p.waitForTimeout(200)
  const activeText = await p.locator('.tlog-filter-btn.active').textContent()
  check('filter-switch', activeText === 'Errors' || activeText === 'Ошибки', `active=${activeText}`)
  await p.locator('.tlog-filter-btn').nth(0).click()

  // Эксклюзивность: терминал закрывает журнал, журнал закрывает терминал.
  await p.locator('.term-toggle').click()
  await p.waitForTimeout(400)
  check('term-closes-tlog', (await p.locator('.tlog-dock').count()) === 0, 'tlog still open')
  check('term-open', (await p.locator('.terminal-dock').count()) === 1, 'terminal not open')
  await tlogToggle.click()
  await p.waitForTimeout(400)
  const termCount = await p.locator('.terminal-dock').count()
  const termVisible = termCount > 0 && (await p.locator('.terminal-dock .terminal-head').count()) > 0
  check('tlog-closes-term', (await p.locator('.tlog-dock').count()) === 1 && !termVisible, `term=${termCount}`)

  // Персист: reload — журнал остаётся открыт.
  await p.reload()
  await p.waitForTimeout(2500)
  check('persist-after-reload', (await p.locator('.tlog-dock').count()) === 1, 'dock closed after reload')

  // Скриншот дока для визуальной проверки.
  await p.screenshot({ path: 'tests/manual/transfer-log-panel.png' })

  await b.close()
  process.exit(failed ? 1 : 0)
})().catch((e) => {
  console.error(e.message)
  process.exit(1)
})
