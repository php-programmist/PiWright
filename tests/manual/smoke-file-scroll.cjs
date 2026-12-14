/* Smoke: file tab switch restores Monaco scroll and markdown preview scroll. */
const { spawn } = require('node:child_process')
const { mkdtempSync, mkdirSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const http = require('node:http')
const { chromium } = require('playwright-core')

const REPO = join(__dirname, '..', '..')
const PORT = 9241
const CDP = `http://localhost:${PORT}`
const userData = mkdtempSync(join(tmpdir(), 'piwright-filescroll-user-'))
const projDir = mkdtempSync(join(tmpdir(), 'piwright-filescroll-proj-'))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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
  writeFileSync(
    join(userData, 'settings.json'),
    JSON.stringify({
      projects: [{ kind: 'native', dir: projDir }],
      notifications: {
        sounds: { completion: '', await: '', error: '' },
        telegram: { chatId: '', events: { turnEnd: false, permission: false, question: false, error: false, loopEnd: false } },
        remote: { enabled: false, port: 7691, staticPin: '' },
        backgroundGraceMinutes: 30
      }
    }),
    'utf8'
  )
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

async function openFile(page, name) {
  const row = page.locator('.files-body .tree-row.file', { hasText: name }).first()
  await row.click()
}

async function showTab(page, name) {
  await page.locator('.tab.file', { hasText: name }).first().click()
}

function monacoEval(action) {
  const el = document.querySelector('.file-editor')
  if (el === null) return { error: 'no .file-editor' }
  const fiberKey = Object.keys(el).find((k) => k.startsWith('__reactFiber$'))
  if (fiberKey === undefined) return { error: 'no fiber' }
  let fiber = el[fiberKey]
  let editor = null
  while (fiber !== null && editor === null) {
    let hook = fiber.memoizedState
    while (hook !== null) {
      const ref = hook.memoizedState
      if (
        ref !== null &&
        typeof ref === 'object' &&
        ref.current !== null &&
        typeof ref.current.getScrollTop === 'function' &&
        typeof ref.current.setScrollTop === 'function'
      ) {
        editor = ref.current
        break
      }
      hook = hook.next
    }
    fiber = fiber.return
  }
  if (editor === null) return { error: 'editor ref not found' }
  if (action === 'scroll') {
    editor.revealLine(90)
    editor.setScrollTop(Math.max(editor.getScrollTop(), 700))
  }
  return { scrollTop: editor.getScrollTop(), line: editor.getPosition()?.lineNumber ?? 0 }
}

async function scrollMonaco(page) {
  const marker = await page.evaluate(monacoEval, 'scroll')
  if (marker.error !== undefined || marker.scrollTop < 200) {
    throw new Error(`monaco did not scroll: ${JSON.stringify(marker)}`)
  }
  return marker
}

async function waitMonacoScrolled(page) {
  const deadline = Date.now() + 8000
  let marker = null
  while (Date.now() < deadline) {
    marker = await page.evaluate(monacoEval, 'read')
    if (marker.error === undefined && marker.scrollTop >= 200) return marker
    await sleep(100)
  }
  throw new Error(`monaco scroll not restored: ${JSON.stringify(marker)}`)
}

async function main() {
  const md = Array.from({ length: 180 }, (_, i) => `Block ${String(i + 1).padStart(3, '0')}\n\n${'word '.repeat(30)}`).join('\n\n')
  const txt = Array.from({ length: 400 }, (_, i) => `L${String(i + 1).padStart(4, '0')} ${'x'.repeat(60)}`).join('\n')
  writeFileSync(join(projDir, 'long.md'), md, 'utf8')
  writeFileSync(join(projDir, 'long.txt'), txt, 'utf8')
  seedSettings()
  const proc = await launchApp()
  try {
    const browser = await chromium.connectOverCDP(CDP)
    const page = browser.contexts().flatMap((c) => c.pages()).find((p) => !p.url().startsWith('devtools://'))
    if (page === undefined) throw new Error('no app page')
    await page.waitForSelector('.project-row', { timeout: 30000 })
    await page.locator('.project-row').first().locator('button.icon', { hasText: '+' }).last().click()
    await page.waitForSelector('.session-row.current', { timeout: 90000 })

    const filesBtn = await page.$('button[title="Files"], button[title="Файлы"]')
    if (filesBtn === null) throw new Error('Files button missing')
    await filesBtn.click()
    await page.waitForSelector('.files-body .tree-row', { timeout: 20000 })

    await openFile(page, 'long.md')
    await page.waitForSelector('.file-body .md-live', { timeout: 20000 })
    await page.waitForFunction(() => {
      const el = document.querySelector('.md-live')
      return el !== null && el.scrollHeight > el.clientHeight + 200
    })
    const previewTop = await page.evaluate(() => {
      const el = document.querySelector('.md-live')
      el.scrollTop = 480
      return el.scrollTop
    })
    if (previewTop < 400) throw new Error(`preview scroll did not stick: ${previewTop}`)

    const srcBtn = page.locator('button[title="Show markdown source instead of rendered view"]').first()
    await srcBtn.click()
    await page.waitForSelector('.file-body .monaco-editor', { timeout: 20000 })
    const sourceMarker = await scrollMonaco(page)
    console.log('md source scrolled', sourceMarker)

    await srcBtn.click()
    await page.waitForSelector('.file-body .md-live', { timeout: 20000 })
    await page.waitForFunction(() => (document.querySelector('.md-live')?.scrollTop ?? 0) > 300)
    console.log('preview scroll restored after source toggle')

    await srcBtn.click()
    await page.waitForSelector('.file-body .monaco-editor', { timeout: 20000 })
    console.log('source scroll restored after preview toggle', await waitMonacoScrolled(page))

    await openFile(page, 'long.txt')
    await page.waitForSelector('.file-body .monaco-editor', { timeout: 20000 })
    console.log('txt scrolled', await scrollMonaco(page))

    await showTab(page, 'long.md')
    await page.waitForSelector('.file-body .monaco-editor', { timeout: 20000 })
    await showTab(page, 'long.txt')
    console.log('txt scroll restored after tab switch', await waitMonacoScrolled(page))

    console.log('SMOKE-OK')
  } finally {
    proc.kill()
  }
}

main().catch((err) => {
  console.log('SMOKE-FAIL:', err.message)
  process.exit(1)
})
