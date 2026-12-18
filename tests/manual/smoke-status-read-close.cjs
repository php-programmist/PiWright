/* Smoke: status panel shows × only on Read rows; click closes without leaving the row.
 * Self-contained: npm run build first, then node tests/manual/smoke-status-read-close.cjs */
const { spawn } = require('node:child_process')
const { mkdtempSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const http = require('node:http')
const { chromium } = require('playwright-core')

const REPO = join(__dirname, '..', '..')
const PORT = 9251
const CDP = `http://localhost:${PORT}`
const userData = mkdtempSync(join(tmpdir(), 'piwright-status-close-'))
const projectDir = mkdtempSync(join(tmpdir(), 'piwright-status-close-proj-'))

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

async function groupByTitle(page, titles) {
  const groups = page.locator('.status-group')
  const n = await groups.count()
  for (let i = 0; i < n; i += 1) {
    const title = (await groups.nth(i).locator('.status-group-title').innerText()).trim()
    if (titles.includes(title)) return groups.nth(i)
  }
  return null
}

async function main() {
  const proc = await launchApp()
  let browser = null
  let hostId = null
  try {
    browser = await chromium.connectOverCDP(CDP)
    const page = appPage(browser)
    await page.waitForSelector('.left-bar', { timeout: 30000 })
    await page.evaluate(async (dir) => {
      const s = await window.piwright.getSettings()
      await window.piwright.setSettings({
        ...s,
        projects: [{ kind: 'native', dir }],
        leftRailPanel: 'status',
        statusGroupOrder: ['error', 'active', 'waiting', 'unread', 'read'],
        statusGroupsCollapsed: {}
      })
    }, projectDir)
    await page.reload()
    await page.waitForSelector('.status-group', { timeout: 30000 })

    hostId = await page.evaluate(async () => {
      const s = await window.piwright.getSettings()
      const created = await window.piwright.newSession(s.projects[0])
      return created.hostId
    })

    const read = () => groupByTitle(page, ['Read', 'Прочитано'])
    const deadline = Date.now() + 90000
    let readGroup = await read()
    while (Date.now() < deadline) {
      readGroup = await read()
      if (readGroup !== null && (await readGroup.locator('.session-row').count()) >= 1) break
      await sleep(500)
    }
    if (readGroup === null) throw new Error('read group missing')
    const rows = readGroup.locator('.session-row')
    check('read row exists', (await rows.count()) >= 1, `rows=${await rows.count()} host=${hostId}`)

    const closeBtn = rows.first().locator('button.icon.remove')
    check('read row has close', (await closeBtn.count()) === 1)
    const title = await closeBtn.getAttribute('title')
    check('close title', title === 'Close session' || title === 'Закрыть сессию', title ?? '')

    const groups = page.locator('.status-group')
    const groupCount = await groups.count()
    let foreign = 0
    for (let i = 0; i < groupCount; i += 1) {
      const label = (await groups.nth(i).locator('.status-group-title').innerText()).trim()
      if (label === 'Read' || label === 'Прочитано') continue
      foreign += await groups.nth(i).locator('.session-row button.icon.remove').count()
    }
    check('other groups have no close', foreign === 0, `foreign=${foreign}`)

    const layout = await closeBtn.evaluate((btn) => {
      const row = btn.closest('.session-row')
      const body = btn.closest('.panel-body')
      if (row === null || body === null) return 'missing row'
      const rr = row.getBoundingClientRect()
      const br = btn.getBoundingClientRect()
      const tr = row.querySelector('.session-title')?.getBoundingClientRect()
      const kr = row.querySelector('.kind-badge')?.getBoundingClientRect()
      const hit = (a, b) => a !== undefined && b.left < a.right - 1 && b.right > a.left + 1 && b.top < a.bottom - 1 && b.bottom > a.top + 1
      const problems = []
      if (Math.abs(rr.right - br.right) > 16) problems.push(`button not at row end Δ=${Math.round(rr.right - br.right)}`)
      if (hit(tr, br)) problems.push('overlaps title')
      if (hit(kr, br)) problems.push('overlaps badge')
      if (br.right > rr.right + 1 || br.left < rr.left - 1) problems.push('button outside row')
      if (body.scrollWidth > body.clientWidth + 1) problems.push(`body scroll ${body.scrollWidth}>${body.clientWidth}`)
      const titleEl = row.querySelector('.session-title')
      if (titleEl !== null && titleEl.scrollWidth > titleEl.clientWidth + 1 && titleEl.clientWidth < 24) problems.push('title crushed')
      return problems.join('; ')
    })
    check('close button fits row', layout === '', layout)

    await readGroup.locator('.status-group-head').click()
    await sleep(300)
    check('read group collapses', (await readGroup.locator('.session-row').count()) === 0)
    await readGroup.locator('.status-group-head').click()
    await sleep(300)
    check('read group expands', (await readGroup.locator('.session-row button.icon.remove').count()) === 1)

    await closeBtn.click()
    const gone = Date.now() + 15000
    let left = await rows.count()
    while (Date.now() < gone && left > 0) {
      await sleep(300)
      left = await readGroup.locator('.session-row').count()
    }
    check('close removes read row', left === 0, `left=${left}`)
    hostId = null

    console.log(results.join('\n'))
    if (results.some((line) => line.startsWith('FAIL'))) process.exitCode = 1
  } finally {
    try {
      if (hostId !== null && browser !== null) {
        const page = appPage(browser)
        await page.evaluate((id) => window.piwright.closeSession(id, true), hostId)
      }
    } catch {}
    try { if (browser !== null) await browser.close() } catch {}
    proc.kill()
  }
}

main().catch((err) => {
  console.log('SMOKE-FAIL:', err.message)
  process.exit(1)
})
