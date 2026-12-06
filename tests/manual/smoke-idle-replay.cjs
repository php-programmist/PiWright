/* Smoke: лента после подъёма процесса pi (idle-stop → новый промпт).
 * idleProcessMinutes=0: процесс pi гасится сразу после хода, следующий промпт поднимает его
 * с реплеем транскрипта. Проверка (c-cd68c73c): реплей — снимок ленты, а не дополнение:
 * промпты и ответы не дублируются, новый промпт остаётся последним.
 * Перед запуском: npm run build. */
const { spawn } = require('node:child_process')
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const http = require('node:http')
const { chromium } = require('playwright-core')

const REPO = join(__dirname, '..', '..')
const PORT = 9236
const CDP = `http://localhost:${PORT}`
const userData = mkdtempSync(join(tmpdir(), 'piwright-idlereplay-user-'))
const projDir = mkdtempSync(join(tmpdir(), 'piwright-idlereplay-proj-'))

const P1 = 'Ответь одним словом: яблоко. Не используй инструменты.'
const P2 = 'Ответь одним словом: груша. Не используй инструменты.'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let failed = false
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`)
  if (!ok) failed = true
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
      projects: [{ kind: 'native', dir: projDir }],
      idleProcessMinutes: 0,
      notifications: {
        sounds: { completion: '', await: '', error: '' },
        telegram: { chatId: '', events: { turnEnd: false, permission: false, question: false, error: false, loopEnd: false } },
        remote: { enabled: false, port: 7695, staticPin: '' },
        backgroundGraceMinutes: 30
      }
    }),
    'utf8'
  )
  const bytes = readFileSync(file)
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw new Error('settings.json has BOM')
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

const feedSnapshot = (page) =>
  page.evaluate(() =>
    Array.from(document.querySelectorAll('.transcript > *'))
      .map((el) => ({ cls: el.className, text: (el.textContent || '').trim() }))
      .filter((e) => e.text.length > 0)
  )

async function waitTurnResult(page, count) {
  await page.waitForFunction(
    (n) => document.querySelectorAll('.transcript .turn-result').length >= n,
    count,
    { timeout: 180000 }
  )
}

async function send(page, text) {
  const input = page.locator('.composer textarea:not(.loop-exit)').first()
  await input.fill(text)
  await page.locator('.send-wrap button').first().click()
}

async function main() {
  seedSettings()
  const proc = await launchApp()
  try {
    const browser = await chromium.connectOverCDP(CDP)
    const page = browser.contexts().flatMap((c) => c.pages()).find((p) => !p.url().startsWith('devtools://'))
    await page.waitForSelector('.project-row', { timeout: 30000 })
    await page.locator('.project-row').first().locator('button.icon', { hasText: '+' }).last().click()
    await page.waitForSelector('.session-row.current', { timeout: 90000 })
    await page.waitForSelector('.composer textarea', { timeout: 90000 })

    await send(page, P1)
    await waitTurnResult(page, 1)
    const first = await feedSnapshot(page)
    const firstUsers = first.filter((e) => e.cls.includes('user-entry')).map((e) => e.text)
    check('prompt 1 in the feed once', firstUsers.length === 1 && firstUsers[0].includes('яблоко'), JSON.stringify(firstUsers))

    // idleProcessMinutes=0: процесс pi уже мёртв. Следующий промпт поднимает его с реплеем.
    await sleep(3000)
    await send(page, P2)
    await waitTurnResult(page, 2)
    await sleep(1500)

    const second = await feedSnapshot(page)
    const users = second.filter((e) => e.cls.includes('user-entry')).map((e) => e.text)
    check('no duplicated prompts after the restart', users.length === 2, JSON.stringify(users))
    check(
      'prompts in send order, new prompt last',
      users.length === 2 && users[0].includes('яблоко') && users[1].includes('груша'),
      JSON.stringify(users)
    )
    const answers = second.filter((e) => e.cls.includes('assistant-message')).map((e) => e.text)
    check('no duplicated agent answers', answers.length === 2, JSON.stringify(answers))

    await page.screenshot({ path: 'tests/manual/out-idle-replay.png' })
    if (failed) {
      console.log('SMOKE-FAIL')
      process.exit(1)
    }
    console.log('SMOKE-OK')
  } finally {
    proc.kill()
  }
}

main().catch((err) => {
  console.log('SMOKE-FAIL:', err.message)
  process.exit(1)
})
