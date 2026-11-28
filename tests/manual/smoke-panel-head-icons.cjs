const { chromium } = require('playwright-core')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'

async function main() {
  const browser = await chromium.connectOverCDP(CDP)
  const ctx = browser.contexts()[0]
  const page = ctx.pages()[0]
  if (!page) throw new Error('no page')

  await page.waitForSelector('.app', { timeout: 30000 })
  await page.evaluate(() =>
    window.piwright.setSettings({ projects: [{ kind: 'native', dir: 'D:\\Projects\\piwright' }] })
  )
  await page.reload()
  await page.waitForSelector('.project-name', { timeout: 30000 })
  await page.click('button[title="New session"]')
  await page.waitForSelector('.session-row', { timeout: 90000 })
  console.log('session active: OK')

  async function check(toggleSel, headSel, label) {
    const head = await page.$(headSel)
    if (!head) {
      await page.evaluate((s) => document.querySelector(s).click(), toggleSel)
      await page.waitForSelector(headSel, { timeout: 10000 })
    }
    const icons = await page.evaluate((sel) => {
      const h = document.querySelector(sel)
      return Array.from(h.querySelectorAll('svg')).map((svg) => ({
        w: svg.getAttribute('width'),
        h: svg.getAttribute('height'),
        vb: svg.getAttribute('viewBox')
      }))
    }, headSel)
    console.log(label, JSON.stringify(icons))
    const bad = icons.filter((ic) => ic.w !== '18' || ic.h !== '18' || ic.vb !== '0 0 16 16')
    if (icons.length === 0 || bad.length > 0) {
      console.error(`BAD ${label}: ${JSON.stringify(bad)}`)
      process.exit(1)
    }
    // close panel back so the next (mutually exclusive) panel can open
    await page.evaluate((s) => document.querySelector(s).click(), toggleSel)
    await page.waitForSelector(headSel, { state: 'detached', timeout: 10000 })
  }

  await check('button[title="Files"]', '.files-head', 'files')
  await check('button[title="Git"]', '.git-head', 'git')
  await check('.gitlog-toggle', '.gitlog-head', 'gitlog')
  await check('.term-toggle', '.terminal-head', 'terminal')

  console.log('SMOKE PASSED')
  await browser.close()
}

main().catch((e) => {
  console.error('SMOKE FAILED:', e.message)
  process.exit(1)
})
