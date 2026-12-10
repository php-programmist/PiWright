/* Create-MR modal. Build first: npm run build.
   Compiles fake-glab.cs into a temp glab.exe and puts it first on PATH.
   electron . --smoke --remote-debugging-port=9355 --user-data-dir=<tmp> */
const { spawn, execFileSync } = require('node:child_process')
const { mkdtempSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const http = require('node:http')
const { chromium } = require('playwright-core')

const REPO = join(__dirname, '..', '..')
const PORT = Number(process.env.SMOKE_CDP_PORT || 9355)
const CDP = `http://localhost:${PORT}`
const userData = mkdtempSync(join(tmpdir(), 'piwright-create-mr-'))
const fakeDir = mkdtempSync(join(tmpdir(), 'piwright-fake-glab-'))
const repoDir = mkdtempSync(join(tmpdir(), 'piwright-mr-title-repo-'))
const PROJECT = { kind: 'native', dir: repoDir, name: 'mr-title' }

function git(args) {
  execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' })
}

function seedRepo() {
  git(['init', '-q', '-b', 'main'])
  git(['config', 'user.email', 'test@test'])
  git(['config', 'user.name', 'test'])
  writeFileSync(join(repoDir, 'a.txt'), 'hello')
  git(['add', '.'])
  git(['commit', '-q', '-m', 'init'])
  git(['checkout', '-q', '-b', 'mr-src'])
  git(['commit', '-q', '--allow-empty', '-m', 'older-subject'])
  git(['commit', '-q', '--allow-empty', '-m', 'newer-subject'])
}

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
  seedRepo()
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
    await page.click('[data-testid="gitlab-create-mr"]')
    await page.waitForSelector('[data-testid="gitlab-create-mr-dialog"]')
    await page.waitForFunction(() => {
      const source = document.querySelector('[data-testid="gitlab-create-source"]')
      const target = document.querySelector('[data-testid="gitlab-create-target"]')
      const title = document.querySelector('[data-testid="gitlab-create-title-input"]')
      return (
        source instanceof HTMLInputElement &&
        source.value === 'mr-src' &&
        target instanceof HTMLSelectElement &&
        target.value === 'main' &&
        title instanceof HTMLInputElement &&
        title.value === 'older-subject'
      )
    }, null, { timeout: 20000 })

    const opened = await page.evaluate(() => {
      const dialog = document.querySelector('[data-testid="gitlab-create-mr-dialog"]')
      const box = dialog?.querySelector('.gitlab-create-dialog')
      const rect = box?.getBoundingClientRect()
      const source = document.querySelector('[data-testid="gitlab-create-source"]')
      const draft = document.querySelector('[data-testid="gitlab-create-draft"]')
      const submit = document.querySelector('[data-testid="gitlab-create-submit"]')
      const sticksOut = box
        ? [...box.querySelectorAll('input, select, textarea, button, span')].some((el) => {
            const item = el.getBoundingClientRect()
            return item.width > 0 && (item.right > rect.right + 1 || item.left < rect.left - 1)
          })
        : true
      return {
        tabs: document.querySelectorAll('.tab.gitlab-mr').length,
        readOnly: source instanceof HTMLInputElement && source.readOnly,
        draft: draft instanceof HTMLInputElement && draft.checked,
        title: document.querySelector('[data-testid="gitlab-create-title-input"]') instanceof HTMLInputElement
          ? document.querySelector('[data-testid="gitlab-create-title-input"]').value
          : '',
        submitDisabled: submit instanceof HTMLButtonElement && submit.disabled,
        sticksOut,
        scroll: box ? box.scrollWidth > box.clientWidth + 1 : true
      }
    })
    if (opened.tabs !== 1) fail(`create opened a tab ${JSON.stringify(opened)}`)
    if (!opened.readOnly) fail('source branch is editable')
    if (opened.draft) fail('draft defaults to checked')
    if (opened.title !== 'older-subject') fail(`title ${opened.title}`)
    if (opened.submitDisabled) fail('submit disabled after autofill')
    await page.selectOption('[data-testid="gitlab-create-target"]', 'mr-src')
    await sleep(500)
    const kept = await page.evaluate(() => {
      const title = document.querySelector('[data-testid="gitlab-create-title-input"]')
      return title instanceof HTMLInputElement ? title.value : ''
    })
    if (kept !== 'older-subject') fail(`target change rewrote title ${kept}`)
    if (opened.sticksOut || opened.scroll) fail(`dialog overflow ${JSON.stringify(opened)}`)

    await page.fill('[data-testid="gitlab-create-title-input"]', 'fail')
    const enabled = await page.evaluate(() => {
      const submit = document.querySelector('[data-testid="gitlab-create-submit"]')
      return submit instanceof HTMLButtonElement && !submit.disabled
    })
    if (!enabled) fail('submit stayed disabled after a title')
    await page.click('[data-testid="gitlab-create-submit"]')
    await page.waitForSelector('[data-testid="gitlab-create-error"]', { timeout: 20000 })
    const failure = await page.evaluate(() => ({
      open: document.querySelector('[data-testid="gitlab-create-mr-dialog"]') !== null,
      error: document.querySelector('[data-testid="gitlab-create-error"]')?.textContent ?? '',
      submitDisabled: document.querySelector('[data-testid="gitlab-create-submit"]') instanceof HTMLButtonElement
        && document.querySelector('[data-testid="gitlab-create-submit"]').disabled
    }))
    if (!failure.open) fail('modal closed after glab failure')
    if (!failure.error.includes('create denied')) fail(`stderr ${failure.error}`)
    if (failure.submitDisabled) fail('submit stayed disabled after failure')

    await page.fill('[data-testid="gitlab-create-title-input"]', 'Created')
    await page.click('[data-testid="gitlab-create-submit"]')
    await page.waitForSelector('[data-testid="gitlab-create-mr-dialog"]', { state: 'detached', timeout: 20000 })
    await page.waitForFunction(() => (document.querySelector('[data-testid="gitlab-mr-title"]')?.textContent ?? '').includes('!21'), null, {
      timeout: 20000
    })
    await page.waitForFunction(() => (document.querySelector('[data-testid="gitlab-mr-row"]')?.textContent ?? '').includes('!21'), null, {
      timeout: 20000
    })
    await page.screenshot({ path: join(__dirname, 'out-gitlab-create-mr.png') })
    console.log('SMOKE OK')
  } finally {
    if (browser !== null) await browser.close().catch(() => {})
    if (proc.exitCode === null) {
      try { process.kill(proc.pid) } catch { /* already gone */ }
    }
    killSmokeElectron()
  }
}

main().catch((err) => {
  console.error(err)
  killSmokeElectron()
  process.exit(1)
})
