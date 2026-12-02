// Smoke: исключения синхронизации в форме подключения внешнего хоста.
// Проверяет: дефолтные исключения (.git, .idea, .piwright, var) предзаполнены в новой форме,
// добавление своего исключения, сохранение в настройки (merge дефолтов при сохранении),
// повторное открытие формы показывает сохранённый список.
// SMOKE_CDP=http://localhost:9223 node tests/manual/smoke-deploy-exclusions.cjs
const { chromium } = require('playwright-core')

const CDP = process.env.SMOKE_CDP ?? 'http://localhost:9223'
const DEFAULTS = ['.git', '.idea', '.piwright', 'var']

async function openDeployForm(page) {
  if (!(await page.locator('[data-testid="deploy-panel"]').isVisible().catch(() => false))) {
    await page.click('[data-testid="deploy-toggle"]')
  }
  const panel = page.locator('[data-testid="deploy-panel"]')
  await panel.waitFor({ state: 'visible', timeout: 5000 })
  const addBtn = panel.locator('button[title="Add connection"]')
  await addBtn.waitFor({ state: 'visible', timeout: 5000 })
  if (await addBtn.isDisabled()) throw new Error('Add connection button disabled (no project)')
  await addBtn.click()
  const form = page.locator('.db-conn-form')
  await form.waitFor({ state: 'visible', timeout: 5000 })
  return form
}

async function gridInputValues(form) {
  const inputs = form.locator('.ssh-form-grid input')
  const out = []
  const count = await inputs.count()
  for (let i = 0; i < count; i++) out.push(await inputs.nth(i).inputValue())
  return out
}

async function main() {
  const browser = await chromium.connectOverCDP(CDP)
  const contexts = browser.contexts()
  const page = contexts[0]?.pages()[0] ?? (await browser.newPage())
  await page.bringToFront()

  // Активная сессия проекта: правый рельс с deploy-панелью живёт внутри вкладки сессии.
  if ((await page.locator('.session-row.current').count()) === 0) {
    await page.locator('button[title="New session"]').first().click()
    await page.locator('.session-row.current').waitFor({ state: 'visible', timeout: 90000 })
  }

  // Фейковый SSH-сервер, чтобы форма проходила валидацию и сохранялась.
  await page.evaluate(() =>
    window.piwright.setSettings({
      sshServers: [{ id: 'smoke-ssh', name: 'smoke-ssh', host: '127.0.0.1', port: 1, user: 'smoke', auth: 'agent' }]
    })
  )
  await page.reload()
  await page.waitForTimeout(1500)

  const form = await openDeployForm(page)
  await form.locator('select').first().selectOption('smoke-ssh')
  await form.locator('input').nth(2).fill('/tmp/smoke-excl')

  // 1. Новая форма предзаполнена дефолтными исключениями.
  await form.locator('text=Exclusions').first().waitFor({ state: 'visible', timeout: 3000 })
  const values = await gridInputValues(form)
  console.log(`exclusion inputs in new form: ${JSON.stringify(values)}`)
  for (const d of DEFAULTS) {
    if (!values.includes(d)) throw new Error(`default exclusion "${d}" not prefilled`)
  }

  // 2. Добавляем своё исключение.
  await form.locator('button', { hasText: 'Add exclusion' }).click()
  const newRow = form.locator('.exclusion-row').last()
  await newRow.locator('input').fill('var/cache')
  const valuesAfter = await gridInputValues(form)
  if (!valuesAfter.includes('var/cache')) throw new Error('custom exclusion row did not accept value')

  // 3. Сохранение: merge дефолтов, список уходит в настройки.
  await form.locator('.ssh-edit-actions button.primary').click()
  await form.locator('.ssh-test-result.ok').waitFor({ state: 'visible', timeout: 5000 })
  const saved = await page.evaluate(async () => {
    const settings = await window.piwright.getSettings()
    const key = Object.keys(settings.projectDeployTargets)[0]
    return settings.projectDeployTargets[key][0]
  })
  console.log(`saved exclusions: ${JSON.stringify(saved.exclusions)}`)
  for (const d of [...DEFAULTS, 'var/cache']) {
    if (!saved.exclusions.includes(d)) throw new Error(`saved exclusions missing "${d}"`)
  }

  // 4. Повторное открытие формы показывает сохранённый список.
  await page.locator('[data-testid="deploy-panel"] button[title="Edit"]').first().click()
  const form2 = page.locator('.db-conn-form')
  await form2.waitFor({ state: 'visible', timeout: 5000 })
  const reopened = await gridInputValues(form2)
  console.log(`reopened form exclusions: ${JSON.stringify(reopened)}`)
  for (const d of [...DEFAULTS, 'var/cache']) {
    if (!reopened.includes(d)) throw new Error(`reopened form missing exclusion "${d}"`)
  }

  await page.screenshot({ path: 'tests/manual/out/deploy-exclusions-smoke.png' })
  console.log('SMOKE OK')
  await browser.close()
}

main().catch((err) => {
  console.error('SMOKE FAIL:', err.message)
  process.exit(1)
})
