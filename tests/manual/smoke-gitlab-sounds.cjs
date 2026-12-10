/* Settings → Notifications: GitLab sound fields only when gitlabEnabled.
   SMOKE_CDP=http://localhost:9223 */
const { chromium } = require('playwright-core')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'
const failures = []
const ok = (cond, msg) => {
  console.log((cond ? 'PASS ' : 'FAIL ') + msg)
  if (!cond) failures.push(msg)
}

async function setGitlab(page, enabled) {
  await page.evaluate(async (on) => {
    const s = await window.piwright.getSettings()
    await window.piwright.setSettings({ ...s, gitlabEnabled: on })
  }, enabled)
  await page.reload({ waitUntil: 'load' })
  await page.waitForSelector('button[title*="Настройки"], button[title*="Settings"]', { timeout: 30000 })
}

async function openNotifications(page) {
  if ((await page.locator('.settings-modal-overlay').count()) === 0) {
    await page.locator('button[title*="Настройки"], button[title*="Settings"]').first().click()
    await page.waitForTimeout(400)
  }
  await page.locator('.settings-nav button', { hasText: /Notifications|Уведомления/ }).click()
  await page.waitForTimeout(300)
}

;(async () => {
  const browser = await chromium.connectOverCDP(CDP)
  const page = browser.contexts()[0].pages()[0]
  try {
    await setGitlab(page, false)
    await openNotifications(page)
    const hidden = await page.locator('.settings-section h3', { hasText: 'GitLab' }).count()
    ok(hidden === 0, 'gitlab off: секции GitLab нет')
    await page.keyboard.press('Escape')

    await setGitlab(page, true)
    await openNotifications(page)
    const text = await page.locator('.settings-modal').innerText()
    ok(text.includes('Pipeline succeeded') || text.includes('Пайплайн успешен'), 'gitlab on: поле успеха')
    ok(text.includes('Pipeline failed') || text.includes('Пайплайн упал'), 'gitlab on: поле ошибки')
    const paths = await page.evaluate(() =>
      window.piwright.getSettings().then((s) => ({
        success: s.notifications.sounds.pipelineSuccess,
        failure: s.notifications.sounds.pipelineFailure
      }))
    )
    ok(paths.success.length > 0 && paths.failure.length > 0, 'дефолтные пути не пустые')
    ok(paths.success !== paths.failure, 'успех и ошибка — разные файлы')
    await page.keyboard.press('Escape')
    await setGitlab(page, false)
  } finally {
    await browser.close()
  }
  if (failures.length > 0) {
    console.log('FAILED ' + failures.length)
    process.exit(1)
  }
  console.log('OK')
})().catch((err) => {
  console.error(err)
  process.exit(1)
})
