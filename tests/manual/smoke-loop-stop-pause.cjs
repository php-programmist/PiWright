/* Смоук «Петля и стоп» (c-928cb7a9): Stop посреди хода активной петли ставит петлю на паузу
 * (новая итерация не спавнится), уточняющий промпт юзера возобновляет петлю — новая сессия
 * получает ИСХОДНЫЙ промпт серии. «Продолжить» активирует петлю и ждёт промпта юзера.
 * × на паузе и снятая галка убирают петлю. Фейковый pi: tests/manual/fake-pi-loop.cmd
 * (piPathNative в settings.json смоук-инстанса, loopsEnabled=true).
 * Первый ход процесса — 6 с (успеть нажать Stop), остальные — 400 мс. */
const { chromium } = require('playwright-core')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'

let failed = false
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`)
  if (!ok) failed = true
}

async function main() {
  const browser = await chromium.connectOverCDP(CDP)
  const page = await browser.contexts()[0].pages()[0]
  await page.waitForSelector('.right-bar', { timeout: 30000 })

  // Старые вкладки от прошлых прогонов активнее новой сессии — закрываем все.
  for (let i = 0; i < 20; i++) {
    const close = page.locator('.tab .tab-close')
    if ((await close.count()) === 0) break
    await close.first().evaluate((el) => el.click())
    await page.waitForTimeout(400)
  }

  const boot = await page.evaluate(async () => {
    const s = await window.piwright.getSettings()
    const project = (s.projects ?? []).find((p) => p.dir === 'D:\\Projects\\piwright')
    if (project === undefined) throw new Error('piwright project missing in settings')
    return await window.piwright.newSession(project)
  })
  console.log('session created:', boot.hostId)

  if ((await page.locator('aside.sessions-panel').count()) === 0) {
    await page.locator('.left-bar button[title="Projects"], .left-bar button[title="Проекты"]').click()
    await page.waitForTimeout(800)
  }
  for (let i = 0; i < 5; i++) {
    await page.locator('.project .expand').first().click()
    try {
      await page.waitForSelector('.session-row', { timeout: 3000 })
      break
    } catch {
      if (i === 4) throw new Error('session row did not appear after expand clicks')
    }
  }
  await page.locator('.session-row').first().click()
  await page.waitForSelector('.composer textarea', { timeout: 30000 })
  await page.waitForTimeout(1500)

  const input = page.locator('.composer textarea:not(.loop-exit)').first()
  const rowsCount = async () => await page.locator('.session-row').count()
  const loopInfo = async (hostId) => await page.evaluate(async (id) => await window.piwright.loopGet(id), hostId)
  const activeLoop = async () => await page.evaluate(async () => {
    const snap = await window.piwright.loopsSnapshot()
    return snap.length > 0 ? { hostId: snap[0].hostId, info: snap[0].info } : null
  })

  const rows0 = await rowsCount()

  // 1. Галка петли + промпт → петля активна, ход стримится (6 с).
  await page.locator('.loop-toggle input').first().evaluate((el) => el.click())
  await input.fill('loop original prompt')
  await page.locator('.send-wrap button').first().click()
  await page.waitForTimeout(1800)
  const info1 = await loopInfo(boot.hostId)
  check('loop started with prompt', info1 !== null && info1.active === true, JSON.stringify(info1))

  // 2. Stop посреди хода → пауза: плашка + Продолжить + ×, спавна нет.
  await page.locator('button.abort').first().evaluate((el) => el.click())
  await page.waitForSelector('.loop-resume', { timeout: 10000 })
  const pausedText = (await page.locator('.loop-stopped-text').textContent()) ?? ''
  check('paused badge shown', /паузе|paused/i.test(pausedText), pausedText)
  check('resume button shown', (await page.locator('.loop-resume').count()) === 1)
  check('discard button shown', (await page.locator('.loop-discard').count()) === 1)
  const checkedAfterStop = await page.locator('.loop-toggle input').first().evaluate((el) => el.checked)
  check('loop checkbox still checked on pause', checkedAfterStop === true)
  const info2 = await loopInfo(boot.hostId)
  check('loop paused in main', info2 !== null && info2.active === false && info2.reason === 'paused', JSON.stringify(info2))
  await page.waitForTimeout(2500)
  check('no iteration spawned while paused', (await rowsCount()) === rows0, `rows=${await rowsCount()}`)
  const info2b = await loopInfo(boot.hostId)
  check('still paused after wait', info2b !== null && info2b.reason === 'paused', JSON.stringify(info2b))

  // 3. Уточняющий промпт на паузе → ход завершается → итерация с ИСХОДНЫМ промптом.
  await input.fill('fix the styling please')
  await page.locator('.send-wrap button').first().click()
  for (let i = 0; i < 40; i++) {
    await page.waitForTimeout(500)
    if ((await rowsCount()) > rows0) break
  }
  check('iteration spawned after clarifying prompt', (await rowsCount()) === rows0 + 1, `rows=${await rowsCount()}`)
  await page.waitForTimeout(1200)
  const userTexts = await page.locator('.user-message').allTextContents()
  check('iteration prompt is the original one', userTexts.some((t) => t.trim() === 'loop original prompt'),
    JSON.stringify(userTexts.map((t) => t.trim().slice(0, 60))))
  check('clarifying prompt not in iteration transcript', !userTexts.some((t) => t.includes('fix the styling')))
  const loop1 = await activeLoop()
  check('loop active on iteration host', loop1 !== null && loop1.info.active === true && loop1.hostId !== boot.hostId,
    JSON.stringify(loop1))

  // 4. «Продолжить» активирует петлю и ждёт промпта: спавна сразу нет.
  const abortResult = await page.evaluate(async (id) => await window.piwright.abort(id), loop1.hostId)
  check('abort pauses the loop', abortResult.ok === true)
  await page.waitForSelector('.loop-resume', { timeout: 10000 })
  await page.locator('.loop-resume').first().evaluate((el) => el.click())
  await page.waitForTimeout(400)
  const info3 = await activeLoop()
  check('resumed: active, no reason', info3 !== null && info3.info.active === true && info3.info.reason === null, JSON.stringify(info3))
  await page.waitForTimeout(1500)
  check('no spawn after resume click alone', (await rowsCount()) === rows0 + 1, `rows=${await rowsCount()}`)

  // 5. Промпт после «Продолжить» → следующая итерация снова с исходным промптом.
  await input.fill('resume kick')
  await page.locator('.send-wrap button').first().click()
  for (let i = 0; i < 40; i++) {
    await page.waitForTimeout(500)
    if ((await rowsCount()) > rows0 + 1) break
  }
  check('iteration 3 spawned after resume prompt', (await rowsCount()) === rows0 + 2, `rows=${await rowsCount()}`)
  await page.waitForTimeout(1200)
  const userTexts2 = await page.locator('.user-message').allTextContents()
  check('iteration 3 prompt is the original one', userTexts2.some((t) => t.trim() === 'loop original prompt'),
    JSON.stringify(userTexts2.map((t) => t.trim().slice(0, 60))))

  // 6. Пауза → снятая галка убирает петлю совсем.
  const loop2 = await activeLoop()
  await page.evaluate(async (id) => await window.piwright.abort(id), loop2.hostId)
  await page.waitForSelector('.loop-resume', { timeout: 10000 })
  await page.locator('.loop-toggle input').first().evaluate((el) => el.click())
  await page.waitForTimeout(400)
  const info4 = await loopInfo(loop2.hostId)
  check('untick on pause discards the loop', info4 !== null && info4.active === false && info4.reason === 'user', JSON.stringify(info4))
  const checkedAfterDiscard = await page.locator('.loop-toggle input').first().evaluate((el) => el.checked)
  check('checkbox unchecked after discard', checkedAfterDiscard === false)
  const stoppedText = (await page.locator('.loop-stopped-text').textContent()) ?? ''
  check('stopped text shown after discard', /остановлена|stopped/i.test(stoppedText), stoppedText)

  await page.screenshot({ path: 'tests/manual/out-loop-stop-pause.png' })
  console.log(failed ? 'SMOKE FAILED' : 'SMOKE OK')
  process.exit(failed ? 1 : 0)
}

main().catch((err) => {
  console.error('SMOKE ERROR:', err)
  process.exit(1)
})
