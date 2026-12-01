// Smoke: UI карточки подключения внешнего хоста (deploy-settings).
// Проверяет: выравнивание крестика удаления маппинга, стиль кнопок Save/Test,
// открытие браузера папок на сервере (кнопка «…» у remote-пути).
// SMOKE_CDP=http://localhost:9223 node tests/manual/smoke-deploy-ui.cjs
const { chromium } = require('playwright-core')

const CDP = process.env.SMOKE_CDP ?? 'http://localhost:9223'

async function main() {
  const browser = await chromium.connectOverCDP(CDP)
  const contexts = browser.contexts()
  const page = contexts[0]?.pages()[0] ?? (await browser.newPage())
  await page.bringToFront()

  // Открыть панель Remote host (если закрыта) и форму нового подключения.
  if (!(await page.locator('[data-testid="deploy-panel"]').isVisible().catch(() => false))) {
    await page.click('[data-testid="deploy-toggle"]')
  }
  const panel = page.locator('[data-testid="deploy-panel"]')
  await panel.waitFor({ state: 'visible', timeout: 5000 })
  const addBtn = panel.locator('button[title="Добавить подключение"]')
  await addBtn.waitFor({ state: 'visible', timeout: 5000 })
  if (await addBtn.isDisabled()) throw new Error('Add connection button disabled (no project)')
  await addBtn.click()
  const form = page.locator('.db-conn-form')
  await form.waitFor({ state: 'visible', timeout: 5000 })

  // 1. Крестик удаления маппинга выровнен по инпуту в той же строке.
  const row = form.locator('.ssh-form-grid').nth(1)
  const inputBox = await row.locator('input').first().boundingBox()
  const removeBox = await row.locator('.mapping-remove').boundingBox()
  if (!inputBox || !removeBox) throw new Error('mapping row boxes not found')
  const topDiff = Math.abs(inputBox.y - removeBox.y)
  const bottomDiff = Math.abs(inputBox.y + inputBox.height - (removeBox.y + removeBox.height))
  console.log(`remove btn: top diff ${topDiff.toFixed(1)}px, bottom diff ${bottomDiff.toFixed(1)}px`)
  if (topDiff > 2 || bottomDiff > 2) throw new Error('mapping-remove misaligned')

  // 2. Кнопки действий стилизованы (primary — акцентный фон, обычная — рамка).
  const primaryBg = await form.locator('.ssh-edit-actions button.primary').evaluate((el) => getComputedStyle(el).backgroundColor)
  const testBorder = await form.locator('.ssh-edit-actions button:not(.primary):not(.ghost)').evaluate((el) => getComputedStyle(el).borderTopColor)
  console.log(`primary bg: ${primaryBg}, test border: ${testBorder}`)
  if (primaryBg === 'rgba(0, 0, 0, 0)' || primaryBg === 'buttonface') throw new Error('primary button unstyled')

  // 3. Кнопка «…» у remote-пути: без выбранного сервера disabled.
  const browseBtn = form.locator('.mapping-browse').first()
  if (!(await browseBtn.isDisabled())) throw new Error('browse button should be disabled without server')
  console.log('browse button disabled without server: ok')

  // 4. С фейковым SSH-сервером: кнопка активна, диалог открывается (листинг упадёт с ошибкой — это ок).
  await page.evaluate(() =>
    window.piwright.setSettings({
      sshServers: [{ id: 'smoke-ssh', name: 'smoke-ssh', host: '127.0.0.1', port: 1, user: 'smoke', auth: 'agent' }]
    })
  )
  await page.reload()
  await page.waitForTimeout(1500)
  if (!(await page.locator('[data-testid="deploy-panel"]').isVisible().catch(() => false))) {
    await page.click('[data-testid="deploy-toggle"]')
  }
  const addBtn2 = page.locator('[data-testid="deploy-panel"] button[title="Добавить подключение"]')
  await addBtn2.waitFor({ state: 'visible', timeout: 5000 })
  await addBtn2.click()
  const form2 = page.locator('.db-conn-form')
  await form2.waitFor({ state: 'visible', timeout: 5000 })
  const select = form2.locator('select').first()
  await select.selectOption('smoke-ssh')
  const browseBtn2 = form2.locator('.mapping-browse').first()
  if (await browseBtn2.isDisabled()) throw new Error('browse button still disabled with server selected')
  await browseBtn2.click()
  const dialog = page.locator('.ssh-dialog')
  await dialog.waitFor({ state: 'visible', timeout: 5000 })
  await page.waitForTimeout(3000)
  const errVisible = await dialog.locator('.ssh-test-result.err').isVisible().catch(() => false)
  const listVisible = await dialog.locator('.ssh-dialog-list').isVisible()
  console.log(`remote folder dialog opened: ok (list visible: ${listVisible}, expected connect error shown: ${errVisible})`)
  if (!listVisible) throw new Error('dialog list not visible')
  await dialog.locator('button.ghost', { hasText: 'Отмена' }).click()
  await dialog.waitFor({ state: 'hidden', timeout: 3000 })

  await page.screenshot({ path: 'tests/manual/out/deploy-ui-smoke.png' })
  console.log('SMOKE OK')
  await browser.close()
}

main().catch((err) => {
  console.error('SMOKE FAIL:', err.message)
  process.exit(1)
})
