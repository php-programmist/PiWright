/* UI smoke: Edit Remote File. Click a file in the deploy tree → editor tab opens with
 * content fetched over SFTP; edit + autosave uploads back to the fake ssh server (real
 * file on disk); closing and reopening shows the saved content. Run:
 * node tests/manual/smoke-deploy-edit.cjs (expects smoke instance on 9223, fake ssh on
 * 2299, seeded by smoke-deploy-setup.cjs) */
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
const editPath = path.join(REMOTE_ROOT, 'www', 'edit.txt')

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

  const clickRow = (name) =>
    page.evaluate((n) => {
      const row = [...document.querySelectorAll('[data-testid="deploy-panel"] .tree-row')].find(
        (r) => r.querySelector('.tree-name')?.textContent === n
      )
      if (!row) return false
      row.click()
      return true
    }, name)

  // Monaco рендерит пробелы как \u00a0 — нормализуем перед сравнением.
  const editorText = async () => {
    const text = await page.locator('.file-editor .view-lines').textContent().catch(() => '')
    return (text ?? '').replace(/\u00a0/g, ' ')
  }

  // Seed the remote file.
  fs.writeFileSync(editPath, 'v1')

  // 1. Open panel, expand target, expand root.
  if (!(await page.locator(panel).isVisible().catch(() => false))) await clickTestid('deploy-toggle')
  await until(async () => (await page.locator(`${panel} .db-tree-chevron`).count()) > 0, 5000, 'target row')
  await page.evaluate(() => {
    document.querySelector('[data-testid="deploy-panel"] .db-tree-chevron')?.click()
  })
  await until(async () => (await page.locator(`${panel} .tree-row .tree-name`, { hasText: 'www' }).count()) > 0, 5000, 'root row')
  await clickRow('www')
  await until(async () => (await page.locator(`${panel} .tree-row .tree-name`, { hasText: 'edit.txt' }).count()) > 0, 5000, 'edit.txt row')

  // 2. Click the file row → remote-file tab opens, content fetched from the host.
  await clickRow('edit.txt')
  await until(async () => (await page.locator('.tab.remote-file').count()) > 0, 5000, 'remote-file tab')
  check('tab opened', true)
  const tabLabel = await page.locator('.tab.remote-file .tab-name').textContent()
  check('tab label', tabLabel === 'edit.txt', tabLabel ?? '')
  await until(async () => (await page.locator('.file-editor .view-lines').count()) > 0, 10000, 'monaco editor')
  await until(async () => (await editorText()).includes('v1'), 10000, 'file content')
  check('content from host', true)

  // 3. Edit: select all, type new content → autosave (500ms debounce) uploads to the host.
  await page.locator('.file-editor .view-lines').click()
  await page.keyboard.press('Control+a')
  await page.keyboard.type('v2 edited')
  await until(async () => {
    try {
      return fs.readFileSync(editPath, 'utf8') === 'v2 edited'
    } catch {
      return false
    }
  }, 10000, 'upload to host')
  check('autosave uploaded to host', true)

  // 4. Ctrl+S flushes immediately.
  fs.writeFileSync(editPath, 'stale')
  await page.keyboard.type(' more')
  await page.keyboard.press('Control+s')
  await until(async () => fs.readFileSync(editPath, 'utf8') === 'v2 edited more', 10000, 'ctrl+s upload')
  check('ctrl+s uploaded to host', true)

  // 5. Close tab, reopen from tree: content re-fetched from the host.
  await page.evaluate(() => {
    document.querySelector('.tab.remote-file .tab-close')?.click()
  })
  await until(async () => (await page.locator('.tab.remote-file').count()) === 0, 5000, 'tab closed')
  const clicked = await clickRow('edit.txt')
  if (!clicked) throw new Error('reopen click failed')
  await until(async () => (await editorText()).includes('v2 edited more'), 10000, 'reopened content')
  check('reopen shows saved content', true)

  await page.screenshot({ path: 'tests/manual/out/deploy-edit-smoke.png' })
  console.log(`SMOKE ${fail === 0 ? 'OK' : 'FAILED'}: ${pass} pass, ${fail} fail`)
  if (fail > 0) process.exit(1)
  await browser.close()
}

main().catch((err) => {
  console.error('SMOKE FAIL:', err.message)
  process.exit(1)
})
