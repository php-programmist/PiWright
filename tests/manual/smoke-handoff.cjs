/* Смоук «Handoff»: кнопка в шапке → модалка (модель/thinking/проект) → промпт агенту →
 * агент вызывает инструмент handoff → main создаёт сессию-наследника → вкладка открывается,
 * промпт уходит в новую сессию → ответ агента в новой сессии.
 * Запуск: SMOKE_CDP=http://localhost:9223 SMOKE_PROJECT_DIR=<temp> node tests/manual/smoke-handoff.cjs */
const { chromium } = require('playwright-core')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'
const PROJECT_DIR = process.env.SMOKE_PROJECT_DIR
if (!PROJECT_DIR) throw new Error('SMOKE_PROJECT_DIR is required (пустой temp-каталог)')

let failed = false
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`)
  if (!ok) failed = true
}

async function main() {
  console.log('project:', PROJECT_DIR)
  const browser = await chromium.connectOverCDP(CDP)
  const page = await browser.contexts()[0].pages()[0]
  await page.waitForSelector('.right-bar', { timeout: 30000 })

  const boot = await page.evaluate(async (dir) => await window.piwright.newSession({ kind: 'native', dir }), PROJECT_DIR)
  console.log('session created:', boot.hostId)

  const projectName = PROJECT_DIR.split('\\').pop()
  const alreadyVisible = await page.evaluate(() => document.querySelectorAll('.session-row').length > 0)
  if (!alreadyVisible) {
    for (let i = 0; i < 5; i++) {
      try {
        await page.locator('.project', { hasText: projectName }).locator('.expand').first().click({ timeout: 2000 })
        await page.waitForSelector('.session-row', { timeout: 3000 })
        break
      } catch {
        if (i === 4) throw new Error('session row did not appear after expand clicks')
      }
    }
  }
  await page.locator('.session-row').first().click()
  await page.waitForSelector('.composer textarea', { timeout: 90000 })
  // Каталог моделей приходит с хендшейком — модалка открывается только после него.
  await page.waitForFunction(() => document.querySelectorAll('.header select.model-select option').length > 0, null, { timeout: 90000 })
  await page.waitForTimeout(500)

  // Кнопка Handoff в шапке чата (клик через evaluate: элементы шапки перекрываются статусной строкой)
  const handoffBtn = page.locator('button.icon[title="Handoff to a new session"]')
  check('handoff button in header', (await handoffBtn.count()) === 1)
  const clickHandoff = async () => {
    await page.evaluate(() => {
      const btn = document.querySelector('button.icon[title="Handoff to a new session"]')
      if (btn instanceof HTMLElement) btn.click()
    })
  }

  // Модалка: поля + Esc
  await clickHandoff()
  await page.waitForSelector('.handoff-box', { timeout: 5000 })
  const modelOptions = await page.locator('.handoff-box select').first().locator('option').count()
  check('model select populated', modelOptions > 0, `options=${modelOptions}`)
  const projectText = await page.locator('.handoff-box select').last().inputValue()
  check('project select present', projectText.length > 0)
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.querySelector('.handoff-box') === null, null, { timeout: 5000 })
  check('esc closes modal', true)

  // Повторное открытие: текст модалки = инструкция агенту, промпт новой сессии агент составляет сам
  await clickHandoff()
  await page.waitForSelector('.handoff-box', { timeout: 5000 })
  const hint = await page.evaluate(() => document.querySelector('.handoff-hint')?.textContent ?? '')
  check('modal states text is an instruction', hint.toLowerCase().includes('instruction'), hint)
  const instruction = 'Hand off the pong task: the new session must reply with exactly one word, pong'
  await page.locator('.handoff-prompt').fill(instruction)
  // Явный уровень thinking в модалке — отличный от текущего в родителе: он должен переехать в ребёнка
  const parentLevel = await page.evaluate(() => document.querySelector('.thinking-button span')?.textContent?.trim() ?? '')
  const levelSelect = page.locator('.handoff-box select.model-select').nth(1)
  const levelOptions = await levelSelect.locator('option').evaluateAll((os) => os.map((o) => o.value))
  const chosenLevel = levelOptions.find((v) => v.length > 0 && v !== parentLevel) ?? ''
  if (chosenLevel.length > 0) await levelSelect.selectOption(chosenLevel)
  check('explicit thinking level picked in modal', chosenLevel.length > 0, `parent=${parentLevel} chosen=${chosenLevel}`)
  const overflow = await page.evaluate(() => {
    const box = document.querySelector('.handoff-box')
    return box !== null ? box.scrollWidth - box.clientWidth : -1
  })
  check('modal without horizontal overflow', overflow <= 0, `overflow=${overflow}`)
  await page.locator('.handoff-box .files-rename-actions button.primary').click()
  await page.waitForFunction(() => document.querySelector('.handoff-box') === null, null, { timeout: 5000 })
  check('submit closes modal', true)

  // Промпт ушёл в текущую сессию; запоминаем строку родителя
  const parentTitle = await page.evaluate(() => document.querySelector('.session-row.current')?.textContent ?? '')
  await page.waitForFunction(
    () => Array.from(document.querySelectorAll('.transcript .user-message')).some((el) => el.textContent.includes('handoff tool')),
    null,
    { timeout: 30000 }
  )
  check('handoff prompt in transcript', true)
  const rowsBefore = await page.evaluate(() => document.querySelectorAll('.session-row').length)

  // Агент вызывает handoff → main создаёт сессию-наследника: строка + активная вкладка переключаются
  await page.waitForFunction(
    (before) => document.querySelectorAll('.session-row').length > before,
    rowsBefore,
    { timeout: 180000 }
  )
  check('new session row appeared', true)
  await page.waitForFunction(
    (parent) => {
      const current = document.querySelector('.session-row.current')
      return current !== null && current.textContent !== parent
    },
    parentTitle,
    { timeout: 60000 }
  )
  check('new session is active', true)

  // В новой сессии первый промпт — составленный агентом бриф, а не дословный текст модалки.
  // Лента может монтироваться с задержкой после переключения вкладки — поллим.
  await page.waitForSelector('.composer textarea', { timeout: 90000 })
  const norm = (s) => s.replace(/\s+/g, ' ').trim()
  let childPrompt = ''
  for (let i = 0; i < 30 && childPrompt.length === 0; i++) {
    await page.waitForTimeout(2000)
    childPrompt = await page.evaluate(() => document.querySelector('.transcript .user-message')?.textContent ?? '')
  }
  check(
    'child prompt composed, not verbatim modal text',
    childPrompt.length > 0 && norm(childPrompt) !== norm(instruction) && childPrompt.toLowerCase().includes('pong'),
    JSON.stringify(childPrompt.slice(0, 160))
  )

  // В новой сессии агент отвечает на переданный промпт
  await page.waitForFunction(
    () => Array.from(document.querySelectorAll('.transcript .assistant-message')).some((el) => el.textContent.includes('pong')),
    null,
    { timeout: 180000 }
  )
  check('new session answered pong', true)

  // Уровень thinking из модалки применён к новой сессии (иначе main подставляет запомненный за моделью)
  let childLevel = ''
  for (let i = 0; i < 15 && childLevel.length === 0; i++) {
    await page.waitForTimeout(2000)
    childLevel = await page.evaluate(
      (parent) => {
        const el = document.querySelector('.thinking-button span')
        const text = el !== null ? el.textContent?.trim() ?? '' : ''
        return text.length > 0 && text !== parent ? text : ''
      },
      parentLevel
    )
  }
  check('child session thinking level matches the modal choice', childLevel.length > 0, `parent=${parentLevel} child=${childLevel}`)

  // Линидж: самый свежий файл сессии проекта в заголовке несёт parentSession
  const fs = require('node:fs')
  const path = require('node:path')
  const os = require('node:os')
  const sessionsDir = path.join(os.homedir(), '.pi', 'agent', 'sessions', `--${PROJECT_DIR.replace(/:/g, '-').replace(/[\\/]/g, '-')}--`)
  const files = fs.readdirSync(sessionsDir).filter((f) => f.endsWith('.jsonl')).map((f) => {
    const header = JSON.parse(fs.readFileSync(path.join(sessionsDir, f), 'utf8').split('\n')[0])
    return { file: f, parent: header.parentSession ?? null }
  })
  const withParent = files.filter((f) => f.parent !== null)
  check('lineage parentSession in header', withParent.length > 0, JSON.stringify(files.map((f) => ({ file: f.file.slice(11, 19), parent: f.parent !== null }))))

  // Вызов инструмента виден в транскрипте родительской сессии (она не current — клик по ней;
  // по сохранённому тексту не ищем: после хода сессии автотайтл меняется)
  await page.evaluate(() => {
    const row = document.querySelector('.session-row:not(.current)')
    if (row instanceof HTMLElement) row.click()
  })
  await page.waitForFunction(
    () => Array.from(document.querySelectorAll('.transcript .tool-block')).some((el) => /handoff/i.test(el.textContent)),
    null,
    { timeout: 30000 }
  )
  check('handoff tool call in parent transcript', true)

  console.log(failed ? 'SMOKE FAILED' : 'SMOKE OK')
  process.exitCode = failed ? 1 : 0
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
