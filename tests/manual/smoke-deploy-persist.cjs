/* UI smoke: deploy panel tree state survives panel switches. Expand target + root,
 * switch to DB panel and back, toggle panel closed/open — expanded tree must restore
 * without refetch clicks. Run: node tests/manual/smoke-deploy-persist.cjs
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

  // 1. Open panel, expand target, expand root.
  if (!(await page.locator(panel).isVisible().catch(() => false))) await clickTestid('deploy-toggle')
  await until(async () => (await page.locator(`${panel} .db-tree-name`).count()) > 0, 5000, 'target row')
  await evalClick(`${panel} .db-tree-chevron`)
  await until(async () => (await page.locator(`${panel} .tree-row .tree-name`, { hasText: 'www' }).count()) > 0, 5000, 'root row')
  await evalClick(`${panel} .tree-row .tree-name`)
  await until(async () => (await page.locator(`${panel} .tree-row .tree-name`, { hasText: 'lib' }).count()) > 0, 5000, 'lib row')
  check('tree expanded', true)

  const treeVisible = async () => {
    const names = await page.locator(`${panel} .tree-row .tree-name`).allTextContents()
    return names.includes('www') && names.includes('lib') && names.includes('readme.txt')
  }

  // 2. Switch to DB panel (deploy unmounts), switch back — tree restored without clicks.
  await clickTestid('db-toggle')
  await until(async () => (await page.locator(panel).count()) === 0, 5000, 'deploy panel hidden')
  await clickTestid('deploy-toggle')
  await until(async () => (await page.locator(panel).isVisible().catch(() => false)), 5000, 'deploy panel back')
  await until(treeVisible, 5000, 'tree restored after db switch')
  check('tree restored after switch to db and back', true)

  // 3. Switch to Git panel (no testid — by title) and back.
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('.right-bar button')].find((b) => b.title === 'Git')
    btn?.click()
  })
  await until(async () => (await page.locator(panel).count()) === 0, 5000, 'deploy panel hidden')
  await clickTestid('deploy-toggle')
  await until(treeVisible, 5000, 'tree restored after git switch')
  check('tree restored after switch to git and back', true)

  // 4. Collapse panel (Collapse button) and reopen — state kept.
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('[data-testid="deploy-panel"] .git-head .icon')].find((b) => b.title === 'Collapse panel')
    btn?.click()
  })
  await until(async () => (await page.locator(panel).count()) === 0, 5000, 'deploy panel collapsed')
  await clickTestid('deploy-toggle')
  await until(treeVisible, 5000, 'tree restored after collapse')
  check('tree restored after collapse and reopen', true)

  // 5. Collapse target chevron, switch panel, return — target stays collapsed.
  await evalClick(`${panel} .db-tree-chevron`)
  await until(async () => (await page.locator(`${panel} .tree-row`).count()) === 0, 5000, 'tree collapsed')
  await clickTestid('db-toggle')
  await until(async () => (await page.locator(panel).count()) === 0, 5000, 'deploy panel hidden')
  await clickTestid('deploy-toggle')
  await until(async () => (await page.locator(`${panel} .tree-row`).count()) === 0, 5000, 'target still collapsed')
  check('collapsed target stays collapsed after switch', true)

  await page.screenshot({ path: 'tests/manual/out/deploy-persist-smoke.png' })
  console.log(`SMOKE ${fail === 0 ? 'OK' : 'FAILED'}: ${pass} pass, ${fail} fail`)
  if (fail > 0) process.exit(1)
  await browser.close()
}

main().catch((err) => {
  console.error('SMOKE FAIL:', err.message)
  process.exit(1)
})
