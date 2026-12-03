/* Смоук выбора элемента. Сам поднимает собранный electron (--smoke).
 * Перед запуском: npm run build. Проект и browserEnabled сеются в settings.json
 * user-data (без BOM) до старта. Сессия открывается до клика по странице:
 * без активной сессии ChatView рисует .chat-empty и textarea нет.
 * Проверка «кнопка пропала при browserEnabled off» — в конце: setSettings+reload
 * до newSession ломает открытие вкладки сессии.
 * example.com больше не содержит h1 — смоук вставляет h1 в уже открытую страницу,
 * чтобы url остался https://example.com/ и селектор был h1. */
const { spawn, execFileSync } = require('node:child_process')
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const http = require('node:http')
const net = require('node:net')
const { chromium } = require('playwright-core')

const REPO = join(__dirname, '..', '..')
const PORT = Number(process.env.SMOKE_CDP_PORT || 9343)
const BROWSER_CDP_PORT = process.env.PIWRIGHT_BROWSER_CDP_PORT || '9344'
const CDP = `http://localhost:${PORT}`
const userData = mkdtempSync(join(tmpdir(), 'piwright-inspect-smoke-'))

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

async function composerValue(page) {
  return page.evaluate(() => document.querySelector('.composer textarea:not(.loop-exit)')?.value ?? '')
}

;(async () => {
  if (!(await portFree(PORT)) || !(await portFree(Number(BROWSER_CDP_PORT)))) {
    throw new Error(`port busy: app ${PORT} or browser CDP ${BROWSER_CDP_PORT}`)
  }
  seedSettings()
  console.log('user-data', userData)
  let proc = null
  let browser = null
  let agent = null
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
    const disabledEmpty = await page.locator('[data-testid="browser-inspect-btn"]').isDisabled()
    log('inspect disabled with no tabs', disabledEmpty)
    if (!disabledEmpty) failed = true

    const row = page.locator('.project-row', { hasText: 'piwright' }).first()
    await row.locator('button.icon', { hasText: '+' }).last().click()
    await page.waitForSelector('.session-row.current', { timeout: 90000 })
    const composer = page.locator('.composer textarea:not(.loop-exit)').first()
    await composer.waitFor({ timeout: 90000 })

    await page.locator('[data-testid="browser-tab-add"]').click()
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="browser-tab"]').length >= 1, null, { timeout: 15000 })
    await page.fill('[data-testid="browser-url"]', 'https://example.com')
    await page.press('[data-testid="browser-url"]', 'Enter')
    await page.waitForFunction(() => document.querySelector('[data-testid="browser-url"]')?.value.includes('example.com'), null, { timeout: 20000 })
    await page.waitForTimeout(800)

    const browserCdp = await page.evaluate(() => window.piwright.browserCdpEndpoint())
    if (typeof browserCdp !== 'string' || !browserCdp.includes(`:${BROWSER_CDP_PORT}/`)) {
      throw new Error(`browser CDP endpoint missing: ${JSON.stringify(browserCdp)}`)
    }
    agent = await chromium.connectOverCDP(`http://${browserCdp}`)
    let target
    const foundBy = Date.now() + 15000
    while (Date.now() < foundBy) {
      target = agent.contexts()[0].pages().find((item) => item.url().includes('example.com'))
      if (target !== undefined) break
      await sleep(300)
    }
    if (target === undefined) {
      const urls = agent.contexts().flatMap((ctx) => ctx.pages().map((item) => item.url()))
      throw new Error('example.com tab not visible to browser CDP: ' + JSON.stringify(urls))
    }
    const linkBy = Date.now() + 15000
    while (Date.now() < linkBy) {
      const ready = await target.evaluate(() => document.querySelector('a') !== null).catch(() => false)
      if (ready) break
      await sleep(300)
    }
    await target.evaluate(() => {
      if (document.querySelector('h1') !== null) return
      const h1 = document.createElement('h1')
      h1.textContent = 'Example'
      document.body.prepend(h1)
    })

    await composer.fill('hello')
    await page.evaluate(() => {
      const ta = document.querySelector('.composer textarea:not(.loop-exit)')
      ta.focus()
      ta.setSelectionRange(2, 2)
    })

    await page.locator('[data-testid="browser-inspect-btn"]').click()
    const armed = await page
      .waitForFunction(
        () => document.querySelector('[data-testid="browser-inspect-btn"]')?.getAttribute('aria-pressed') === 'true',
        null,
        { timeout: 8000 }
      )
      .then(() => true)
      .catch(() => false)
    if (!armed) {
      const diag = await page.evaluate(async () => {
        const list = await window.piwright.browserList()
        const id = list.tabs[0]?.id ?? ''
        const set = id.length > 0 ? await window.piwright.browserInspectSet(id, true) : null
        return { tabs: list.tabs.map((tab) => ({ id: tab.id, url: tab.url, inspecting: tab.inspecting })), set }
      })
      console.log('DIAG', JSON.stringify(diag))
      throw new Error('inspect did not arm')
    }
    log('inspect button pressed', true)

    const elementBox = async (selector) => {
      return target.evaluate((sel) => {
        const el = document.querySelector(sel)
        if (el === null) return { missing: true, text: document.body?.innerText?.slice(0, 180) ?? '', w: innerWidth, h: innerHeight }
        const rect = el.getBoundingClientRect()
        return { missing: false, x: rect.x, y: rect.y, width: rect.width, height: rect.height, w: innerWidth, h: innerHeight }
      }, selector)
    }
    const clickBox = async (selector) => {
      await target.evaluate((sel) => document.querySelector(sel)?.scrollIntoView({ block: 'center' }), selector)
      const deadline = Date.now() + 15000
      let box = null
      while (Date.now() < deadline) {
        box = await elementBox(selector)
        if (!box.missing && box.width > 0 && box.height > 0 && box.y >= 0 && box.y + box.height <= box.h) break
        await sleep(300)
      }
      if (box === null || box.missing || box.width === 0 || box.height === 0) throw new Error(`no box for ${selector} ${JSON.stringify(box)}`)
      await target.mouse.click(box.x + box.width / 2, box.y + Math.min(box.height / 2, 8))
    }
    await clickBox('h1')
    await page.waitForFunction(() => {
      const value = document.querySelector('.composer textarea:not(.loop-exit)')?.value ?? ''
      return value.includes('tag: h1') && value.includes('selector: h1') && value.includes('https://example.com/')
    }, null, { timeout: 10000 })
    const afterH1 = await composerValue(page)
    const caret = await page.evaluate(() => document.querySelector('.composer textarea:not(.loop-exit)').selectionStart)
    const h1ok = afterH1.includes('tag: h1') && afterH1.includes('selector: h1') && afterH1.startsWith('hello')
    log('h1 block in composer', h1ok, afterH1.slice(0, 220))
    log('typed text kept', afterH1.includes('hello'))
    log('caret stays', caret === 2, String(caret))
    const queryOk = !afterH1.includes('?') && afterH1.includes('url: https://example.com/')
    log('query stripped', queryOk)
    if (!h1ok || caret !== 2 || !queryOk) failed = true
    await page.waitForFunction(
      () => document.querySelector('[data-testid="browser-inspect-btn"]')?.getAttribute('aria-pressed') === 'false',
      null,
      { timeout: 5000 }
    )
    log('inspect off after pick', true)

    await page.locator('[data-testid="browser-inspect-btn"]').click()
    await page.waitForFunction(
      () => document.querySelector('[data-testid="browser-inspect-btn"]')?.getAttribute('aria-pressed') === 'true',
      null,
      { timeout: 5000 }
    )
    await clickBox('a')
    await page.waitForFunction(() => (document.querySelector('.composer textarea:not(.loop-exit)')?.value ?? '').includes('tag: a'), null, { timeout: 10000 })
    const afterLink = await composerValue(page)
    const linkOk = afterLink.includes('tag: a') && afterLink.includes('hello')
    log('link block in composer', linkOk, afterLink.includes('tag: a') ? 'tag:a' : afterLink.slice(0, 120))
    if (!linkOk) failed = true
    await page.waitForFunction(
      () => document.querySelector('[data-testid="browser-inspect-btn"]')?.getAttribute('aria-pressed') === 'false',
      null,
      { timeout: 5000 }
    )

    await agent.close()
    agent = null
    await page.locator('[data-testid="browser-tab-close"]').click()
    await page.waitForTimeout(300)
    const disabledAfter = await page.locator('[data-testid="browser-inspect-btn"]').isDisabled()
    log('inspect disabled after last tab', disabledAfter)
    if (!disabledAfter) failed = true

    await page.evaluate(() => window.piwright.setSettings({ browserEnabled: false }))
    await page.reload()
    await page.waitForSelector('.project-row', { timeout: 60000 })
    const hidden = (await page.locator('[data-testid="browser-inspect-btn"]').count()) === 0
    log('inspect hidden when browser disabled', hidden)
    if (!hidden) failed = true

    if (failed) throw new Error('smoke checks failed')
    passed = true
    console.log('SMOKE OK')
  } finally {
    if (agent !== null) await agent.close().catch(() => {})
    if (browser !== null) await browser.close().catch(() => {})
    killSmokeElectron()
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
