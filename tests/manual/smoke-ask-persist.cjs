/* Смоук «выбранные ответы ask_question переживают смену вкладки».
 * Реальный ход агента: сессия → pi вызывает ask_question с двумя вопросами → выбираем
 * по варианту в каждом → уходим на вторую вкладку (ChatView размонтируется) → возвращаемся →
 * выбранные варианты должны остаться .selected → Submit даёт квитанцию с теми же значениями.
 * Запуск: SMOKE_CDP=http://localhost:9223 SMOKE_PROJECT_DIR=<temp> node tests/manual/smoke-ask-persist.cjs */
const { chromium } = require('playwright-core')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'
const PROJECT_DIR = process.env.SMOKE_PROJECT_DIR
if (!PROJECT_DIR) throw new Error('SMOKE_PROJECT_DIR is required (пустой temp-каталог)')

let failed = false
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`)
  if (!ok) failed = true
}

const PROMPT =
  'Вызови инструмент ask_question ровно с двумя вопросами и жди ответа, ничего не делая сам:\n' +
  "1) header 'Цвет', question 'Какой цвет?', options: 'Красный', 'Синий'\n" +
  "2) header 'Размер', question 'Какой размер?', options: 'Маленький', 'Большой'"

async function main() {
  console.log('project:', PROJECT_DIR)
  const browser = await chromium.connectOverCDP(CDP)
  const page = await browser.contexts()[0].pages()[0]
  await page.waitForSelector('.right-bar', { timeout: 30000 })

  // Проект берётся из settings.projects: добавляем программно и перезагружаем страницу
  await page.evaluate(async (dir) => {
    const s = await window.piwright.getSettings()
    if (!s.projects.some((p) => p.dir === dir)) await window.piwright.setSettings({ projects: [...s.projects, { kind: 'native', dir }] })
  }, PROJECT_DIR)
  await page.reload()
  await page.waitForSelector('.right-bar', { timeout: 30000 })

  const boot = await page.evaluate(async (dir) => await window.piwright.newSession({ kind: 'native', dir }), PROJECT_DIR)
  console.log('session created:', boot.hostId)

  const projectName = PROJECT_DIR.split('\\').pop()
  for (let i = 0; i < 5; i++) {
    try {
      await page.locator('.project', { hasText: projectName }).locator('.expand').first().click({ timeout: 2000 })
      await page.waitForSelector('.session-row', { timeout: 3000 })
      break
    } catch {
      if (i === 4) throw new Error('session row did not appear after expand clicks')
    }
  }
  await page.locator('.session-row').first().click()
  await page.waitForSelector('.composer textarea', { timeout: 90000 })
  await page.waitForTimeout(1500)

  const input = page.locator('.composer textarea:not(.loop-exit)').first()
  await input.fill(PROMPT)
  await page.locator('.send-wrap button').first().click()
  await page.waitForSelector('.transcript .ask-card', { timeout: 240000 })
  check('ask card rendered', true)

  const pick = async (questionIndex, optionIndex, label) => {
    const question = page.locator('.transcript .ask-card .ask-question').nth(questionIndex)
    await question.locator('.ask-option', { hasText: label }).first().click()
    const on = await question
      .locator('.ask-option', { hasText: label })
      .first()
      .evaluate((el) => el.className.includes('selected'))
    check(`option picked: ${label}`, on)
  }
  await pick(0, 0, 'Красный')
  await pick(1, 1, 'Большой')

  // Вторая сессия = вторая вкладка: кликом по её строке уходим с первой (ChatView размонтируется)
  await page.evaluate(async (dir) => await window.piwright.newSession({ kind: 'native', dir }), PROJECT_DIR)
  await page.waitForFunction(() => document.querySelectorAll('.session-row').length >= 2, null, { timeout: 30000 })
  await page.locator('.session-row').nth(1).click()
  await page.waitForFunction(() => document.querySelectorAll('.transcript .ask-card').length === 0, null, { timeout: 30000 })
  check('switched away', true)

  // Возвращаемся на первую сессию
  await page.locator('.session-row').nth(0).click()
  await page.waitForSelector('.transcript .ask-card', { timeout: 30000 })
  const q1 = page.locator('.transcript .ask-card .ask-question').nth(0)
  const q2 = page.locator('.transcript .ask-card .ask-question').nth(1)
  const redOn = await q1.locator('.ask-option', { hasText: 'Красный' }).first().evaluate((el) => el.className.includes('selected'))
  const bigOn = await q2.locator('.ask-option', { hasText: 'Большой' }).first().evaluate((el) => el.className.includes('selected'))
  check('selection survived tab switch', redOn && bigOn, `red=${redOn} big=${bigOn}`)

  // Сабмит: квитанция повторяет выбор
  await page.locator('.ask-card .ask-submit').click()
  await page.waitForSelector('.transcript .ask-receipt', { timeout: 10000 })
  const receipt = await page.locator('.transcript .ask-receipt').textContent()
  check('receipt has answers', receipt.includes('Красный') && receipt.includes('Большой'), receipt.trim())

  await browser.close()
  if (failed) {
    console.log('SMOKE FAIL')
    process.exit(1)
  }
  console.log('SMOKE OK')
}

main().catch((err) => {
  console.error('SMOKE FAIL:', err.message)
  process.exit(1)
})
