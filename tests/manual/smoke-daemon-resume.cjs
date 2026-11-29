/* Smoke: сессия переживает убийство демона (c-0acbf1ad).
 * Фаза setup: фоновые сессии включены, ход агента в сессии → демон пишет daemon-resume.json.
 * Фаза verify: приложение и демон убиты на ходу (сценарий обновления), рестарт → хост
 * возобновляется, промпт «Continue» уходит сам, ход дозревает, файл возобновления пуст.
 * Запуск: SMOKE_CDP=http://localhost:9223 SMOKE_PROJECT_DIR=<temp> SMOKE_USERDATA=<temp>
 *         SMOKE_PHASE=setup|verify node tests/manual/smoke-daemon-resume.cjs */
const { chromium } = require('playwright-core')
const fs = require('fs')
const path = require('path')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'
const PROJECT_DIR = process.env.SMOKE_PROJECT_DIR
const USERDATA = process.env.SMOKE_USERDATA
const PHASE = process.env.SMOKE_PHASE || 'setup'
if (!PROJECT_DIR || !USERDATA) throw new Error('SMOKE_PROJECT_DIR and SMOKE_USERDATA are required')

const resumePath = () => path.join(USERDATA, 'daemon-resume.json')
const readResume = () => {
  try {
    return JSON.parse(fs.readFileSync(resumePath(), 'utf8'))
  } catch {
    return []
  }
}

let failed = false
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`)
  if (!ok) failed = true
}

const PROMPT = 'Напиши связный текст на 200 слов о пользе сна для программиста. Ничего не спрашивай, просто пиши.'

async function waitComposer(page) {
  for (let i = 0; i < 5; i++) {
    try {
      await page.waitForSelector('.composer textarea', { timeout: 20000 })
      return
    } catch {
      const row = page.locator('.session-row').first()
      if (await row.count()) await row.click().catch(() => {})
      const tab = page.locator('.tab.session').first()
      if (await tab.count()) await tab.click().catch(() => {})
    }
  }
  throw new Error('composer did not appear')
}

async function main() {
  const browser = await chromium.connectOverCDP(CDP)
  const page = await browser.contexts()[0].pages()[0]
  await page.waitForSelector('.right-bar', { timeout: 30000 })

  if (PHASE === 'setup') {
    // Урок смоука: перед созданием сессии закрыть все вкладки — промпт уйдёт в свою сессию.
    const tabs = page.locator('.tab .tab-close')
    while (await tabs.count()) {
      await tabs.first().evaluate((el) => el.click()).catch(() => {})
      await page.waitForTimeout(300)
    }
    const boot = await page.evaluate(async (dir) => await window.piwright.newSession({ kind: 'native', dir }), PROJECT_DIR)
    console.log('session created:', boot.hostId)
    await waitComposer(page)
    await page.waitForTimeout(1500)

    const input = page.locator('.composer textarea:not(.loop-exit)').first()
    await input.fill(PROMPT)
    await page.locator('.send-wrap button').first().click()

    // Демон пишет запись возобновления на agent_start — ловим её, пока ход идёт.
    let entry = null
    for (let i = 0; i < 120; i++) {
      entry = readResume().find((e) => e.projectDir === PROJECT_DIR) ?? null
      if (entry !== null) break
      await page.waitForTimeout(250)
    }
    check('daemon wrote resume entry mid-turn', entry !== null, JSON.stringify(readResume()))
    if (entry !== null) console.log('SETUP_DONE sessionFile=' + entry.sessionFile)
  } else {
    // Рестарт после убийства приложения и демона на ходу.
    const before = readResume()
    check('resume entry survived the kill', before.length === 1, JSON.stringify(before))

    await waitComposer(page)
    await page.waitForTimeout(2000)

    // Восстановленный транскрипт: первый промпт виден.
    await page.waitForFunction(
      () => document.querySelector('.transcript')?.textContent?.includes('пользе сна') === true,
      null,
      { timeout: 60000 }
    )
    check('restored transcript visible', true)

    // Авто-продолжение: промпт «Continue» уходит сам, без пользователя.
    await page.waitForFunction(() => {
      const users = [...document.querySelectorAll('.user-message')]
      return users.some((el) => (el.textContent ?? '').trim() === 'Continue')
    }, null, { timeout: 90000 })
    check('Continue prompt auto-sent', true)

    // Ход дозревает: сессия возвращается в ready, ответ агента после «Continue».
    let state = ''
    for (let i = 0; i < 240; i++) {
      const list = await page.evaluate(async () => await window.piwright.listSessions())
      const status = (list.active ?? []).find((s) => s.state === 'streaming' || s.state === 'ready' || s.state === 'waiting')
      state = status?.state ?? ''
      if (state === 'ready') break
      await page.waitForTimeout(500)
    }
    check('continued turn finished (ready)', state === 'ready', 'state=' + state)

    // Файл возобновления расходован: запись снята на конце нового хода.
    const after = readResume()
    check('resume file consumed after turn end', after.length === 0, JSON.stringify(after))

    await page.screenshot({ path: path.join(USERDATA, 'daemon-resume.png') })
  }

  console.log(failed ? 'SMOKE_FAILED' : 'SMOKE_PASSED')
  process.exit(failed ? 1 : 0)
}

main().catch((e) => {
  console.error('SMOKE_ERROR', e)
  process.exit(2)
})
