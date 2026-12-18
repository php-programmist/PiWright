/* Smoke: projects collapse hides the panel (no chevron strip); folder reopens;
 * status panel has a minus that hides it. */
const { spawn } = require('node:child_process')
const { mkdtempSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const http = require('node:http')
const { chromium } = require('playwright-core')

const REPO = join(__dirname, '..', '..')
const PORT = 9247
const CDP = `http://localhost:${PORT}`
const userData = mkdtempSync(join(tmpdir(), 'piwright-rail-collapse-'))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []
const check = (name, ok, extra = '') => {
  results.push(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`)
}

function cdpAlive() {
  return new Promise((resolve) => {
    const req = http.get(`${CDP}/json/version`, (res) => {
      res.resume()
      resolve(res.statusCode === 200)
    })
    req.on('error', () => resolve(false))
    req.setTimeout(1500, () => {
      req.destroy()
      resolve(false)
    })
  })
}

async function launchApp() {
  const electronPath = require('electron')
  const proc = spawn(electronPath, [REPO, '--smoke', `--remote-debugging-port=${PORT}`, `--user-data-dir=${userData}`], {
    cwd: REPO,
    stdio: 'ignore'
  })
  const deadline = Date.now() + 60000
  while (!(await cdpAlive())) {
    if (proc.exitCode !== null) throw new Error(`electron exited ${proc.exitCode} before CDP`)
    if (Date.now() > deadline) throw new Error('CDP never came up')
    await sleep(500)
  }
  return proc
}

function appPage(browser) {
  const pages = browser.contexts().flatMap((ctx) => ctx.pages())
  return pages.find((p) => !p.url().startsWith('devtools://')) ?? pages[0]
}

async function main() {
  const proc = await launchApp()
  try {
    const browser = await chromium.connectOverCDP(CDP)
    const page = appPage(browser)
    await page.waitForSelector('.left-bar', { timeout: 30000 })
    await sleep(800)

    check('no collapsed strip', (await page.locator('.sessions-panel.collapsed, .expand-sidebar').count()) === 0)
    check('left-bar has 3 buttons', (await page.locator('.left-bar button').count()) === 3)

    const projects = page.locator('aside.sessions-panel:not(:has(.status-group))')
    if ((await projects.count()) === 0) {
      await page.locator('.left-bar button').nth(0).click()
      await sleep(400)
    }
    check('projects panel open', (await projects.count()) === 1)

    const railBox = await page.locator('.left-bar').boundingBox()
    const folderBox = await page.locator('.left-bar button').nth(0).boundingBox()
    check('folder inside rail', railBox !== null && folderBox !== null && folderBox.x >= railBox.x && folderBox.x + folderBox.width <= railBox.x + railBox.width + 1)

    await projects.locator('button.icon[title="Collapse panel"], button.icon[title="Свернуть панель"]').click()
    await sleep(400)
    check('projects panel hidden', (await page.locator('aside.sessions-panel').count()) === 0)
    check('no strip after collapse', (await page.locator('.sessions-panel.collapsed, .expand-sidebar').count()) === 0)
    check('folder not active while hidden', (await page.locator('.left-bar button').nth(0).getAttribute('class')) !== 'active')

    await page.locator('.left-bar button').nth(0).click()
    await sleep(400)
    check('folder click reopens projects', (await projects.count()) === 1)

    await page.locator('.left-bar button').nth(1).click()
    await sleep(400)
    const status = page.locator('aside.sessions-panel:has(.status-group)')
    check('status panel open', (await status.count()) === 1)
    const minus = status.locator('button.icon[title="Collapse panel"], button.icon[title="Свернуть панель"]')
    check('status panel has minus', (await minus.count()) === 1)
    const headText = await status.locator('.panel-head').innerText()
    check('status title visible', /Sessions by status|Сессии по статусам/.test(headText), headText.replace(/\s+/g, ' '))

    await minus.click()
    await sleep(400)
    check('status minus hides panel', (await page.locator('aside.sessions-panel').count()) === 0)

    await page.locator('.left-bar button').nth(1).click()
    await sleep(400)
    check('status icon reopens', (await status.count()) === 1)
    check('still 3 rail buttons', (await page.locator('.left-bar button').count()) === 3)

    const overflow = await page.evaluate(() => {
      const bar = document.querySelector('.left-bar')
      if (bar === null) return 'no rail'
      const rail = bar.getBoundingClientRect()
      for (const el of bar.querySelectorAll('button, .proj-badge, .sidebar-badges')) {
        const r = el.getBoundingClientRect()
        if (r.width === 0) continue
        if (r.left < rail.left - 1 || r.right > rail.right + 1) return `overflow ${el.className} ${Math.round(r.left)}..${Math.round(r.right)} rail ${Math.round(rail.left)}..${Math.round(rail.right)}`
      }
      return ''
    })
    check('rail contents fit', overflow === '', overflow)

    console.log(results.join('\n'))
    if (results.some((line) => line.startsWith('FAIL'))) process.exitCode = 1
  } finally {
    proc.kill()
  }
}

main().catch((err) => {
  console.log('SMOKE-FAIL:', err.message)
  process.exit(1)
})
