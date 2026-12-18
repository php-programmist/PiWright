/* Смоук плашки авто-ретрая: ход с ошибкой → .retry-banner с отсчётом; «Отмена» гасит плашку
 * (ход завершается ошибкой); повторный промпт → плашка снова; «Продолжить сейчас» →
 * abort_retry + промпт «Продолжай» → успешный ход. Фейковый pi: tests/manual/fake-pi-retry.cmd
 * (piPathNative в settings.json смоук-инстанса). */
const { chromium } = require('playwright-core')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'

async function main() {
  const browser = await chromium.connectOverCDP(CDP)
  const page = await browser.contexts()[0].pages()[0]
  const log = (...a) => console.log(...a)

  await page.waitForSelector('.right-bar', { timeout: 30000 })

  const boot = await page.evaluate(async () => {
    const s = await window.piwright.getSettings()
    const project = (s.projects ?? []).find((p) => p.dir === 'D:\\Projects\\piwright')
    if (project === undefined) throw new Error('piwright project missing in settings')
    return await window.piwright.newSession(project)
  })
  log('session created:', boot.hostId)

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

  // 1. Ошибочный ход → плашка с отсчётом.
  await input.fill('trigger an errored turn')
  await page.locator('.send-wrap button').first().click()
  await page.waitForSelector('.retry-banner', { timeout: 30000 })
  const bannerText = (await page.locator('.retry-banner-text').textContent()) ?? ''
  log('banner:', bannerText)
  if (!/Retrying in|Повторная попытка/i.test(bannerText)) throw new Error('banner text wrong: ' + bannerText)
  if (!/\d+\s*(s|m|min|с|м)/.test(bannerText)) throw new Error('banner has no countdown: ' + bannerText)
  await page.screenshot({ path: 'tests/manual/out-retry-banner.png' })

  // 2. «Отмена» → плашка исчезает, ход завершается ошибкой в ленте.
  await page.locator('.retry-banner button:has-text("Cancel"), .retry-banner button:has-text("Отмена")').first().click()
  await page.waitForSelector('.retry-banner', { state: 'detached', timeout: 15000 })
  await page.waitForSelector('.transcript .error', { timeout: 15000 })
  log('cancel hides banner, error entry shown — ok')

  // 3. Ещё ошибочный ход → «Продолжить сейчас» → успешный ход без плашки.
  await input.fill('trigger an errored turn again')
  await page.locator('.send-wrap button').first().click()
  await page.waitForSelector('.retry-banner', { timeout: 30000 })
  await page.locator('.retry-banner button:has-text("Retry now"), .retry-banner button:has-text("Продолжить сейчас")').first().click()
  await page.waitForSelector('.retry-banner', { state: 'detached', timeout: 15000 })
  await page.waitForSelector('.transcript .assistant-message:has-text("Resumed ok")', { timeout: 30000 })
  const resumed = await page.locator('.transcript .assistant-message:has-text("Resumed ok")').count()
  if (resumed < 1) throw new Error('resumed turn text not found')
  log('retry-now resumed the turn — ok')

  await page.screenshot({ path: 'tests/manual/out-retry-banner-resumed.png' })
  log('SMOKE OK')
  process.exit(0)
}

main().catch((err) => {
  console.error('SMOKE FAIL:', err)
  process.exit(1)
})
