/* Smoke: md file Source toggle switches MarkdownLive <-> FileEditor (plain text). */
const { spawn } = require('node:child_process')
const { mkdtempSync, mkdirSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const http = require('node:http')
const { chromium } = require('playwright-core')

const REPO = join(__dirname, '..', '..')
const PORT = 9232
const CDP = `http://localhost:${PORT}`
const userData = mkdtempSync(join(tmpdir(), 'piwright-mdtoggle-user-'))
const projDir = mkdtempSync(join(tmpdir(), 'piwright-mdtoggle-proj-'))

const MD_CONTENT = ['# Toggle test', '', 'Some **bold** text.', '', '- item 1', '- item 2', ''].join('\n')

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
    if (Date.now() > deadline) throw new Error('CDP never came up')
    await sleep(500)
  }
  return proc
}

async function main() {
  writeFileSync(join(projDir, 'test.md'), MD_CONTENT, 'utf8')
  writeFileSync(join(projDir, 'note.txt'), 'plain text', 'utf8')
  seedSettings()
  const proc = await launchApp()
  try {
    const browser = await chromium.connectOverCDP(CDP)
    const page = browser.contexts().flatMap((c) => c.pages()).find((p) => !p.url().startsWith('devtools://'))
    await page.waitForSelector('.project-row', { timeout: 30000 })

    const row = page.locator('.project-row').first()
    await row.locator('button.icon', { hasText: '+' }).last().click()
    await page.waitForSelector('.session-row.current', { timeout: 90000 })

    const filesBtn = await page.$('button[title="Files"], button[title="Файлы"]')
    await filesBtn.click()
    await page.waitForSelector('.files-body .tree-row', { timeout: 20000 })
    const mdRow = page.locator('.files-body .tree-row.file', { hasText: 'test.md' }).first()
    await mdRow.click()

    // Rich mode by default: MarkdownLive rendered, no Source button active.
    await page.waitForSelector('.file-body .md-live', { timeout: 20000 })
    const srcBtn = page.locator('button[title="Show markdown source instead of rendered view"]').first()
    if ((await srcBtn.count()) !== 1) throw new Error('Source button not found for md file')
    if (await srcBtn.evaluate((el) => el.classList.contains('active'))) throw new Error('Source button active in rich mode')
    const wrapBtnRich = await page.locator('button[title="Soft wrap long lines"]').count()
    if (wrapBtnRich !== 0) throw new Error('Wrap button should be hidden in md rich mode')
    console.log('rich mode: .md-live present, Source inactive, Wrap hidden')

    // Toggle to plain: MarkdownLive gone, Monaco editor rendered, Wrap button appears.
    await srcBtn.click()
    await page.waitForSelector('.file-body .md-live', { state: 'detached', timeout: 20000 })
    await page.waitForSelector('.file-body .monaco-editor', { timeout: 20000 })
    if (!(await srcBtn.evaluate((el) => el.classList.contains('active')))) throw new Error('Source button not active in plain mode')
    await page.waitForSelector('button[title="Soft wrap long lines"]', { timeout: 5000 })
    await sleep(1000)
    const editorText = (await page.locator('.file-body .monaco-editor .view-lines').innerText()).replace(/\u00A0/g, ' ')
    if (!editorText.includes('Some **bold** text.')) throw new Error(`plain editor does not show raw markdown source: [${editorText.slice(0, 200)}]`)
    console.log('plain mode: Monaco shows raw source, Source active, Wrap visible')

    // Toggle back to rich.
    await srcBtn.click()
    await page.waitForSelector('.file-body .md-live', { timeout: 20000 })
    await page.waitForSelector('.file-body .monaco-editor', { state: 'detached', timeout: 20000 })
    console.log('rich mode restored')

    // Non-md file: no Source button.
    const txtRow = page.locator('.files-body .tree-row.file', { hasText: 'note.txt' }).first()
    await txtRow.click()
    await page.waitForSelector('.file-body .monaco-editor', { timeout: 20000 })
    if ((await srcBtn.count()) !== 0) throw new Error('Source button shown for non-md file')
    console.log('txt file: no Source button')

    console.log('SMOKE-OK')
    process.exit(0)
  } finally {
    proc.kill()
  }
}

main().catch((err) => {
  console.log('SMOKE-FAIL:', err.message)
  process.exit(1)
})
