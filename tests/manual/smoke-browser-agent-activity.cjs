/* Смоук: агентский navigate+click подсвечивает элемент и ставит бейдж на вкладке.
 * Бейдж есть и на фоновой вкладке, гаснет через ~20s. Иконка 14×14 не сдвигает заголовок при ширине 320.
 * Сам поднимает собранный electron (--smoke). Перед запуском: npm run build.
 * Запуск: node tests/manual/smoke-browser-agent-activity.cjs */
const { spawn, execFileSync } = require('node:child_process')
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')
const http = require('node:http')
const net = require('node:net')
const zlib = require('node:zlib')
const { chromium } = require('playwright-core')

const REPO = join(__dirname, '..', '..')
const PORT = Number(process.env.SMOKE_CDP_PORT || 9375)
const BROWSER_CDP_PORT = process.env.PIWRIGHT_BROWSER_CDP_PORT || '9376'
const CDP = `http://localhost:${PORT}`
let BROWSER_CDP = `localhost:${BROWSER_CDP_PORT}`
const userData = mkdtempSync(join(tmpdir(), 'piwright-agent-activity-'))

const PAGE_HTML =
  '<title>HHHHHHHHHHHHHHHHHHHHHHHHHHHH</title>' +
  '<style>html,body{margin:0;background:#fff;color:#111}button{display:block;width:480px;height:280px;background:#fff;border:0;font-size:28px}</style>' +
  '<button id="go">go</button>' +
  '<script>document.getElementById("go").addEventListener("click",()=>{document.title="CLICKED"})</script>'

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
      panels: { browser: { open: true, width: 320, devTools: false, devToolsHeight: 240 } },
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
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(PAGE_HTML)
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      resolve({ server, url: `http://127.0.0.1:${port}/` })
    })
  })
}

async function jsonList() {
  const res = await fetch(`http://${BROWSER_CDP}/json/list`)
  if (!res.ok) throw new Error(`json/list HTTP ${res.status}`)
  const list = await res.json()
  return list.filter((entry) => entry.type === 'page')
}

async function layout(page) {
  return page.evaluate(() => {
    const panel = document.querySelector('[data-testid="browser-panel"]')
    const bar = document.querySelector('[data-testid="browser-tabbar"]')
    const tabs = [...document.querySelectorAll('[data-testid="browser-tab"]')].map((el) => {
      const title = el.querySelector('.browser-tab-title')
      const icon = el.querySelector('[data-testid="browser-tab-agent"]')
      const tr = title instanceof HTMLElement ? title.getBoundingClientRect() : null
      const ir = icon instanceof Element ? icon.getBoundingClientRect() : null
      const er = el.getBoundingClientRect()
      return {
        id: el.getAttribute('data-tabid'),
        active: el.classList.contains('active'),
        title: title?.textContent ?? '',
        titleX: tr === null ? null : tr.x,
        icon: ir === null ? null : { w: ir.width, h: ir.height, left: ir.left, right: ir.right },
        tabLeft: er.left,
        tabRight: er.right
      }
    })
    return {
      panelW: panel instanceof Element ? panel.getBoundingClientRect().width : 0,
      barScroll: bar instanceof Element ? bar.scrollWidth : 0,
      barClient: bar instanceof Element ? bar.clientWidth : 0,
      tabs
    }
  })
}

function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a png')
  let offset = 8
  let width = 0
  let height = 0
  let colorType = 0
  let interlace = 0
  const idat = []
  while (offset + 8 <= buf.length) {
    const len = buf.readUInt32BE(offset)
    const type = buf.toString('ascii', offset + 4, offset + 8)
    const data = buf.subarray(offset + 8, offset + 8 + len)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      colorType = data[9]
      interlace = data[12]
    } else if (type === 'IDAT') idat.push(data)
    else if (type === 'IEND') break
    offset += 12 + len
  }
  if (interlace !== 0) throw new Error(`interlaced png (${interlace})`)
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0
  if (bpp === 0) throw new Error(`unsupported png color ${colorType}`)
  const raw = zlib.inflateSync(Buffer.concat(idat))
  const stride = width * bpp
  const pixels = Buffer.alloc(height * stride)
  let src = 0
  for (let y = 0; y < height; y++) {
    const filter = raw[src++]
    const row = y * stride
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? pixels[row + i - bpp] : 0
      const up = y > 0 ? pixels[row - stride + i] : 0
      const ul = y > 0 && i >= bpp ? pixels[row - stride + i - bpp] : 0
      const v = raw[src++]
      let out = v
      if (filter === 1) out = v + left
      else if (filter === 2) out = v + up
      else if (filter === 3) out = v + ((left + up) >> 1)
      else if (filter === 4) {
        const p = left + up - ul
        const pa = Math.abs(p - left)
        const pb = Math.abs(p - up)
        const pc = Math.abs(p - ul)
        const pr = pa <= pb && pa <= pc ? left : pb <= pc ? up : ul
        out = v + pr
      } else if (filter !== 0) throw new Error(`png filter ${filter}`)
      pixels[row + i] = out & 255
    }
  }
  return { width, height, bpp, pixels }
}

function countAmber(png) {
  const { width, height, bpp, pixels } = decodePng(png)
  let n = 0
  for (let i = 0; i < width * height; i++) {
    const o = i * bpp
    const r = pixels[o]
    const g = pixels[o + 1]
    const b = pixels[o + 2]
    if (r > 220 && g > 160 && g < 245 && b > 70 && b < 190 && r - b > 40) n++
  }
  return n
}

async function loadTools() {
  const tmp = mkdtempSync(join(tmpdir(), 'piwright-agent-tools-'))
  copyFileSync(join(REPO, 'resources/browser/lib/cdp.ts'), join(tmp, 'cdp.ts'))
  const toolsSrc = readFileSync(join(REPO, 'resources/browser/lib/tools.ts'), 'utf8').replaceAll("from './cdp'", "from './cdp.ts'")
  writeFileSync(join(tmp, 'tools.ts'), toolsSrc)
  process.env.PIWRIGHT_BROWSER_CDP = BROWSER_CDP
  return import(pathToFileURL(join(tmp, 'tools.ts')).href)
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

    const before = await layout(page)
    const first = before.tabs[0]
    check('panel width 320', Math.abs(before.panelW - 320) < 2, `width=${before.panelW}`)
    check('no agent icon before a command', first !== undefined && first.icon === null, JSON.stringify(before.tabs))
    if (first === undefined) throw new Error('no tab')

    await page.locator('[data-testid="browser-tab-add"]').click()
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="browser-tab"]').length >= 2, null, { timeout: 10000 })
    await page.evaluate((id) => {
      const tabs = [...document.querySelectorAll('[data-testid="browser-tab"]')]
      tabs.find((el) => el.getAttribute('data-tabid') !== id)?.click()
    }, first.id)
    await page.waitForFunction(
      (id) => document.querySelector(`[data-testid="browser-tab"][data-tabid="${id}"]`)?.classList.contains('active') !== true,
      first.id,
      { timeout: 5000 }
    )

    BROWSER_CDP = await page.evaluate(() => window.piwright.browserCdpEndpoint())
    if (typeof BROWSER_CDP !== 'string' || !BROWSER_CDP.includes(`:${BROWSER_CDP_PORT}/`)) {
      throw new Error(`browser CDP endpoint missing: ${JSON.stringify(BROWSER_CDP)}`)
    }
    let list = []
    for (let i = 0; i < 20; i++) {
      list = await jsonList().catch(() => [])
      if (list.length >= 2 && list.some((entry) => entry.piwrightActive !== true)) break
      await sleep(300)
    }
    const background = list.find((entry) => entry.piwrightActive !== true)
    check('background target listed', background !== undefined, JSON.stringify(list.map((t) => ({ id: t.id, active: t.piwrightActive }))))
    if (background === undefined) throw new Error('no background target')

    const tools = await loadTools()
    const navBg = await tools.browserNavigate({ url: pages.url, tab: background.id })
    check('navigate background tab', navBg.text.includes('Title: HHHHHHHHHHHHHHHHHHHHHHHHHHHH'), navBg.text.split('\n')[0])

    let withBadge = null
    for (let i = 0; i < 25; i++) {
      withBadge = await layout(page)
      const bg = withBadge.tabs.find((tab) => tab.id === first.id)
      if (bg !== undefined && bg.active === false && bg.icon !== null) break
      await sleep(200)
    }
    const bgTab = withBadge.tabs.find((tab) => tab.id === first.id)
    check('badge on background tab', bgTab !== undefined && bgTab.active === false && bgTab.icon !== null, JSON.stringify(withBadge.tabs))
    check(
      'icon is 14x14 inside the tab',
      bgTab?.icon !== null &&
        bgTab?.icon !== undefined &&
        Math.abs(bgTab.icon.w - 14) < 0.5 &&
        Math.abs(bgTab.icon.h - 14) < 0.5 &&
        bgTab.icon.left >= bgTab.tabLeft - 0.5 &&
        bgTab.icon.right <= bgTab.tabRight + 0.5,
      JSON.stringify(bgTab)
    )
    check(
      'title does not shift',
      first.titleX !== null && bgTab?.titleX !== null && Math.abs((bgTab?.titleX ?? 0) - first.titleX) <= 1,
      `before=${first.titleX} after=${bgTab?.titleX}`
    )
    check(
      'icon does not grow the tab past 170px',
      bgTab !== undefined && bgTab.tabRight - bgTab.tabLeft <= 170.5,
      `width=${bgTab === undefined ? 'missing' : bgTab.tabRight - bgTab.tabLeft}`
    )

    await page.evaluate((id) => {
      const tabs = [...document.querySelectorAll('[data-testid="browser-tab"]')]
      const other = tabs.find((el) => el.getAttribute('data-tabid') !== id)
      other?.querySelector('[data-testid="browser-tab-close"]')?.click()
    }, first.id)
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="browser-tab"]').length === 1, null, { timeout: 5000 })
    const alone = await layout(page)
    check(
      'no horizontal overflow at panel width 320',
      alone.tabs.length === 1 && alone.barScroll <= alone.barClient + 1 && alone.tabs[0]?.icon !== null,
      `scroll=${alone.barScroll} client=${alone.barClient} panel=${alone.panelW}`
    )

    await page.evaluate((id) => {
      document.querySelector(`[data-testid="browser-tab"][data-tabid="${id}"]`)?.click()
    }, first.id)
    await page.waitForFunction(
      (id) => document.querySelector(`[data-testid="browser-tab"][data-tabid="${id}"]`)?.classList.contains('active') === true,
      first.id,
      { timeout: 5000 }
    )

    let shown = null
    for (let i = 0; i < 20; i++) {
      const now = await jsonList()
      shown = now.find((entry) => entry.piwrightActive === true && String(entry.url).includes('127.0.0.1'))
      if (shown !== undefined) break
      await sleep(200)
    }
    check('shown tab is the navigated page', shown !== undefined, shown ? String(shown.url) : 'missing')
    if (shown === undefined) throw new Error('shown tab missing')

    const beforeShot = await tools.browserScreenshot({ tab: shown.id })
    const beforePng = Buffer.from(beforeShot.images?.[0]?.data ?? '', 'base64')
    const beforeAmber = countAmber(beforePng)
    check('page has no highlight before click', beforeAmber < 50, `amber=${beforeAmber}`)

    const snap = await tools.browserSnapshot({ tab: shown.id })
    const ref = (snap.text.match(/- button "go"[^\n]*\[ref=(e\d+)\]/) || [])[1]
    check('snapshot has the button', typeof ref === 'string', ref ?? snap.text.slice(0, 500))
    if (typeof ref !== 'string') throw new Error('no button ref')

    const click = await tools.browserClick({ ref, tab: shown.id })
    check('click shown tab', click.text.includes(`Clicked ${ref}`), click.text)
    const duringShot = await tools.browserScreenshot({ tab: shown.id })
    const duringAmber = countAmber(Buffer.from(duringShot.images?.[0]?.data ?? '', 'base64'))
    check('highlight visible after click', duringAmber > beforeAmber + 500, `before=${beforeAmber} during=${duringAmber}`)

    await sleep(1700)
    const afterShot = await tools.browserScreenshot({ tab: shown.id })
    const afterAmber = countAmber(Buffer.from(afterShot.images?.[0]?.data ?? '', 'base64'))
    check('highlight gone after ~1.5s', afterAmber < 50, `amber=${afterAmber}`)

    let uiTitle = ''
    for (let i = 0; i < 15; i++) {
      const now = await layout(page)
      uiTitle = now.tabs.find((tab) => tab.id === first.id)?.title ?? ''
      if (uiTitle.includes('CLICKED')) break
      await sleep(200)
    }
    check('click changed the page title', uiTitle.includes('CLICKED'), uiTitle)

    const still = await layout(page)
    check('badge still up before 20s', still.tabs.find((tab) => tab.id === first.id)?.icon !== null, JSON.stringify(still.tabs))
    const quietSince = Date.now()
    await sleep(20500)
    const cleared = await layout(page)
    check('waited 20s', Date.now() - quietSince >= 20000, `${Date.now() - quietSince}ms`)
    check('badge cleared 20s after the last command', cleared.tabs.find((tab) => tab.id === first.id)?.icon === null, JSON.stringify(cleared.tabs))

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
