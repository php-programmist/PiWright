/* Pipeline tab. Build first: npm run build.
   Compiles fake-glab.cs into a temp glab.exe and puts it first on PATH.
   electron . --smoke --remote-debugging-port=9361 --user-data-dir=<tmp> */
const { spawn, execFileSync } = require('node:child_process')
const { mkdtempSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const http = require('node:http')
const { chromium } = require('playwright-core')

const REPO = join(__dirname, '..', '..')
const PORT = Number(process.env.SMOKE_CDP_PORT || 9361)
const CDP = `http://localhost:${PORT}`
const userData = mkdtempSync(join(tmpdir(), 'piwright-pipeline-'))
const fakeDir = mkdtempSync(join(tmpdir(), 'piwright-fake-glab-'))
const PROJECT = { kind: 'native', dir: 'D:/Projects/piwright', name: 'piwright' }

function fail(message) {
  console.error('FAIL', message)
  process.exitCode = 1
  throw new Error(message)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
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

function compileFakeGlab() {
  const finder = [
    "$csc = Get-ChildItem 'C:\\Windows\\Microsoft.NET\\Framework64' -Recurse -Filter csc.exe -ErrorAction SilentlyContinue |",
    '  Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName',
    'if (-not $csc) { exit 2 }',
    'Write-Output $csc'
  ].join('\n')
  const csc = execFileSync('powershell.exe', ['-NoProfile', '-Command', finder], { encoding: 'utf8', timeout: 20000 }).trim()
  if (csc.length === 0) fail('csc.exe not found')
  const out = join(fakeDir, 'glab.exe')
  execFileSync(csc, ['/nologo', `/out:${out}`, join(__dirname, 'fake-glab.cs')], { encoding: 'utf8', timeout: 30000 })
  return out
}

function electronEnv() {
  const env = { ...process.env }
  const key = Object.keys(env).find((name) => name.toLowerCase() === 'path') ?? 'PATH'
  const merged = `${fakeDir};${env[key] ?? ''}`
  env[key] = merged
  env.PATH = merged
  return env
}

async function launchApp() {
  const electronPath = require('electron')
  const proc = spawn(electronPath, [REPO, '--smoke', `--remote-debugging-port=${PORT}`, `--user-data-dir=${userData}`], {
    cwd: REPO,
    stdio: 'ignore',
    env: electronEnv()
  })
  const deadline = Date.now() + 60000
  while (!(await cdpAlive())) {
    if (proc.exitCode !== null) fail(`electron exited ${proc.exitCode} before CDP`)
    if (Date.now() > deadline) fail('CDP never came up')
    await sleep(500)
  }
  return proc
}

async function appPage(browser) {
  for (const candidate of browser.contexts().flatMap((context) => context.pages())) {
    const isApp = await candidate.evaluate(() => typeof window.piwright === 'object' && window.piwright !== null).catch(() => false)
    if (isApp) return candidate
  }
  return null
}

async function main() {
  compileFakeGlab()
  killSmokeElectron()
  const proc = await launchApp()
  let browser = null
  try {
    browser = await chromium.connectOverCDP(CDP)
    const page = await appPage(browser)
    if (!page) fail('no app page')
    await page.evaluate(async (project) => {
      const current = await window.piwright.getSettings()
      await window.piwright.setSettings({ ...current, gitlabEnabled: true, projects: [project] })
    }, PROJECT)
    await page.reload({ waitUntil: 'domcontentloaded' })
    const key = await page.evaluate(async () => {
      const settings = await window.piwright.getSettings()
      const dir = String(settings.projects?.[0]?.dir ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
      return `native\u0000${dir}`
    })
    await page.evaluate(async (tabKey) => {
      const current = await window.piwright.getSettings()
      await window.piwright.setSettings({
        ...current,
        lastProjectKey: tabKey,
        projectTabs: {
          ...current.projectTabs,
          [tabKey]: { tabs: [{ kind: 'gitlab-mr', iid: '7', title: 'Smoke merge request' }], activeIndex: 0 }
        }
      })
    }, key)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-testid="gitlab-mr-tab"]', { timeout: 20000 })
    await page.click('[data-testid="gitlab-toggle"]')
    await page.waitForSelector('[data-testid="gitlab-dock"]')
    await page.click('[data-testid="gitlab-segment-pipelines"]')
    await page.waitForSelector('[data-testid="gitlab-pipeline-row"]')
    await page.click('[data-testid="gitlab-pipeline-row"]')
    await page.waitForSelector('[data-testid="gitlab-pipeline-tab"]')
    await page.waitForSelector('[data-testid="gitlab-job-row"]')
    const first = await page.evaluate(() => document.querySelectorAll('[data-testid="gitlab-pipeline-tab"]').length)
    await page.click('[data-testid="gitlab-pipeline-row"]')
    const again = await page.evaluate(() => document.querySelectorAll('[data-testid="gitlab-pipeline-tab"]').length)
    if (first !== 1 || again !== 1) fail(`pipeline tabs ${first} then ${again}`)

    const layout = await page.evaluate(() => {
      const tab = document.querySelector('.gitlab-tab')
      const box = tab.getBoundingClientRect()
      const sticksOut = [...tab.querySelectorAll('h2, .gitlab-job-row, button, pre')].some((el) => {
        const rect = el.getBoundingClientRect()
        return rect.right > box.right + 1 || rect.left < box.left - 1
      })
      return {
        scroll: tab.scrollWidth > tab.clientWidth + 1,
        sticksOut,
        text: tab.textContent ?? ''
      }
    })
    if (layout.scroll) fail(`horizontal scroll ${JSON.stringify(layout)}`)
    if (layout.sticksOut) fail(`content outside tab ${JSON.stringify(layout)}`)
    if (!layout.text.includes('#90') || !layout.text.includes('abcdef12') || !layout.text.includes('unit') || !layout.text.includes('failed')) {
      fail(`pipeline tab ${layout.text}`)
    }

    await page.click('[data-testid="gitlab-job-row"]')
    await page.waitForSelector('[data-testid="gitlab-job-log"]')
    const log = await page.evaluate(() => document.querySelector('[data-testid="gitlab-job-log"]')?.textContent ?? '')
    if (!log.includes('smoke-log-line') || log.includes('\u001b') || !log.includes('red')) fail(`job log ${JSON.stringify(log)}`)

    await page.click('[data-testid="gitlab-job-retry"]')
    await page.waitForFunction(() => (document.querySelector('[data-testid="gitlab-pipeline-output"]')?.textContent ?? '').includes('retried'))
    const retryDialog = await page.evaluate(() => document.querySelector('[data-testid="gitlab-ci-confirm"]') !== null)
    if (retryDialog) fail('retry opened a confirm dialog')

    await page.click('[data-testid="gitlab-pipeline-cancel"]')
    await page.waitForSelector('[data-testid="gitlab-ci-confirm"]')
    await page.click('[data-testid="gitlab-ci-confirm-no"]')
    await page.waitForFunction(() => document.querySelector('[data-testid="gitlab-ci-confirm"]') === null)
    const still = await page.evaluate(() => document.querySelector('[data-testid="gitlab-pipeline-output"]')?.textContent ?? '')
    if (still.includes('pipeline canceled')) fail(`cancel ran without confirm ${still}`)

    await page.click('[data-testid="gitlab-pipeline-cancel"]')
    await page.click('[data-testid="gitlab-ci-confirm-yes"]')
    await page.waitForFunction(() => (document.querySelector('[data-testid="gitlab-pipeline-output"]')?.textContent ?? '').includes('pipeline canceled'))
    const gone = await page.evaluate(() => document.querySelector('[data-testid="gitlab-ci-confirm"]') !== null)
    if (gone) fail('confirm stayed open')
    console.log('SMOKE OK')
  } finally {
    if (browser !== null) await browser.close().catch(() => undefined)
    killSmokeElectron()
    if (proc.exitCode === null) {
      proc.kill()
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
