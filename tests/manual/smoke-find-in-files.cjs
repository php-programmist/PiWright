/* Smoke: Ctrl+Shift+F opens the find dock, search hits a project file, click jumps, dock stays. */
const { chromium } = require('playwright-core')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'

async function main() {
  const browser = await chromium.connectOverCDP(CDP)
  const contexts = browser.contexts()
  if (contexts.length === 0) throw new Error('no contexts')
  let page = null
  for (const ctx of contexts) {
    for (const p of ctx.pages()) {
      const url = p.url()
      if (url.startsWith('file') || url.includes('index.html')) {
        page = p
        break
      }
    }
    if (page) break
  }
  if (!page) throw new Error('main page not found')
  await page.waitForSelector('.app', { timeout: 20000 })

  await page.keyboard.press('Control+Shift+F')
  await page.waitForSelector('.find-dock', { timeout: 5000 })
  const hint = await page.locator('.find-dock .panel-hint').innerText()
  if (!hint.includes('Type to search')) throw new Error('empty hint missing: ' + hint)
  console.log('OK: Ctrl+Shift+F opens dock')

  await page.locator('.find-query').fill('contentSearch')
  await page.waitForSelector('.find-hit', { timeout: 20000 })
  const hit = page.locator('.find-hit').filter({ hasText: 'file-service.ts' }).first()
  await hit.waitFor({ timeout: 5000 })
  const line = (await hit.locator('.find-line').innerText()).trim()
  console.log('OK: hit', await hit.locator('.find-path').innerText(), 'line', line)

  await page.keyboard.press('Escape')
  await page.waitForTimeout(200)
  if ((await page.locator('.find-dock').count()) !== 0) throw new Error('Escape did not close dock')
  console.log('OK: Escape closes')

  await page.keyboard.press('Control+Shift+F')
  await page.waitForSelector('.find-dock', { timeout: 5000 })
  await page.waitForSelector('.find-hit', { timeout: 20000 })
  const again = page.locator('.find-hit').filter({ hasText: 'file-service.ts' }).first()
  await again.click()
  await page.waitForFunction(
    (expected) => {
      const current = document.querySelector('.active-line-number')
      return current !== null && current.textContent.trim() === expected
    },
    line,
    { timeout: 10000 }
  )
  if ((await page.locator('.find-dock').count()) !== 1) throw new Error('dock closed on click')
  const tab = await page.locator('.tab-name', { hasText: 'file-service.ts' }).count()
  if (tab < 1) throw new Error('file tab did not open')
  const flash = page.locator('.find-line-flash')
  if ((await flash.count()) < 1) throw new Error('line flash missing')
  const box = await flash.first().boundingBox()
  if (box === null || box.width < 40) throw new Error('line flash has no width: ' + JSON.stringify(box))
  console.log('OK: click opens file at line, dock stays, flash width', Math.round(box.width))
  await page.waitForTimeout(2300)
  if ((await page.locator('.find-line-flash').count()) !== 0) throw new Error('line flash did not fade out')
  console.log('OK: flash gone after 2s')

  await page.locator('.find-dock .term-collapse').click()
  await page.waitForTimeout(200)
  if ((await page.locator('.find-dock').count()) !== 0) throw new Error('collapse did not close dock')
  console.log('OK: collapse closes')

  await page.locator('.find-toggle').click()
  await page.waitForSelector('.find-dock', { timeout: 5000 })
  if ((await page.locator('.find-hit').count()) === 0) throw new Error('reopen lost hits')
  console.log('OK: magnifier restores hits')
  await page.locator('.find-dock .term-collapse').click()

  await page.locator('.term-toggle').click()
  await page.waitForSelector('.terminal-dock:not(.find-dock):not(.gitlog-dock)', { timeout: 5000 })
  await page.locator('.gitlog-toggle').click()
  await page.waitForSelector('.gitlog-dock', { timeout: 5000 })
  await page.keyboard.press('Control+Shift+F')
  await page.waitForSelector('.find-dock', { timeout: 5000 })
  if ((await page.locator('.terminal-dock:not(.find-dock)').count()) !== 0) {
    throw new Error('terminal or git log stayed open')
  }
  console.log('OK: find closes terminal and git log')

  await page.locator('.find-query').fill('Background sessions')
  const mdHit = page.locator('.find-hit').filter({ hasText: 'README.md' }).first()
  await mdHit.waitFor({ timeout: 20000 })
  await mdHit.click()
  const mdFlash = page.locator('.md-flash')
  await mdFlash.first().waitFor({ timeout: 10000 })
  const mdBox = await mdFlash.first().boundingBox()
  if (mdBox === null || mdBox.height < 8) throw new Error('md flash has no box: ' + JSON.stringify(mdBox))
  console.log('OK: markdown live flash', Math.round(mdBox.width), Math.round(mdBox.height))
  await page.waitForTimeout(2300)
  if ((await page.locator('.md-flash').count()) !== 0) throw new Error('md flash did not fade out')
  console.log('OK: markdown flash gone after 2s')

  await page.screenshot({ path: 'tests/manual/out-find-in-files.png' })
  await browser.close()
  console.log('SMOKE PASS')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
