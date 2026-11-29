/* Смоук «текст input/editor-диалогов переживает смену вкладки».
 * На время смоука в ~/.pi/agent/extensions кладётся временный экстеншен с инструментами
 * ask_text (ctx.ui.input) и ask_edit (ctx.ui.editor) — глобальные экстеншены не требуют
 * project trust (проект-local .pi/extensions в RPC-режиме молча не грузятся без trust,
 * а --approve в piExtraArgs ломает спавн хоста).
 * Ход: сессия → агент вызывает ask_text → вводим текст → уходим на вторую вкладку
 * (ChatView размонтируется) → возвращаемся → текст должен остаться → OK.
 * Затем ask_edit → префилл + правка должны пережить смену вкладки → OK.
 * Запуск: SMOKE_CDP=http://localhost:9223 SMOKE_PROJECT_DIR=<temp> node tests/manual/smoke-input-persist.cjs */
const fs = require('fs')
const os = require('os')
const path = require('path')
const { chromium } = require('playwright-core')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'
const PROJECT_DIR = process.env.SMOKE_PROJECT_DIR
if (!PROJECT_DIR) throw new Error('SMOKE_PROJECT_DIR is required (пустой temp-каталог)')

const EXT_SOURCE = path.join(__dirname, 'ask-text-extension.ts')
const EXT_TARGET = path.join(os.homedir(), '.pi', 'agent', 'extensions', 'ask-text-smoke.ts')

let failed = false
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`)
  if (!ok) failed = true
}

const PROMPT =
  'Вызови инструмент ask_text и жди ответа. Когда получишь ответ, вызови инструмент ask_edit и жди ответа. Ничего не делай сам.'

let page

let smokeRowText = ''

async function switchAwayAndBack(dialogSelector) {
  smokeRowText = (await page.locator('.session-row.current').textContent()) ?? ''
  await page.evaluate(async (dir) => await window.piwright.newSession({ kind: 'native', dir }), PROJECT_DIR)
  await page.waitForFunction(() => document.querySelectorAll('.session-row').length >= 2, null, { timeout: 30000 })
  // Порядок строк не стабилен (новые сессии prepend) — уходим в любую не-current строку.
  await page.locator('.session-row:not(.current)').first().click()
  await page.waitForFunction(
    (sel) => document.querySelectorAll(sel).length === 0,
    dialogSelector,
    { timeout: 30000 }
  )
  check('switched away', true)
  await page.locator('.session-row', { hasText: smokeRowText }).first().click()
  await page.waitForSelector(dialogSelector, { timeout: 30000 })
}

async function main() {
  console.log('project:', PROJECT_DIR)
  fs.copyFileSync(EXT_SOURCE, EXT_TARGET)
  try {
    await run()
  } finally {
    fs.rmSync(EXT_TARGET, { force: true })
  }
  if (failed) {
    console.log('SMOKE FAIL')
    process.exit(1)
  }
  console.log('SMOKE OK')
}

async function run() {
  const browser = await chromium.connectOverCDP(CDP)
  page = await browser.contexts()[0].pages()[0]
  await page.waitForSelector('.right-bar', { timeout: 30000 })

  // Проект сеется в settings.json smoke-инстанса ДО старта electron (SMOKE_USER_DATA_DIR):
  // setSettings из page.evaluate не обновляет zustand-драфт, а reload ломает открытие вкладки.
  const seeded = await page.evaluate(async (dir) => {
    const s = await window.piwright.getSettings()
    return s.projects.some((p) => p.dir === dir)
  }, PROJECT_DIR)
  if (!seeded) throw new Error('project not seeded in smoke settings.json')

  // Закрываем все восстановленные вкладки: newSession не всегда активирует новую вкладку,
  // и промпт уйдёт в чужую сессию.
  for (let i = 0; i < 20; i++) {
    const count = await page.locator('.tab .tab-close').count()
    if (count === 0) break
    await page.locator('.tab .tab-close').first().click()
    await page.waitForTimeout(500)
  }
  await page.waitForFunction(() => document.querySelectorAll('.tab').length === 0, null, { timeout: 15000 })

  const boot = await page.evaluate(async (dir) => await window.piwright.newSession({ kind: 'native', dir }), PROJECT_DIR)
  console.log('session created:', boot.hostId)

  // Новая сессия открывает вкладку сама; клик по строке — только если композер не появился.
  const openComposer = async () => {
    try {
      await page.waitForSelector('.composer textarea', { timeout: 20000 })
      return true
    } catch {
      return false
    }
  }
  if (!(await openComposer())) {
    await page.locator('.session-row', { hasText: 'New Chat' }).first().click()
    await page.waitForSelector('.composer textarea', { timeout: 90000 })
  }
  await page.waitForTimeout(1500)

  const input = page.locator('.composer textarea:not(.loop-exit)').first()
  await input.fill(PROMPT)
  await page.locator('.send-wrap button').first().click()

  // --- ask_text → input-диалог ---
  await page.waitForSelector('.transcript .dialog-card input', { timeout: 240000 })
  check('input dialog rendered', true)

  const dialogInput = page.locator('.transcript .dialog-card input').first()
  await dialogInput.fill('тест-123')
  check('text typed', (await dialogInput.inputValue()) === 'тест-123')

  await switchAwayAndBack('.transcript .dialog-card input')
  const back = await page.locator('.transcript .dialog-card input').first().inputValue()
  check('input text survived tab switch', back === 'тест-123', back)

  await page.locator('.transcript .dialog-card .dialog-buttons button', { hasText: 'OK' }).first().click()
  await page.waitForSelector('.transcript .dialog-card.receipt', { timeout: 10000 })
  check('input receipt shown', true)

  // --- ask_edit → editor-диалог ---
  await page.waitForSelector('.transcript .dialog-card textarea', { timeout: 240000 })
  const editor = page.locator('.transcript .dialog-card textarea').first()
  const prefill = await editor.inputValue()
  check('editor prefill', prefill === 'prefill-text', prefill)
  await editor.fill('prefill-text + правка')

  await switchAwayAndBack('.transcript .dialog-card textarea')
  const backEdit = await page.locator('.transcript .dialog-card textarea').first().inputValue()
  check('editor text survived tab switch', backEdit === 'prefill-text + правка', backEdit)

  await page.locator('.transcript .dialog-card .dialog-buttons button', { hasText: 'OK' }).first().click()
  await page.waitForFunction(
    () => document.querySelectorAll('.transcript .dialog-card.receipt').length === 2,
    null,
    { timeout: 10000 }
  )
  check('editor receipt shown', true)

  await browser.close()
}

main().catch((err) => {
  fs.rmSync(EXT_TARGET, { force: true })
  console.error('SMOKE FAIL:', err.message)
  process.exit(1)
})
