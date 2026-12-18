/* Smoke: session history preview is 3 rows, first expand loads the rest with a
 * loader under those rows, "Свернуть" sits on the right of the history header
 * and also below the list, second expand uses the cache. */
const { spawn, execFileSync } = require('node:child_process')
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const http = require('node:http')
const { chromium } = require('playwright-core')

const REPO = join(__dirname, '..', '..')
const PORT = 9253
const CDP = `http://localhost:${PORT}`
const userData = mkdtempSync(join(tmpdir(), 'piwright-history-collapse-'))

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

function seedSettings() {
  mkdirSync(userData, { recursive: true })
  const file = join(userData, 'settings.json')
  writeFileSync(
    file,
    JSON.stringify({
      language: 'ru',
      projects: [{ kind: 'native', dir: REPO, name: 'piwright' }],
      notifications: {
        sounds: { completion: '', await: '', error: '' },
        telegram: { chatId: '', events: { turnEnd: false, permission: false, question: false, error: false, loopEnd: false } },
        remote: { enabled: false, port: 7691, staticPin: '' },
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
    execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 20000 })
  } catch {
    /* already gone */
  }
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

async function historyCount(page) {
  return page.locator('.project .history-item:not(.sub)').count()
}

async function main() {
  seedSettings()
  killSmokeElectron()
  const proc = await launchApp()
  try {
    const browser = await chromium.connectOverCDP(CDP)
    const page = appPage(browser)
    await page.waitForSelector('.left-bar', { timeout: 30000 })
    const projects = page.locator('aside.sessions-panel:not(:has(.status-group))')
    if ((await projects.count()) === 0) {
      await page.locator('.left-bar button').nth(0).click()
      await sleep(400)
    }
    await page.waitForSelector('.project .history-head', { timeout: 20000 })
    await page.waitForFunction(
      () => document.querySelectorAll('.project .history-item:not(.sub)').length > 0 || document.body.innerText.includes('нет прошлых сессий'),
      { timeout: 90000 }
    )

    const preview = await historyCount(page)
    const showAll = page.locator('.project button.show-all').last()
    const showAllText = (await showAll.count()) > 0 ? (await showAll.innerText()).trim() : ''
    check('preview is 3', preview === 3, `count=${preview}`)
    check('show all without count', showAllText === 'Показать все', JSON.stringify(showAllText))
    check('no header collapse yet', (await page.locator('.history-head .show-all').count()) === 0)

    const loaderWatch = page.evaluate(() => new Promise((resolve) => {
      const start = performance.now()
      const timer = setInterval(() => {
        const text = document.body.innerText
        const n = document.querySelectorAll('.project .history-item:not(.sub)').length
        const loading = text.includes('загрузка…')
        if (loading && n <= 3) {
          clearInterval(timer)
          resolve({ loader: true, n, elapsed: Math.round(performance.now() - start) })
        }
        if (n > 3) {
          clearInterval(timer)
          resolve({ loader: loading, n, elapsed: Math.round(performance.now() - start) })
        }
        if (performance.now() - start > 20000) {
          clearInterval(timer)
          resolve({ loader: loading, n, timeout: true })
        }
      }, 16)
    }))
    await showAll.click()
    const seen = await loaderWatch
    check('loader under preview', seen.loader === true && seen.n <= 3, JSON.stringify(seen))

    await page.waitForFunction(
      () => document.querySelector('.history-head .show-all') !== null && document.querySelectorAll('.project .history-item:not(.sub)').length > 3,
      { timeout: 90000 }
    )
    const full = await historyCount(page)
    const headBtn = page.locator('.history-head .show-all')
    const bottomBtn = page.locator('.project-children > button.show-all')
    check('full list longer', full > 3, `count=${full}`)
    check('header collapse', (await headBtn.innerText()).trim() === 'Свернуть')
    check('bottom collapse', (await bottomBtn.innerText()).trim() === 'Свернуть')

    const headBox = await page.locator('.history-head').boundingBox()
    const btnBox = await headBtn.boundingBox()
    const panelBox = await projects.boundingBox()
    check(
      'collapse on the right',
      headBox !== null && btnBox !== null && btnBox.x > headBox.x + 40 && btnBox.x + btnBox.width <= headBox.x + headBox.width + 1,
      JSON.stringify({ headBox, btnBox })
    )
    check(
      'collapse inside panel',
      panelBox !== null && btnBox !== null && btnBox.x + btnBox.width <= panelBox.x + panelBox.width + 1,
      JSON.stringify({ panelBox, btnBox })
    )

    await headBtn.click()
    await page.waitForFunction(() => document.querySelectorAll('.project .history-item:not(.sub)').length === 3, { timeout: 5000 })
    const collapsedText = (await page.locator('.project button.show-all').last().innerText()).trim()
    check('collapsed back to 3', (await historyCount(page)) === 3)
    check('show all with count', /^Показать все \(\d+\)$/.test(collapsedText), JSON.stringify(collapsedText))
    check('header collapse hidden', (await page.locator('.history-head .show-all').count()) === 0)

    await page.locator('.project button.show-all').last().click()
    await sleep(200)
    const loading = await page.locator('.project .panel-hint', { hasText: 'загрузка…' }).count()
    check('second expand from cache', loading === 0 && (await historyCount(page)) === full, `loading=${loading} count=${await historyCount(page)} full=${full}`)
  } finally {
    if (proc.exitCode === null) {
      proc.kill()
    }
    killSmokeElectron()
    console.log(results.join('\n'))
    if (results.some((line) => line.startsWith('FAIL')) || results.length === 0) process.exitCode = 1
  }
}

main().catch((err) => {
  killSmokeElectron()
  console.error(err)
  process.exit(1)
})
