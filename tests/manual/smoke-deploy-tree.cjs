/* UI smoke: remote host file tree in deploy panel. Chevron expands target, tree lists
 * files from the mapping root, context menu Rename/Delete/Copy path/Refresh works against
 * the fake ssh server (real files on disk). Run: node tests/manual/smoke-deploy-tree.cjs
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

const panel = '[data-testid="deploy-panel"]'

async function main() {
  const browser = await chromium.connectOverCDP(CDP)
  const page = browser.contexts()[0]?.pages()[0]
  if (!page) throw new Error('no page over CDP')
  // Чистое состояние стора дерева: прошлый прогон мог оставить панель раскрытой.
  await page.reload()
  await page.waitForTimeout(1500)

  const until = async (fn, timeout = 15000, what = 'condition') => {
    const start = Date.now()
    for (;;) {
      if (await fn()) return true
      if (Date.now() - start > timeout) throw new Error(`timeout waiting for ${what}`)
      await page.waitForTimeout(250)
    }
  }

  const clickTestid = async (testid) => {
    const ok = await page.evaluate((id) => {
      const btn = document.querySelector(`[data-testid="${id}"]`)
      if (!btn) return false
      btn.click()
      return true
    }, testid)
    if (!ok) throw new Error(`button not found: ${testid}`)
  }

  const evalClick = (selector) =>
    page.evaluate((sel) => {
      const el = document.querySelector(sel)
      if (!el) return false
      el.click()
      return true
    }, selector)

  // Seed remote files: /www/lib/x.txt, /www/readme.txt
  fs.mkdirSync(path.join(REMOTE_ROOT, 'www', 'lib'), { recursive: true })
  fs.writeFileSync(path.join(REMOTE_ROOT, 'www', 'readme.txt'), 'hello')
  fs.writeFileSync(path.join(REMOTE_ROOT, 'www', 'lib', 'x.txt'), 'x')

  // 1. Open panel, target row present.
  if (!(await page.locator(panel).isVisible().catch(() => false))) await clickTestid('deploy-toggle')
  await until(async () => (await page.locator(`${panel} .db-tree-name`).count()) > 0, 5000, 'target row')
  check('panel with target', true)

  // 2. Chevron expands target: root row /www appears.
  await evalClick(`${panel} .db-tree-chevron`)
  await until(async () => (await page.locator(`${panel} .tree-row .tree-name`, { hasText: 'www' }).count()) > 0, 5000, 'root row')
  check('root row shown', true)

  // 3. Expand root: children listed (dirs first).
  await evalClick(`${panel} .tree-row .tree-name`)
  await until(async () => (await page.locator(`${panel} .tree-row .tree-name`, { hasText: 'lib' }).count()) > 0, 5000, 'lib row')
  const names = await page.locator(`${panel} .tree-row .tree-name`).allTextContents()
  check('children listed', names.includes('lib') && names.includes('readme.txt'), names.join(','))
  check('dirs before files', names.indexOf('lib') < names.indexOf('readme.txt'), names.join(','))

  // 4. Expand lib → x.txt.
  await page.evaluate(() => {
    const row = [...document.querySelectorAll('[data-testid="deploy-panel"] .tree-row')].find((r) => r.querySelector('.tree-name')?.textContent === 'lib')
    row?.click()
  })
  await until(async () => (await page.locator(`${panel} .tree-row .tree-name`, { hasText: 'x.txt' }).count()) > 0, 5000, 'x.txt row')
  check('nested listing', true)

  // 5. Context menu on readme.txt: Rename / Delete / Copy path / Refresh.
  await page.evaluate(() => {
    const row = [...document.querySelectorAll('[data-testid="deploy-panel"] .tree-row')].find((r) => r.querySelector('.tree-name')?.textContent === 'readme.txt')
    row?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 100, clientY: 100 }))
  })
  await until(async () => (await page.locator('.files-menu').count()) > 0, 5000, 'context menu')
  const menuText = await page.locator('.files-menu').textContent()
  check('menu items', menuText.includes('Rename') && menuText.includes('Delete') && menuText.includes('Copy Absolute Path') && menuText.includes('Refresh'), menuText ?? '')

  // 6. Rename via dialog.
  await page.evaluate(() => {
    const items = [...document.querySelectorAll('.files-menu .project-menu-item')]
    items.find((i) => i.textContent === 'Rename')?.click()
  })
  await until(async () => (await page.locator('.files-rename-box input').count()) > 0, 5000, 'rename dialog')
  await page.locator('.files-rename-box input').fill('renamed.txt')
  await evalClick('.files-rename-box .files-rename-actions button.primary')
  await until(async () => (await page.locator(`${panel} .tree-row .tree-name`, { hasText: 'renamed.txt' }).count()) > 0, 5000, 'renamed row')
  check('row renamed', true)
  check('file renamed on disk', fs.existsSync(path.join(REMOTE_ROOT, 'www', 'renamed.txt')) && !fs.existsSync(path.join(REMOTE_ROOT, 'www', 'readme.txt')))

  // 7. Delete via menu + confirm.
  await page.evaluate(() => {
    const row = [...document.querySelectorAll('[data-testid="deploy-panel"] .tree-row')].find((r) => r.querySelector('.tree-name')?.textContent === 'renamed.txt')
    row?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 100, clientY: 100 }))
  })
  await until(async () => (await page.locator('.files-menu').count()) > 0, 5000, 'context menu')
  await page.evaluate(() => {
    const items = [...document.querySelectorAll('.files-menu .project-menu-item')]
    items.find((i) => i.textContent === 'Delete')?.click()
  })
  await until(async () => (await page.locator('.confirm-box').count()) > 0, 5000, 'confirm dialog')
  await evalClick('.confirm-box .files-rename-actions button.primary')
  await until(async () => (await page.locator(`${panel} .tree-row .tree-name`, { hasText: 'renamed.txt' }).count()) === 0, 5000, 'row removed')
  check('row deleted', true)
  check('file deleted on disk', !fs.existsSync(path.join(REMOTE_ROOT, 'www', 'renamed.txt')))

  // 8. Copy path.
  await page.evaluate(() => {
    const row = [...document.querySelectorAll('[data-testid="deploy-panel"] .tree-row')].find((r) => r.querySelector('.tree-name')?.textContent === 'lib')
    row?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 100, clientY: 100 }))
  })
  await until(async () => (await page.locator('.files-menu').count()) > 0, 5000, 'context menu')
  await page.evaluate(() => {
    const items = [...document.querySelectorAll('.files-menu .project-menu-item')]
    items.find((i) => i.textContent === 'Copy Absolute Path')?.click()
  })
  let copied = ''
  try {
    copied = await page.evaluate(() => navigator.clipboard.readText())
  } catch {
    copied = '(clipboard unreadable)'
  }
  check('copy absolute path', copied === '/www/lib', copied)

  // 9. Refresh: new file on disk appears after Refresh on root.
  fs.writeFileSync(path.join(REMOTE_ROOT, 'www', 'fresh.txt'), 'fresh')
  await page.evaluate(() => {
    const row = [...document.querySelectorAll('[data-testid="deploy-panel"] .tree-row')].find((r) => r.querySelector('.tree-name')?.textContent === 'www')
    row?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 100, clientY: 100 }))
  })
  await until(async () => (await page.locator('.files-menu').count()) > 0, 5000, 'context menu')
  await page.evaluate(() => {
    const items = [...document.querySelectorAll('.files-menu .project-menu-item')]
    items.find((i) => i.textContent === 'Refresh')?.click()
  })
  await until(async () => (await page.locator(`${panel} .tree-row .tree-name`, { hasText: 'fresh.txt' }).count()) > 0, 5000, 'fresh.txt row')
  check('refresh shows new file', true)

  // 10. Mapping selector: add a second mapping (whole project → /www2), reload, expand.
  const settings = await page.evaluate(() => window.piwright.getSettings())
  const key = Object.keys(settings.projectDeployTargets)[0]
  settings.projectDeployTargets[key][0].mappings = [
    { local: 'src', remote: '/www' },
    { local: '', remote: '/www2' }
  ]
  await page.evaluate((s) => window.piwright.setSettings({ projectDeployTargets: s.projectDeployTargets }), settings)
  await page.reload()
  await page.waitForTimeout(1500)
  if (!(await page.locator(panel).isVisible().catch(() => false))) await clickTestid('deploy-toggle')
  await until(async () => (await page.locator(`${panel} .db-tree-chevron`).count()) > 0, 5000, 'target row')
  await evalClick(`${panel} .db-tree-chevron`)
  await until(async () => (await page.locator(`${panel} .deploy-root-select select`).count()) > 0, 5000, 'root select')
  const selected = await page.locator(`${panel} .deploy-root-select select`).inputValue()
  check('root select default = widest mapping', selected === '/www2', selected)
  fs.mkdirSync(path.join(REMOTE_ROOT, 'www2'), { recursive: true })
  fs.writeFileSync(path.join(REMOTE_ROOT, 'www2', 'top.txt'), 'top')
  await page.selectOption(`${panel} .deploy-root-select select`, '/www2')
  await until(async () => (await page.locator(`${panel} .tree-row .tree-name`, { hasText: 'top.txt' }).count()) > 0, 5000, 'top.txt row')
  check('root switch reloads tree', true)

  await page.screenshot({ path: 'tests/manual/out/deploy-tree-smoke.png' })
  console.log(`SMOKE ${fail === 0 ? 'OK' : 'FAILED'}: ${pass} pass, ${fail} fail`)
  if (fail > 0) process.exit(1)
  await browser.close()
}

main().catch((err) => {
  console.error('SMOKE FAIL:', err.message)
  process.exit(1)
})
