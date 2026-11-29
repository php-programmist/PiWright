const { chromium } = require('playwright-core')

;(async () => {
  const b = await chromium.connectOverCDP(process.env.SMOKE_CDP || 'http://localhost:9223')
  const p = b.contexts()[0].pages()[0]
  await p.waitForTimeout(1000)

  const toggle = p.locator('button.gitlog-toggle')
  if ((await toggle.count()) === 0) throw new Error('gitlog toggle not found')
  const cls = await toggle.getAttribute('class')
  if (!cls?.includes('active')) await toggle.click()
  await p.waitForTimeout(1500)

  const btn = p.locator('.app-header button[title="Статистика"], .app-header button[title="Statistics"]')
  if ((await btn.count()) !== 1) throw new Error(`stats button count=${await btn.count()}`)
  const color = await btn.evaluate((el) => getComputedStyle(el).color)
  console.log('icon color:', color)

  const afterCounters = await btn.evaluate((el) => {
    const arrows = [...document.querySelectorAll('.app-header .hdr-arrow')]
    return arrows.every((a) => el.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_PRECEDING)
  })
  console.log('icon after counters:', afterCounters)
  if (!afterCounters) throw new Error('stats button is not right of commit counters')

  await btn.evaluate((el) => el.click())
  await p.waitForSelector('.stats-modal-overlay', { timeout: 10000 })
  await p.waitForTimeout(1500)
  const value = await p.locator('.stats-modal select.stats-select').evaluateAll((els) => {
    const sel = els.find((e) => [...e.options].some((o) => /All projects|Все проекты/.test(o.textContent)))
    return sel ? sel.value : null
  })
  console.log('stats project filter:', JSON.stringify(value))
  const head = await p.locator('.stats-modal .settings-head span').first().textContent()
  console.log('modal head:', head)
  await p.locator('.stats-modal .settings-close').click()
  await b.close()
  if (value !== 'd:/projects/piwright') throw new Error(`unexpected filter value: ${value}`)
  console.log('SMOKE OK')
})().catch((e) => {
  console.error(e.message)
  process.exit(1)
})
