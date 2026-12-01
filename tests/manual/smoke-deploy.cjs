/* UI smoke deploy panel ("Внешний хост"): panel toggle, target list from seeded settings,
 * "+" opens deploy-settings tab, Test connection against fake SSH server, upload on
 * filesWrite (auto+events), delete on filesDelete, branch switch upload via gitCheckout,
 * right-rail exclusivity with DB panel. Run: node tests/manual/smoke-deploy.cjs
 * (expects smoke instance on 9223, fake ssh on 2299, seeded by smoke-deploy-setup.cjs) */
const { chromium } = require('playwright-core')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'
const PROJECT_DIR = process.env.SMOKE_DEPLOY_PROJECT
const REMOTE_ROOT = process.env.SMOKE_DEPLOY_REMOTE
if (!PROJECT_DIR || !REMOTE_ROOT) throw new Error('set SMOKE_DEPLOY_PROJECT and SMOKE_DEPLOY_REMOTE (see smoke-deploy-setup.cjs)')

const fs = require('node:fs')
const path = require('node:path')
let pass = 0
let fail = 0
function check(name, cond, detail = '') {
  if (cond) {
    pass += 1
    console.log(`PASS ${name}`)
  } else {
    fail += 1
    console.log(`FAIL ${name} ${detail}`)
  }
}

const remotePath = (...parts) => path.join(REMOTE_ROOT, ...parts)

async function main() {
  const browser = await chromium.connectOverCDP(CDP)
  const page = browser.contexts()[0]?.pages()[0]
  if (!page) throw new Error('no page over CDP')
  const project = { kind: 'native', dir: PROJECT_DIR }

  const until = async (fn, timeout = 15000, what = 'condition') => {
    const start = Date.now()
    for (;;) {
      if (await fn()) return true
      if (Date.now() - start > timeout) throw new Error(`timeout waiting for ${what}`)
      await page.waitForTimeout(250)
    }
  }

  // Evaluate-based click: окно смоука вне мониторов, actionability-проверки click() ненадёжны.
  const clickTestid = async (testid) => {
    const ok = await page.evaluate((id) => {
      const btn = document.querySelector(`[data-testid="${id}"]`)
      if (!btn) return false
      btn.click()
      return true
    }, testid)
    if (!ok) throw new Error(`button not found: ${testid}`)
  }

  // 1. Toggle button opens the deploy panel; seeded target is listed.
  // Панель может быть уже открыта (состояние персистится) — приводим к закрытой, потом открываем.
  const panelOpen = async () => (await page.locator('[data-testid="deploy-panel"]').count()) > 0
  if (await panelOpen()) await clickTestid('deploy-toggle')
  await until(async () => !(await panelOpen()), 3000, 'deploy panel closed')
  await clickTestid('deploy-toggle')
  await until(panelOpen, 5000, 'deploy panel')
  check('panel opens', true)
  await until(async () => (await page.locator('[data-testid="deploy-panel"] .db-tree-name', { hasText: 'smoke-target' }).count()) > 0, 5000, 'target row')
  check('seeded target listed', true)
  const meta = await page.locator('[data-testid="deploy-panel"] .db-tree-meta').first().textContent()
  check('meta shows server and mode', meta !== null && meta.includes('smoke-srv') && meta.includes('Upload automatically'), meta ?? '')

  // 2. "+" opens deploy-settings tab with the form and server select.
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('[data-testid="deploy-panel"] .git-head button')].find(
      (b) => b.title === 'Add connection' || b.title === 'Добавить подключение'
    )
    btn?.click()
  })
  await until(async () => (await page.locator('.db-settings-tab').count()) > 0, 5000, 'deploy settings tab')
  check('settings tab opens', true)
  const serverOptions = await page.evaluate(() => {
    const select = [...document.querySelectorAll('.db-settings-tab select')].find((s) =>
      [...s.options].some((o) => o.value === 'srv-smoke')
    )
    return select !== undefined && select.options.length >= 2
  })
  check('server select lists ssh server', serverOptions)

  // Заполняем форму: сервер, маппинг src → /www.
  await page.evaluate(() => {
    const section = document.querySelector('.db-settings-tab')
    const setVal = (el, value, proto) => {
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value)
      el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
    }
    const serverSelect = [...section.querySelectorAll('select')].find((s) => [...s.options].some((o) => o.value === 'srv-smoke'))
    setVal(serverSelect, 'srv-smoke', window.HTMLSelectElement.prototype)
    const inputs = [...section.querySelectorAll('.ssh-form-grid input')]
    // Первая grid-сетка: имя; вторая (маппинг): local, remote.
    const grids = [...section.querySelectorAll('.ssh-form-grid')]
    const mappingGrid = grids.find((g) => g.querySelector('input[placeholder]') !== null && g !== grids[0]) ?? grids[1]
    const mapInputs = [...mappingGrid.querySelectorAll('input')]
    setVal(mapInputs[0], 'src', window.HTMLInputElement.prototype)
    setVal(mapInputs[1], '/www', window.HTMLInputElement.prototype)
  })
  await page.waitForTimeout(200)

  // 3. Test connection against the fake ssh server.
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('.db-settings-tab button')].find(
      (b) => b.textContent?.trim() === 'Test connection' || b.textContent?.trim() === 'Проверить соединение'
    )
    btn?.click()
  })
  await until(
    async () => (await page.locator('.db-settings-tab .ssh-test-result.ok').count()) > 0,
    15000,
    'test connection ok'
  )
  check('test connection ok', true)

  // 4. Save target (mapping already valid from the draft) → flash.
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('.db-settings-tab button')].find(
      (b) => b.textContent?.trim() === 'Save connection' || b.textContent?.trim() === 'Сохранить подключение'
    )
    btn?.click()
  })
  await until(async () => (await page.locator('.db-settings-tab .ssh-test-result.ok').count()) > 0, 5000, 'saved flash')
  check('save flash', true)

  // 5. Upload on filesWrite (auto + events): editor save path.
  await until(async () => {
    await page.evaluate(async (project) => {
      await window.piwright.filesWrite(project, 'src/a.txt', 'smoke body')
    }, project)
    await page.waitForTimeout(400)
    return fs.existsSync(remotePath('www', 'a.txt')) && fs.readFileSync(remotePath('www', 'a.txt'), 'utf8') === 'smoke body'
  }, 15000, 'uploaded file')
  check('upload on write', true)

  // 6. Delete on filesDelete (deleteRemote on).
  await until(async () => {
    await page.evaluate(async (project) => {
      await window.piwright.filesDelete(project, 'src/a.txt')
    }, project)
    await page.waitForTimeout(400)
    return !fs.existsSync(remotePath('www', 'a.txt'))
  }, 15000, 'deleted file')
  check('delete on remove', true)

  // 7. Branch switch uploads branch content (gitCheckout → hook → reflog diff sync).
  await page.evaluate(async (project) => {
    await window.piwright.gitCheckout(project, 'feature', false)
  }, project)
  await until(
    async () => fs.existsSync(remotePath('www', 'a.txt')) && fs.readFileSync(remotePath('www', 'a.txt'), 'utf8') === 'feature version',
    20000,
    'branch upload'
  )
  check('branch switch upload', true)
  await page.evaluate(async (project) => {
    await window.piwright.gitCheckout(project, 'main', false)
  }, project)
  await until(
    async () => fs.existsSync(remotePath('www', 'a.txt')) && fs.readFileSync(remotePath('www', 'a.txt'), 'utf8') === 'main version',
    20000,
    'branch back upload'
  )
  check('branch switch back', true)

  // 8. Right-rail exclusivity: opening DB closes deploy, opening deploy closes DB.
  await clickTestid('db-toggle')
  await until(async () => (await page.locator('[data-testid="db-panel"]').count()) > 0 && (await page.locator('[data-testid="deploy-panel"]').count()) === 0, 5000, 'db closes deploy')
  check('db closes deploy', true)
  await clickTestid('deploy-toggle')
  await until(async () => (await page.locator('[data-testid="deploy-panel"]').count()) > 0 && (await page.locator('[data-testid="db-panel"]').count()) === 0, 5000, 'deploy closes db')
  check('deploy closes db', true)

  // 9. Layout: no horizontal overflow in panel and tab.
  const overflow = await page.evaluate(() => {
    const els = [...document.querySelectorAll('[data-testid="deploy-panel"], .db-settings-tab')]
    return els.filter((el) => el.scrollWidth > el.clientWidth + 1).length
  })
  check('no horizontal overflow', overflow === 0)

  await page.screenshot({ path: 'tests/manual/smoke-deploy.png', fullPage: false })
  console.log(`SMOKE ${pass}/${pass + fail}`)
}

main()
  .catch((err) => {
    console.error(err)
    fail += 1
  })
  .finally(() => {
    process.exit(fail > 0 ? 1 : 0)
  })
