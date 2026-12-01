/* UI smoke: remote host file operations — Upload Here, Download from Here, Change
 * Permissions, Cut/Copy/Paste, Compare With Local Version, Copy Absolute Path.
 * Run: node tests/manual/smoke-deploy-ops.cjs (expects smoke instance on 9223, fake ssh
 * on 2299, seeded by smoke-deploy-setup.cjs) */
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
const SRC = path.join(PROJECT_DIR, 'src')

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

  const openMenu = async (name) => {
    await page.evaluate((label) => {
      const row = [...document.querySelectorAll('[data-testid="deploy-panel"] .tree-row')].find(
        (r) => r.querySelector('.tree-name')?.textContent === label
      )
      row?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 120, clientY: 120 }))
    }, name)
    await until(async () => (await page.locator('.files-menu').count()) > 0, 5000, `menu on ${name}`)
  }

  const menuClick = async (label) => {
    await page.evaluate((text) => {
      const items = [...document.querySelectorAll('.files-menu .project-menu-item')]
      items.find((i) => i.textContent === text)?.click()
    }, label)
  }

  const rowVisible = async (name) => {
    return (await page.locator(`${panel} .tree-row .tree-name`, { hasText: name }).count()) > 0
  }

  // Seed: чистое состояние (прошлый прогон оставляет файлы), remote /www/lib/, local src/upload-me.txt.
  fs.rmSync(path.join(REMOTE_ROOT, 'www'), { recursive: true, force: true })
  fs.mkdirSync(path.join(REMOTE_ROOT, 'www', 'lib'), { recursive: true })
  fs.writeFileSync(path.join(REMOTE_ROOT, 'www', 'lib', 'keep.txt'), 'keep')
  for (const f of ['dl.txt', 'cmp.txt', 'upload-me.txt']) fs.rmSync(path.join(SRC, f), { force: true })
  fs.writeFileSync(path.join(SRC, 'upload-me.txt'), 'uploaded body')

  // 1. Open panel, expand target and root.
  if (!(await page.locator(panel).isVisible().catch(() => false))) await clickTestid('deploy-toggle')
  await until(async () => (await page.locator(`${panel} .db-tree-chevron`).count()) > 0, 5000, 'target row')
  await page.evaluate(() => document.querySelector('[data-testid="deploy-panel"] .db-tree-chevron')?.click())
  await until(async () => (await page.locator(`${panel} .tree-row .tree-name`, { hasText: 'www' }).count()) > 0, 5000, 'root row')
  await page.evaluate(() => {
    const row = [...document.querySelectorAll('[data-testid="deploy-panel"] .tree-row')].find((r) => r.querySelector('.tree-name')?.textContent === 'www')
    row?.click()
  })
  await until(async () => (await page.locator(`${panel} .tree-row .tree-name`, { hasText: 'lib' }).count()) > 0, 5000, 'lib row')

  // 2. Upload Here on root: local src/* uploaded to /www (mapping local 'src' → '/www').
  await openMenu('www')
  await menuClick('Upload Here')
  await until(async () => fs.existsSync(path.join(REMOTE_ROOT, 'www', 'upload-me.txt')), 10000, 'uploaded file on disk')
  check('upload here (dir)', fs.readFileSync(path.join(REMOTE_ROOT, 'www', 'upload-me.txt'), 'utf8') === 'uploaded body')
  await until(async () => (await rowVisible('upload-me.txt')), 5000, 'uploaded row')

  // 3. Download from Here: remote file → local project.
  fs.writeFileSync(path.join(REMOTE_ROOT, 'www', 'dl.txt'), 'from server')
  await openMenu('www')
  await menuClick('Refresh')
  await until(async () => (await rowVisible('dl.txt')), 5000, 'dl.txt row')
  await openMenu('dl.txt')
  await menuClick('Download from Here')
  await until(async () => fs.existsSync(path.join(SRC, 'dl.txt')), 10000, 'downloaded local file')
  check('download here (file)', fs.readFileSync(path.join(SRC, 'dl.txt'), 'utf8') === 'from server')

  // 4. Change Permissions: dialog prefilled with octal mode, apply closes without error.
  await openMenu('dl.txt')
  await menuClick('Change Permissions')
  await until(async () => (await page.locator('.files-rename-box input').count()) > 0, 5000, 'chmod dialog')
  const prefill = await page.locator('.files-rename-box input').inputValue()
  check('chmod dialog prefilled', /^\d{3,4}$/.test(prefill), prefill)
  await page.locator('.files-rename-box input').fill('600')
  await page.evaluate(() => document.querySelector('.files-rename-box .files-rename-actions button.primary')?.click())
  await until(async () => (await page.locator('.files-rename-box').count()) === 0, 5000, 'chmod dialog closed')
  check('chmod applied without error', true)
  // Fake server applies chmod to the real file (posix bit only meaningful off-Windows).
  await page.waitForTimeout(500)

  // 5. Cut / Paste: dl.txt → lib/.
  await openMenu('dl.txt')
  await menuClick('Cut')
  await openMenu('lib')
  await menuClick('Paste')
  await until(async () => fs.existsSync(path.join(REMOTE_ROOT, 'www', 'lib', 'dl.txt')), 10000, 'pasted file on disk')
  check('cut+paste moved file', !fs.existsSync(path.join(REMOTE_ROOT, 'www', 'dl.txt')))
  await until(async () => (await rowVisible('dl.txt')) === false, 5000, 'row removed from root')

  // 6. Copy / Paste: lib/dl.txt → root copy.
  await page.evaluate(() => {
    const row = [...document.querySelectorAll('[data-testid="deploy-panel"] .tree-row')].find((r) => r.querySelector('.tree-name')?.textContent === 'lib')
    row?.click()
  })
  await until(async () => (await rowVisible('dl.txt')), 5000, 'lib/dl.txt row')
  await openMenu('dl.txt')
  await menuClick('Copy')
  await openMenu('www')
  await menuClick('Paste')
  await until(async () => fs.existsSync(path.join(REMOTE_ROOT, 'www', 'dl.txt')), 10000, 'copied file on disk')
  check('copy+paste duplicated file', fs.existsSync(path.join(REMOTE_ROOT, 'www', 'lib', 'dl.txt')))

  // 7. Compare With Local Version: local src/cmp.txt vs remote /www/cmp.txt.
  fs.writeFileSync(path.join(SRC, 'cmp.txt'), 'local text\nline2\n')
  fs.writeFileSync(path.join(REMOTE_ROOT, 'www', 'cmp.txt'), 'remote text\nline2\n')
  await openMenu('www')
  await menuClick('Refresh')
  await until(async () => (await rowVisible('cmp.txt')), 5000, 'cmp.txt row')
  await openMenu('cmp.txt')
  await menuClick('Compare With Local Version')
  await until(async () => (await page.locator('.diff-overlay').count()) > 0, 10000, 'diff tab')
  await until(async () => (await page.locator('.diff-overlay .monaco-diff-editor').count()) > 0, 15000, 'diff editor')
  check('compare tab opened', (await page.locator('.tab', { hasText: 'cmp.txt' }).count()) > 0)
  const diffHasText = async () => {
    const diffText = await page.evaluate(() => {
      const editors = [...document.querySelectorAll('.diff-overlay .monaco-diff-editor')]
      return editors.map((e) => (e.textContent ?? '').replace(/\u00a0/g, ' ')).join('\n')
    })
    return diffText.includes('local text') && diffText.includes('remote text')
  }
  await until(diffHasText, 10000, 'diff text rendered')
  check('diff shows both versions', true)

  // 8. Copy Absolute Path.
  await page.evaluate(() => document.querySelector('.tab .tab-close')?.click())
  await page.waitForTimeout(500)
  await openMenu('cmp.txt')
  await menuClick('Copy Absolute Path')
  let copied = ''
  try {
    copied = await page.evaluate(() => navigator.clipboard.readText())
  } catch {
    copied = '(clipboard unreadable)'
  }
  check('copy absolute path', copied === '/www/cmp.txt', copied)

  await page.screenshot({ path: 'tests/manual/out/deploy-ops-smoke.png' })
  console.log(`SMOKE ${fail === 0 ? 'OK' : 'FAILED'}: ${pass} pass, ${fail} fail`)
  if (fail > 0) process.exit(1)
  await browser.close()
}

main().catch((err) => {
  console.error('SMOKE FAIL:', err.message)
  process.exit(1)
})
