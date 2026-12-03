/* Смоук: тулза кликает фоновый таб, его UI меняется, активный таб не трогается.
 * Сам поднимает собранный electron (--smoke). Перед запуском: npm run build.
 * Запуск: node tests/manual/smoke-browser-tab.cjs */
const { spawn, execFileSync } = require('node:child_process')
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')
const http = require('node:http')
const net = require('node:net')
const { chromium } = require('playwright-core')

const REPO = join(__dirname, '..', '..')
const PORT = Number(process.env.SMOKE_CDP_PORT || 9363)
const BROWSER_CDP_PORT = process.env.PIWRIGHT_BROWSER_CDP_PORT || '9364'
const CDP = `http://localhost:${PORT}`
let BROWSER_CDP = `localhost:${BROWSER_CDP_PORT}`
const userData = mkdtempSync(join(tmpdir(), 'piwright-tab-smoke-'))

const ACTIVE_HTML = '<title>ACTIVE</title><p>stay</p>'
const BG_HTML = '<title>BG</title><a id="go" href="/go">go</a>'
const CLICKED_HTML = '<title>CLICKED</title><p>ok</p>'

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

function startPages() {
  const server = http.createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]
    const body = path === '/bg' ? BG_HTML : path === '/go' ? CLICKED_HTML : ACTIVE_HTML
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(body)
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      resolve({
        server,
        activeUrl: `http://127.0.0.1:${port}/active`,
        bgUrl: `http://127.0.0.1:${port}/bg`
      })
    })
  })
}

async function jsonList() {
  const res = await fetch(`http://${BROWSER_CDP}/json/list`)
  if (!res.ok) throw new Error(`json/list HTTP ${res.status}`)
  const list = await res.json()
  return list.filter((entry) => entry.type === 'page')
}

async function uiState(page) {
  return page.evaluate(() => {
    const tabs = [...document.querySelectorAll('[data-testid="browser-tab"]')]
    return {
      url: document.querySelector('[data-testid="browser-url"]')?.value ?? '',
      activeIndex: tabs.findIndex((el) => el.classList.contains('active')),
      titles: tabs.map((el) => el.querySelector('.browser-tab-title')?.textContent ?? '')
    }
  })
}

;(async () => {
  if (!(await portFree(PORT)) || !(await portFree(Number(BROWSER_CDP_PORT)))) {
    throw new Error(`port busy: app ${PORT} or browser CDP ${BROWSER_CDP_PORT}`)
  }
  seedSettings()
  console.log('user-data', userData)
  const pages = await startPages()
  let browser = null
  let failed = false
  let passed = false
  const check = (name, ok, extra) => {
    if (!ok) failed = true
    log(name, ok, extra)
  }
  try {
    await launchApp()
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
    await page.locator('[data-testid="browser-tab-add"]').click()
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="browser-tab"]').length >= 1, null, { timeout: 10000 })
    BROWSER_CDP = await page.evaluate(() => window.piwright.browserCdpEndpoint())
    if (typeof BROWSER_CDP !== 'string' || !BROWSER_CDP.includes(`:${BROWSER_CDP_PORT}/`)) {
      throw new Error(`browser CDP endpoint missing: ${JSON.stringify(BROWSER_CDP)}`)
    }

    let list = []
    for (let i = 0; i < 20; i++) {
      list = await jsonList().catch(() => [])
      if (list.length > 0) break
      await sleep(300)
    }
    check('cdp proxy lists the first tab', list.length === 1, JSON.stringify(list.map((t) => t.url)))

    const tmp = mkdtempSync(join(tmpdir(), 'piwright-tab-tools-'))
    copyFileSync(join(REPO, 'resources/browser/lib/cdp.ts'), join(tmp, 'cdp.ts'))
    const toolsSrc = readFileSync(join(REPO, 'resources/browser/lib/tools.ts'), 'utf8').replaceAll("from './cdp'", "from './cdp.ts'")
    writeFileSync(join(tmp, 'tools.ts'), toolsSrc)
    process.env.PIWRIGHT_BROWSER_CDP = BROWSER_CDP
    const tools = await import(pathToFileURL(join(tmp, 'tools.ts')).href)

    const navActive = await tools.browserNavigate({ url: pages.activeUrl })
    check('navigate active tab', navActive.text.includes('Title: ACTIVE'), navActive.text.split('\n')[0])
    await page.waitForFunction(() => document.querySelector('[data-testid="browser-url"]')?.value.includes('/active'), null, { timeout: 10000 })

    await page.locator('[data-testid="browser-tab-add"]').click()
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="browser-tab"]').length >= 2, null, { timeout: 10000 })
    await page.evaluate(() => {
      const tabs = [...document.querySelectorAll('[data-testid="browser-tab"]')]
      tabs.find((el) => !el.classList.contains('active'))?.click()
    })
    await page.waitForFunction(() => document.querySelector('[data-testid="browser-url"]')?.value.includes('/active'), null, { timeout: 10000 })

    list = await jsonList()
    const background = list.find((entry) => !String(entry.url).includes('/active'))
    const active = list.find((entry) => String(entry.url).includes('/active'))
    check('background tab id', background !== undefined && active !== undefined, JSON.stringify(list.map((t) => ({ id: t.id, url: t.url }))))
    if (background === undefined || active === undefined) throw new Error('could not tell tabs apart')

    const before = await uiState(page)
    const navBg = await tools.browserNavigate({ url: pages.bgUrl, tab: background.id })
    check('navigate background tab', navBg.text.includes('Title: BG') && navBg.text.includes(background.id), navBg.text.split('\n').slice(0, 3).join(' | '))
    const afterNav = await uiState(page)
    check('active url stays after background navigate', afterNav.url.includes('/active'), afterNav.url.slice(0, 80))
    check('active tab index stays after background navigate', afterNav.activeIndex === before.activeIndex, `before=${before.activeIndex} after=${afterNav.activeIndex}`)

    const snap = await tools.browserSnapshot({ tab: background.id })
    const linkRef = (snap.text.match(/- link "go"[^\n]*\[ref=(e\d+)\]/) || [])[1]
    check('background snapshot has the link', typeof linkRef === 'string', linkRef ?? snap.text.slice(0, 400))
    if (typeof linkRef !== 'string') throw new Error('no link ref')

    const click = await tools.browserClick({ ref: linkRef, tab: background.id })
    check('click background tab', click.text.includes(`Clicked ${linkRef}`) && click.text.includes(background.id), click.text)

    let clicked = null
    for (let i = 0; i < 25; i++) {
      const now = await jsonList()
      clicked = now.find((entry) => entry.id === background.id)
      if (clicked && String(clicked.url).includes('/go')) break
      await sleep(200)
    }
    check('background url changed', clicked !== undefined && String(clicked.url).includes('/go'), clicked ? `${clicked.title} ${String(clicked.url)}` : 'missing')
    const activeAfter = (await jsonList()).find((entry) => entry.id === active.id)
    check(
      'active target url untouched',
      activeAfter !== undefined && String(activeAfter.url).includes('/active') && !String(activeAfter.url).includes('/go'),
      activeAfter ? String(activeAfter.url) : 'missing'
    )

    let ui = await uiState(page)
    for (let i = 0; i < 15 && !ui.titles.some((title) => title.includes('CLICKED')); i++) {
      await sleep(200)
      ui = await uiState(page)
    }
    check('background tab title updated in the tab bar', ui.titles.some((title) => title.includes('CLICKED')), JSON.stringify(ui.titles))
    check('active tab title untouched', ui.titles[ui.activeIndex] === 'ACTIVE', JSON.stringify(ui))
    check('address bar still the active tab', ui.url.includes('/active') && !ui.url.includes('/go'), ui.url)
    check('active tab index untouched', ui.activeIndex === before.activeIndex, `before=${before.activeIndex} after=${ui.activeIndex}`)

    if (failed) throw new Error('smoke checks failed')
    passed = true
    console.log('SMOKE OK')
  } finally {
    if (browser !== null) await browser.close().catch(() => {})
    pages.server.close()
    killSmokeElectron()
    if (!passed) console.log('kept user-data', userData)
    else {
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
  process.exit(passed ? 0 : 1)
})().catch((err) => {
  console.error('SMOKE ERROR', err)
  killSmokeElectron()
  process.exit(1)
})
