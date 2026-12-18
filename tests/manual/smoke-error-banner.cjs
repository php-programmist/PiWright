/* Смоук плашки ошибки: ход с ошибкой (фейковый pi, tests/manual/fake-pi-error.cmd с
 * FAKE_PI_ERROR_MESSAGE — HTML-страница 504) → .error-banner: HTML раскрыт в текст,
 * высота ограничена, крестик закрывает; повторная ошибка показывает плашку снова;
 * Stop в состоянии error задизейблен (нечего прерывать). */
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
  const sendPrompt = async () => {
    await input.fill('trigger an errored turn')
    await page.locator('.send-wrap button').first().click()
  }

  // 1. Ошибочный ход → плашка над лентой: HTML раскрыт, высота ограничена.
  await sendPrompt()
  await page.waitForSelector('.error-banner', { timeout: 60000 })
  const bannerText = (await page.locator('.error-banner .error-text').textContent()) ?? ''
  log('banner text:', bannerText.slice(0, 120))
  if (bannerText.includes('<html') || bannerText.includes('<body')) throw new Error('raw HTML leaked into banner: ' + bannerText.slice(0, 200))
  if (!bannerText.includes('504')) throw new Error('sanitized text lost meaning: ' + bannerText.slice(0, 200))
  if (bannerText.length > 700) throw new Error('banner text not capped: ' + bannerText.length)
  const bannerBox = await page.locator('.error-banner').boundingBox()
  log('banner height:', bannerBox?.height)
  if (bannerBox === null || bannerBox === undefined || bannerBox.height > 200) throw new Error('banner too tall: ' + (bannerBox?.height ?? 'none'))
  const textClip = await page.locator('.error-banner .error-text').evaluate((el) => ({ client: el.clientHeight, scroll: el.scrollHeight }))
  log('error-text client/scroll:', textClip.client, textClip.scroll)
  if (textClip.scroll <= 140 && textClip.client < textClip.scroll) throw new Error(`banner squeezed/clipped: client ${textClip.client} < scroll ${textClip.scroll}`)
  await page.screenshot({ path: 'tests/manual/out-error-banner.png' })

  // 2. Stop в состоянии error (ход уже завершён, ретрая нет) — задизейблен.
  const stopDisabled = await page.locator('.header button.abort').isDisabled()
  log('stop disabled in error state:', stopDisabled)
  if (!stopDisabled) throw new Error('Stop should be disabled when nothing is running')

  // 3. Крестик закрывает плашку.
  await page.locator('.error-banner .error-close').click()
  await page.waitForSelector('.error-banner', { state: 'detached', timeout: 5000 })
  log('banner dismissed — ok')

  // 4. Запись в ленте тоже санитизирована и ограничена по высоте.
  const entryText = (await page.locator('.transcript .entry-error').first().textContent()) ?? ''
  if (entryText.includes('<html')) throw new Error('raw HTML leaked into transcript entry')
  const entryBox = await page.locator('.transcript .entry-error').first().boundingBox()
  log('entry height:', entryBox?.height)
  if (entryBox === null || entryBox === undefined || entryBox.height > 200) throw new Error('entry too tall: ' + (entryBox?.height ?? 'none'))
  const entryClip = await page.locator('.transcript .entry-error').first().evaluate((el) => ({ client: el.clientHeight, scroll: el.scrollHeight }))
  log('entry client/scroll:', entryClip.client, entryClip.scroll)
  const expected = Math.min(entryClip.scroll, 140)
  if (entryClip.client < expected - 2) throw new Error(`entry squeezed/clipped: client ${entryClip.client} < expected ${expected} (scroll ${entryClip.scroll})`)

  // 5. Новая ошибка в той же сессии — плашка появляется снова (крестик не глушит её навсегда).
  await sendPrompt()
  await page.waitForSelector('.error-banner', { timeout: 30000 })
  log('banner reappears on new error — ok')

  // 6. Синтетика: переполненная лента давит flex-шринком на .entry-error —
  // flex-shrink:0 обязан держать min(scroll, 140), иначе плашка сжимается в полоску.
  const synth = await page.evaluate(() => {
    const t = document.querySelector('.transcript')
    if (t === null) throw new Error('no .transcript')
    const filler = document.createElement('div')
    filler.style.height = '3000px'
    t.appendChild(filler)
    const err = document.createElement('div')
    err.className = 'error entry-error'
    err.textContent = 'synthetic squeeze probe. ' + 'word '.repeat(300)
    t.appendChild(err)
    const r = { client: err.clientHeight, scroll: err.scrollHeight }
    err.remove()
    filler.remove()
    return r
  })
  log('synthetic entry client/scroll:', synth.client, synth.scroll)
  const synthExpected = Math.min(synth.scroll, 140)
  if (synth.client < synthExpected - 2) throw new Error(`entry squeezed under flex pressure: client ${synth.client} < expected ${synthExpected}`)

  log('SMOKE OK')
  process.exit(0)
}

main().catch((err) => {
  console.error('SMOKE FAIL:', err)
  process.exit(1)
})
