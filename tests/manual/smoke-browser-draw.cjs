/* Draw smoke: own electron (--smoke). Seed settings before launch.
 * Needs a session first — ChatView has no composer until one is open.
 * Checks: Draw disabled with no tabs; address bar at panel width 320 does not clip tools;
 * Escape closes without a chip; rect + text insert yields a non-empty PNG chip. */
const { spawn, execFileSync } = require('node:child_process')
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync, statSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const http = require('node:http')
const net = require('node:net')
const { chromium } = require('playwright-core')

const REPO = join(__dirname, '..', '..')
const PORT = Number(process.env.SMOKE_CDP_PORT || 9353)
const BROWSER_CDP_PORT = process.env.PIWRIGHT_BROWSER_CDP_PORT || '9354'
const CDP = `http://localhost:${PORT}`
const userData = mkdtempSync(join(tmpdir(), 'piwright-draw-smoke-'))
const attachDir = join(REPO, '.pi', 'attachments')

const log = (name, ok, extra = '') => console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer()
    srv.once('error', () => resolve(false))
    srv.once('listening', () => srv.close(() => resolve(true)))
    srv.listen(port, '127.0.0.1')
  })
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

function seedSettings() {
  mkdirSync(userData, { recursive: true })
  const file = join(userData, 'settings.json')
  writeFileSync(
    file,
    JSON.stringify({
      projects: [{ kind: 'native', dir: REPO, name: 'piwright' }],
      browserEnabled: true,
      notifications: {
        sounds: { completion: '', await: '', error: '' },
        telegram: { chatId: '', events: { turnEnd: false, permission: false, question: false, error: false, loopEnd: false } },
        remote: { enabled: false, port: 7690, staticPin: '' },
        backgroundGraceMinutes: 30
      }
    }),
    'utf8'
  )
  const bytes = readFileSync(file)
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw new Error('settings.json has BOM')
}

function attachmentNames() {
  try {
    return new Set(readdirSync(attachDir))
  } catch {
    return new Set()
  }
}

function killSmokeElectron() {
  const ps = [
    `$port = ${PORT}`,
    `Get-CimInstance Win32_Process -Filter "Name = 'electron.exe'" |`,
    `  Where-Object { $_.CommandLine -like ('*--remote-debugging-port=' + $port + '*') } |`,
    `  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; Write-Output $_.ProcessId }`
  ].join('\n')
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 20000 })
    const ids = out.trim()
    if (ids.length > 0) console.log('killed', ids.replace(/\s+/g, ' '))
  } catch (err) {
    console.error('kill failed', err instanceof Error ? err.message : String(err))
  }
}

async function launchApp() {
  const electronPath = require('electron')
  const proc = spawn(electronPath, [REPO, '--smoke', `--remote-debugging-port=${PORT}`, `--user-data-dir=${userData}`], {
    cwd: REPO,
    stdio: 'ignore',
    env: { ...process.env, PIWRIGHT_BROWSER_CDP_PORT: BROWSER_CDP_PORT }
  })
  const deadline = Date.now() + 60000
  while (!(await cdpAlive())) {
    if (proc.exitCode !== null) throw new Error(`electron exited ${proc.exitCode} before CDP`)
    if (Date.now() > deadline) throw new Error('CDP never came up')
    await sleep(500)
  }
  return proc
}

async function appPage(browser) {
  for (const candidate of browser.contexts()[0].pages()) {
    const isApp = await candidate.evaluate(() => typeof window.piwright === 'object' && window.piwright !== null).catch(() => false)
    if (isApp) return candidate
  }
  return null
}

;(async () => {
  if (!(await portFree(PORT)) || !(await portFree(Number(BROWSER_CDP_PORT)))) {
    throw new Error(`port busy: app ${PORT} or browser CDP ${BROWSER_CDP_PORT}`)
  }
  seedSettings()
  const before = attachmentNames()
  console.log('user-data', userData)
  let proc = null
  let browser = null
  let failed = false
  let passed = false
  try {
    proc = await launchApp()
    browser = await chromium.connectOverCDP(CDP)
    const page = await appPage(browser)
    if (page === null) throw new Error('app window not found')
    await page.waitForSelector('.project-row', { timeout: 60000 })

    if ((await page.locator('[data-testid="browser-panel"]').count()) === 0) {
      await page.locator('[data-testid="browser-toggle"]').click()
      await page.waitForSelector('[data-testid="browser-panel"]', { timeout: 5000 })
    }
    while ((await page.locator('[data-testid="browser-tab-close"]').count()) > 0) {
      await page.locator('[data-testid="browser-tab-close"]').first().click()
      await page.waitForTimeout(200)
    }
    const disabledEmpty = await page.locator('[data-testid="browser-draw-btn"]').isDisabled()
    log('draw disabled with no tabs', disabledEmpty)
    if (!disabledEmpty) failed = true

    const row = page.locator('.project-row', { hasText: 'piwright' }).first()
    await row.locator('button.icon', { hasText: '+' }).last().click()
    await page.waitForSelector('.session-row.current', { timeout: 90000 })
    await page.locator('.composer textarea:not(.loop-exit)').first().waitFor({ timeout: 90000 })

    await page.locator('[data-testid="browser-tab-add"]').click()
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="browser-tab"]').length >= 1, null, { timeout: 15000 })
    await page.fill('[data-testid="browser-url"]', 'https://example.com')
    await page.press('[data-testid="browser-url"]', 'Enter')
    await page.waitForFunction(() => document.querySelector('[data-testid="browser-url"]')?.value.includes('example.com'), null, { timeout: 20000 })
    await page.waitForTimeout(600)

    const inner = await page.evaluate(() => window.innerWidth)
    const handle = page.locator('[data-testid="browser-panel"] .git-resizer')
    const handleBox = await handle.boundingBox()
    if (handleBox === null) throw new Error('no resizer')
    await page.mouse.move(handleBox.x + 2, handleBox.y + 8)
    await page.mouse.down()
    await page.mouse.move(inner - 320, handleBox.y + 8)
    await page.mouse.up()
    const fit = await page.evaluate(() => {
      const panel = document.querySelector('[data-testid="browser-panel"]')
      const bar = document.querySelector('.browser-addressbar')
      if (panel === null || bar === null) return { ok: false, reason: 'missing' }
      const panelBox = panel.getBoundingClientRect()
      const barBox = bar.getBoundingClientRect()
      const clipped = [...bar.querySelectorAll('button, select, input, .browser-zoom-value')]
        .map((el) => {
          const r = el.getBoundingClientRect()
          const overflow = Math.max(0, barBox.left - r.left, r.right - barBox.right)
          return { id: el.getAttribute('data-testid') || el.className, w: Math.round(r.width), overflow: Math.round(overflow) }
        })
        .filter((el) => el.w >= 1 && el.overflow > 1)
      return {
        ok: clipped.length === 0 && panel.scrollWidth <= panel.clientWidth + 1,
        width: Math.round(panelBox.width),
        clipped,
        panelScroll: panel.scrollWidth,
        panelClient: panel.clientWidth
      }
    })
    log('tools fit at ~320', fit.ok, JSON.stringify(fit))
    if (!fit.ok) failed = true

    await page.locator('[data-testid="browser-draw-btn"]').click()
    const opened = await page
      .waitForSelector('[data-testid="draw-overlay"]', { timeout: 15000 })
      .then(() => true)
      .catch(() => false)
    if (!opened) {
      const diag = await page.evaluate(async () => {
        const err = document.querySelector('[data-testid="browser-draw-error"]')?.textContent ?? ''
        const list = await window.piwright.browserList()
        const id = list.tabs[0]?.id ?? ''
        const shot = id.length > 0 ? await window.piwright.browserCapture(id, null) : null
        return { err, tabs: list.tabs.map((tab) => tab.url), shot: shot === null ? null : { ok: shot.ok, error: shot.error, width: shot.width, height: shot.height } }
      })
      console.log('DIAG', JSON.stringify(diag))
      throw new Error('draw overlay did not open')
    }
    await page.keyboard.press('Escape')
    await page.waitForSelector('[data-testid="draw-overlay"]', { state: 'detached', timeout: 5000 })
    const chipsAfterEsc = await page.locator('.pending-image').count()
    log('escape closes without attachment', chipsAfterEsc === 0, String(chipsAfterEsc))
    if (chipsAfterEsc !== 0) failed = true

    await page.locator('[data-testid="browser-draw-btn"]').click()
    await page.waitForSelector('[data-testid="draw-canvas"]', { timeout: 15000 })
    const canvas = page.locator('[data-testid="draw-canvas"]')
    const box = await canvas.boundingBox()
    if (box === null || box.width < 20 || box.height < 20) throw new Error('canvas has no box ' + JSON.stringify(box))
    await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.65)
    await page.mouse.up()
    await page.locator('[data-testid="draw-tool-text"]').click()
    await page.mouse.click(box.x + box.width * 0.3, box.y + box.height * 0.75)
    await page.locator('[data-testid="draw-text-input"]').fill('DrawSmoke')
    await page.keyboard.press('Enter')
    await page.locator('[data-testid="draw-insert"]').click()
    await page.waitForSelector('.pending-image', { timeout: 15000 })
    await page.waitForSelector('[data-testid="draw-overlay"]', { state: 'detached', timeout: 5000 })
    const chip = await page.locator('.pending-image').count()
    const fresh = [...attachmentNames()].filter((name) => !before.has(name) && name.endsWith('.png'))
    const sizes = fresh.map((name) => ({ name, size: statSync(join(attachDir, name)).size }))
    const pngOk = sizes.some((item) => item.size > 0)
    log('attachment chip', chip >= 1, String(chip))
    log('png non-empty', pngOk, JSON.stringify(sizes))
    if (chip < 1 || !pngOk) failed = true
    const tabStill = await page.locator('[data-testid="browser-tab"]').count()
    const urlStill = await page.locator('[data-testid="browser-url"]').inputValue()
    log('tab kept', tabStill >= 1 && urlStill.includes('example.com'), urlStill)
    if (tabStill < 1 || !urlStill.includes('example.com')) failed = true

    if (failed) throw new Error('smoke checks failed')
    passed = true
    console.log('SMOKE OK')
  } finally {
    if (browser !== null) await browser.close().catch(() => {})
    killSmokeElectron()
    for (const name of attachmentNames()) {
      if (!before.has(name) && (name.startsWith('draw') || name.startsWith('crop')) && name.endsWith('.png')) {
        try {
          rmSync(join(attachDir, name))
        } catch {
          // file busy — left in .pi/attachments
        }
      }
    }
    if (!passed) {
      console.log('kept user-data', userData)
    } else {
      for (let i = 0; i < 8; i++) {
        try {
          rmSync(userData, { recursive: true, force: true })
          break
        } catch {
          await sleep(400)
        }
      }
    }
  }
})().catch((err) => {
  console.error(err)
  process.exit(1)
})
