/* Smoke: петля после рестарта приложения восстанавливается на паузе (c-dcec7c33).
 * Фаза setup: сессия + loopStart → петля персистится в settings.loops.
 * Фаза verify: рестарт → петля paused, бейдж + Продолжить/×, ничего не отправляется,
 * resume активирует, discard убирает из settings. */
const { chromium } = require('playwright-core')
const fs = require('fs')
const path = require('path')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'
const PROJECT_DIR = process.env.SMOKE_PROJECT_DIR
const PHASE = process.env.SMOKE_PHASE || 'setup'
const USERDATA = process.env.SMOKE_USERDATA
if (!PROJECT_DIR || !USERDATA) throw new Error('SMOKE_PROJECT_DIR and SMOKE_USERDATA are required')

let failed = false
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`)
  if (!ok) failed = true
}

const settingsPath = () => path.join(USERDATA, 'settings.json')
const readSettings = () => JSON.parse(fs.readFileSync(settingsPath(), 'utf8'))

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
    const boot = await page.evaluate(async (dir) => await window.piwright.newSession({ kind: 'native', dir }), PROJECT_DIR)
    console.log('session created:', boot.hostId)
    await waitComposer(page)
    await page.waitForTimeout(1500)

    const started = await page.evaluate(async (hostId) => {
      return await window.piwright.loopStart(hostId, 'smoke loop prompt', 5, 'exit condition smoke')
    }, boot.hostId)
    check('loopStart ok', started.ok === true, JSON.stringify(started))

    const info = await page.evaluate(async (hostId) => await window.piwright.loopGet(hostId), boot.hostId)
    check('loop active after start', info !== null && info.active === true, JSON.stringify(info))

    const settings = readSettings()
    check('loop persisted to settings', Array.isArray(settings.loops) && settings.loops.length === 1,
      JSON.stringify(settings.loops))
    check('persisted loop has sessionFile', settings.loops?.[0]?.sessionFile?.length > 0)
    console.log('SETUP_DONE hostId=' + boot.hostId)
  } else {
    // Рестарт: вкладка сессии восстанавливается из openSessionTabs.
    await waitComposer(page)
    await page.waitForTimeout(2000)

    const snapshot = await page.evaluate(async () => await window.piwright.loopsSnapshot())
    check('one loop in snapshot', snapshot.length === 1, JSON.stringify(snapshot))
    const info = snapshot[0]?.info
    check('loop restored paused', info && info.active === false && info.reason === 'paused', JSON.stringify(info))
    check('loop settings kept (remaining/iteration)',
      info && typeof info.remaining === 'number' && info.remaining === 5, JSON.stringify(info))

    const settings = readSettings()
    check('paused loop stays in settings.loops', Array.isArray(settings.loops) && settings.loops.length === 1,
      JSON.stringify(settings.loops))

    // Ничего не отправлено: сессия без промптов, история пуста.
    const msgCount = await page.locator('.messages > *').count()
    check('no prompts sent into restored session', msgCount === 0, 'messages=' + msgCount)

    // Бейдж паузы + кнопки.
    const badge = page.locator('.loop-stopped-text')
    await badge.waitFor({ state: 'visible', timeout: 10000 })
    const badgeText = (await badge.textContent()) || ''
    check('paused badge text', /paused after restart|на паузе после перезапуска/i.test(badgeText), badgeText)
    check('resume button visible', await page.locator('.loop-resume').isVisible())
    check('discard button visible', await page.locator('.loop-discard').isVisible())

    await page.screenshot({ path: path.join(USERDATA, 'loop-paused.png') })

    // Resume → петля активна, бейдж исчез.
    await page.locator('.loop-resume').click()
    await page.waitForTimeout(1000)
    const afterResume = await page.evaluate(async () => (await window.piwright.loopsSnapshot())[0]?.info)
    check('loop active after resume', afterResume && afterResume.active === true && afterResume.reason === null,
      JSON.stringify(afterResume))
    check('paused badge gone after resume', (await page.locator('.loop-stopped-text').count()) === 0)

    // Удаление петли (крестик × в паузе / loopStop) → убрана из settings.
    await page.evaluate(async (hostId) => await window.piwright.loopStop(hostId), snapshot[0].hostId)
    await page.waitForTimeout(1000)
    const afterDiscard = await page.evaluate(async () => await window.piwright.loopsSnapshot())
    check('loop stopped', afterDiscard.length === 1 && afterDiscard[0].info.reason === 'user', JSON.stringify(afterDiscard))
    const settingsAfter = readSettings()
    check('settings.loops empty after stop', Array.isArray(settingsAfter.loops) && settingsAfter.loops.length === 0,
      JSON.stringify(settingsAfter.loops))
  }

  console.log(failed ? 'SMOKE_FAILED' : 'SMOKE_PASSED')
  process.exit(failed ? 1 : 0)
}

main().catch((e) => {
  console.error('SMOKE_ERROR', e)
  process.exit(2)
})
