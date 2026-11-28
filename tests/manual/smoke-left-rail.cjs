/* Smoke: left rail with Projects / Sessions-by-status panels (kanban c-6f917137). */
const { chromium } = require('playwright-core')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'

async function main() {
  const browser = await chromium.connectOverCDP(CDP)
  const ctx = browser.contexts()[0]
  const page = ctx.pages()[0]
  if (!page) throw new Error('no page')

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const results = []
  const check = (name, ok, extra = '') => {
    results.push(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`)
  }

  await sleep(1500)

  // 1. Left rail exists with 2 panel buttons + settings button at bottom
  const railButtons = await page.locator('.left-bar button').count()
  check('left-bar has 3 buttons', railButtons === 3, `count=${railButtons}`)
  const settingsBtn = page.locator('.left-bar button.settings-btn')
  check('settings button in left rail', (await settingsBtn.count()) === 1)

  // 2. Default: projects panel visible
  const projectsVisible = await page.locator('aside.sessions-panel').count()
  const statusVisible = await page.locator('aside.sessions-panel .status-group').count()
  check('projects panel visible by default', projectsVisible === 1)
  check('status groups not in projects panel', statusVisible === 0)

  // 3. Click status button → StatusSessionsPanel with 5 groups
  await page.locator('.left-bar button').nth(1).click()
  await sleep(400)
  const groups = await page.locator('.status-group').count()
  check('status panel shows 5 groups', groups === 5, `count=${groups}`)
  const projectsAfter = await page.locator('aside.sessions-panel:not(:has(.status-group))').count()
  check('projects panel hidden when status active', projectsAfter === 0)

  // Group titles
  const titles = await page.locator('.status-group-title').allTextContents()
  check('group titles rendered', titles.length === 5, titles.join(' | '))

  // 4. Collapse a group → badge with count appears
  const firstHead = page.locator('.status-group-head').first()
  await firstHead.click()
  await sleep(300)
  const badgeInCollapsed = await page.locator('.status-group.collapsed .proj-badge').count()
  check('collapsed group shows colored badge', badgeInCollapsed === 1)
  const titleInCollapsed = await page.locator('.status-group.collapsed .status-group-title').textContent()
  check('collapsed group keeps title visible', !!titleInCollapsed && titleInCollapsed.trim().length > 0, String(titleInCollapsed))
  await firstHead.click()
  await sleep(300)
  const badgeAfterExpand = await page.locator('.status-group.collapsed .proj-badge').count()
  check('expand restores rows', badgeAfterExpand === 0)

  // 5. Click active status button → both panels hidden (workspace wider)
  await page.locator('.left-bar button').nth(1).click()
  await sleep(400)
  const anyPanel = await page.locator('aside.sessions-panel').count()
  check('click active button hides panel', anyPanel === 0)

  // 6. Settings button opens settings view
  await settingsBtn.click()
  await sleep(400)
  check('settings opens from left rail', (await page.locator('.settings-section').count()) > 0)
  await page.keyboard.press('Escape')
  await sleep(300)

  // 7. Back to projects
  await page.locator('.left-bar button').nth(0).click()
  await sleep(400)
  check('projects panel back', (await page.locator('aside.sessions-panel').count()) === 1)

  // 8. Persistence: switch to status, reload, still status
  await page.locator('.left-bar button').nth(1).click()
  await sleep(600)
  await page.reload()
  await sleep(2500)
  const groupsAfterReload = await page.locator('.status-group').count()
  check('status panel persisted after reload', groupsAfterReload === 5, `count=${groupsAfterReload}`)
  // restore default
  await page.locator('.left-bar button').nth(0).click()
  await sleep(400)

  console.log(results.join('\n'))
  const failed = results.filter((r) => r.startsWith('FAIL'))
  await browser.close()
  process.exit(failed.length > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error('SMOKE ERROR:', e.message)
  process.exit(2)
})
