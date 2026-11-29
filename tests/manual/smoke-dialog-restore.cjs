/* Smoke: карточка вопросов переживает рестарт приложения (c-0101428f).
 * Фаза setup: сессия с тулом smoke_ask (карточка ask_question) → агент вызывает тул и висит
 *   на вопросе → карточка видна, кадр диалога сохранён в демоне.
 * Фаза verify: приложение убито на вопросе (демон пережил), рестарт → транскрипт восстановлен,
 *   карточка вопросов видна, кружок сессии жёлтый (question), таймер хода скрыт.
 * Запуск: SMOKE_CDP=http://localhost:9223 SMOKE_PROJECT_DIR=<temp> SMOKE_USERDATA=<temp>
 *         SMOKE_PHASE=setup|verify node tests/manual/smoke-dialog-restore.cjs */
const { chromium } = require('playwright-core')
const path = require('path')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'
const PROJECT_DIR = process.env.SMOKE_PROJECT_DIR
const USERDATA = process.env.SMOKE_USERDATA
const PHASE = process.env.SMOKE_PHASE || 'setup'
if (!PROJECT_DIR || !USERDATA) throw new Error('SMOKE_PROJECT_DIR and SMOKE_USERDATA are required')

const QUESTION = 'Продолжить работу?'

let failed = false
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`)
  if (!ok) failed = true
}

/** Кружок сессии смоук-проекта из listSessions (DOM-строки панели нестабильны). */
async function sessionDot(page) {
  return await page.evaluate(async (dir) => {
    const list = await window.piwright.listSessions()
    return (list.active ?? []).find((s) => s.project?.dir === dir)?.dot ?? null
  }, PROJECT_DIR)
}

const PROMPT =
  'Вызови инструмент smoke_ask (ровно один вызов) и жди ответа пользователя. Больше ничего не делай.'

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

    // Агент вызывает smoke_ask — ждём карточку вопросов с текстом вопроса.
    await page.waitForFunction(
      (q) => {
        const cards = [...document.querySelectorAll('.dialog-card.ask-card')]
        return cards.some((el) => (el.textContent ?? '').includes(q))
      },
      QUESTION,
      { timeout: 240000 }
    )
    check('ask card visible in setup', true)

    // Кружок сессии уже жёлтый (question) при живом приложении.
    let dot = null
    for (let i = 0; i < 20; i++) {
      dot = await sessionDot(page)
      if (dot === 'question') break
      await page.waitForTimeout(500)
    }
    check('session dot is question (yellow) in setup', dot === 'question', `dot=${dot}`)

    await page.screenshot({ path: path.join(USERDATA, 'dialog-restore-setup.png') })
    console.log('SETUP_DONE')
  } else {
    await waitComposer(page)
    await page.waitForTimeout(2000)

    // Восстановленный транскрипт: карточка вопросов видна после рестарта.
    await page.waitForFunction(
      (q) => {
        const cards = [...document.querySelectorAll('.dialog-card.ask-card')]
        return cards.some((el) => (el.textContent ?? '').includes(q))
      },
      QUESTION,
      { timeout: 60000 }
    )
    check('ask card restored after restart', true)

    // Кружок сессии жёлтый (question), а не синий (busy).
    let dot = null
    for (let i = 0; i < 20; i++) {
      dot = await sessionDot(page)
      if (dot === 'question') break
      await page.waitForTimeout(500)
    }
    check('session dot is question (yellow) after restart', dot === 'question', `dot=${dot}`)

    // Таймер хода скрыт: агент ждёт ответа, а не работает.
    await page.waitForTimeout(2500)
    const timerCount = await page.evaluate(() => document.querySelectorAll('.turn-timer').length)
    check('turn timer hidden while question pending', timerCount === 0, `timers=${timerCount}`)

    await page.screenshot({ path: path.join(USERDATA, 'dialog-restore-verify.png') })
  }

  console.log(failed ? 'SMOKE_FAILED' : 'SMOKE_PASSED')
  process.exit(failed ? 1 : 0)
}

main().catch((e) => {
  console.error('SMOKE_ERROR', e)
  process.exit(2)
})
