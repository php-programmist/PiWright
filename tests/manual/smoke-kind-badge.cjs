// Smoke: project selector kind badges in app header (ssh must show SSH, not Win).
// Usage: node tests/manual/smoke-kind-badge.cjs  (SMOKE_CDP env overrides port)
const { chromium } = require('playwright-core')

const cdp = process.env.SMOKE_CDP || 'http://localhost:9223'

async function main() {
  const browser = await chromium.connectOverCDP(cdp)
  const ctx = browser.contexts()[0]
  const page = ctx.pages().find((p) => !p.url().includes('/login')) || ctx.pages()[0]
  if (!page) throw new Error('no page')

  await page.waitForSelector('.hdr-project', { timeout: 30000 })
  await page.click('.hdr-project')
  await page.waitForSelector('.project-menu .project-menu-item', { timeout: 10000 })

  const rows = await page.$$eval('.project-menu .project-menu-item', (els) =>
    els.map((el) => ({
      name: el.querySelector('.hdr-item-name')?.textContent?.trim() ?? '',
      badge: el.querySelector('.kind-badge')?.textContent?.trim() ?? ''
    }))
  )
  console.log(JSON.stringify(rows, null, 2))

  const core = rows.find((r) => r.name === 'core')
  if (!core) throw new Error('project core not found')
  if (core.badge !== 'SSH') throw new Error(`core badge = "${core.badge}", expected "SSH"`)
  console.log('OK: core badge = SSH')
  await page.keyboard.press('Escape')
  await browser.close()
}

main().catch((e) => {
  console.error(e.message)
  process.exit(1)
})
