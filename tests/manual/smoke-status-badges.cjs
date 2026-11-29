/* Smoke: kanban c-f969fb9b — collapsed status group shows the colored badge only
   when its counter > 0; a collapsed empty group shows plain 0 without the circle.
   Seeds a project via setSettings + reload, opens the "Sessions by status" rail,
   creates a session (read group), sends a prompt (active group), collapses groups
   and asserts badge vs plain counter. SMOKE_CDP=http://localhost:9223 */
const { chromium } = require('playwright-core')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'
const PROMPT = 'Reply with a 30-word story about a cat. Nothing else.'
// Default group order: error(0), active(1), waiting(2), unread(3), read(4).
const ACTIVE = '[data-group-index="1"]'
const READ = '[data-group-index="4"]'
const ERROR = '[data-group-index="0"]'

async function waitUntil(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = await fn()
    if (last) return last
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error('timeout: ' + label + ' — last: ' + JSON.stringify(last))
}

async function main() {
  const browser = await chromium.connectOverCDP(CDP)
  const page = browser.contexts()[0].pages()[0]
  let hostId = null
  try {
    // Seed project + status rail, then reload (setSettings from evaluate needs it).
    await page.evaluate(async () => {
      const s = await window.piwright.getSettings()
      await window.piwright.setSettings({
        ...s,
        projects: [{ kind: 'native', dir: 'D:\\Projects\\piwright' }],
        leftRailPanel: 'status'
      })
    })
    await page.reload()
    await page.waitForSelector('.status-group', { timeout: 30000 })

    // Live session: idle → read group.
    hostId = await page.evaluate(async () => {
      const s = await window.piwright.getSettings()
      const created = await window.piwright.newSession(s.projects[0])
      return created.hostId
    })
    await waitUntil(
      async () => (await page.locator(`${READ} .status-group-count`).textContent()) === '1',
      90000,
      'read group count 1'
    )
    console.log('idle session in read group, plain counter 1')

    // Collapsed read group (count 1) → colored badge, no plain counter.
    await page.locator(`${READ} .status-group-head`).click()
    await page.waitForSelector(`${READ} .proj-badge.read`, { timeout: 5000 })
    const badgeText = (await page.locator(`${READ} .proj-badge.read`).textContent()).trim()
    const plainInCollapsed = await page.locator(`${READ} .status-group-count`).count()
    if (badgeText !== '1' || plainInCollapsed !== 0) {
      throw new Error(`collapsed count>0: badge="${badgeText}", plain counters=${plainInCollapsed}`)
    }
    console.log('collapsed read group: colored badge 1, no plain counter')

    // Collapsed empty group (error) → plain 0, no badge circle.
    await page.locator(`${ERROR} .status-group-head`).click()
    await page.waitForSelector(`${ERROR} .status-group-count`, { timeout: 5000 })
    const zeroText = (await page.locator(`${ERROR} .status-group-count`).textContent()).trim()
    const badgeInEmpty = await page.locator(`${ERROR} .proj-badge`).count()
    if (zeroText !== '0' || badgeInEmpty !== 0) {
      throw new Error(`collapsed empty group: counter="${zeroText}", badges=${badgeInEmpty}`)
    }
    console.log('collapsed empty group: plain 0 without circle')

    await page.locator('.sessions-panel').screenshot({ path: 'tests/manual/out-status-badges-collapsed.png' })

    // Expand back → plain counter, no badge.
    await page.locator(`${READ} .status-group-head`).click()
    await page.waitForSelector(`${READ} .status-group-count`, { timeout: 5000 })
    const expandedBadge = await page.locator(`${READ} .proj-badge`).count()
    const expandedCount = (await page.locator(`${READ} .status-group-count`).textContent()).trim()
    if (expandedBadge !== 0 || expandedCount !== '1') {
      throw new Error(`expanded read group: badges=${expandedBadge}, counter="${expandedCount}"`)
    }
    console.log('expanded read group: plain counter 1, no badge')

    // Busy session → active group; collapsed → busy badge.
    await page.locator('.left-bar button').first().click()
    await page.waitForSelector('.project', { timeout: 30000 })
    await page.locator('.project .expand').first().click()
    await page.waitForSelector('.session-row', { timeout: 30000 })
    await page.locator('.session-row').first().click()
    await page.waitForSelector('.composer textarea', { timeout: 30000 })
    await page.locator('.composer textarea').fill(PROMPT)
    await page.locator('.composer textarea').press('Enter')
    await page.locator('.left-bar button').nth(1).click()
    await page.waitForSelector('.status-group', { timeout: 30000 })
    await waitUntil(
      async () => (await page.locator(`${ACTIVE} .status-group-count`).textContent()) === '1',
      90000,
      'active group count 1'
    )
    await page.locator(`${ACTIVE} .status-group-head`).click()
    await page.waitForSelector(`${ACTIVE} .proj-badge.busy`, { timeout: 5000 })
    const busyBadge = (await page.locator(`${ACTIVE} .proj-badge.busy`).textContent()).trim()
    if (busyBadge !== '1') throw new Error(`collapsed active group: badge="${busyBadge}"`)
    console.log('collapsed active group: busy badge 1')

    await page.locator('.sessions-panel').screenshot({ path: 'tests/manual/out-status-badges-active.png' })

    console.log('SMOKE OK')
  } finally {
    try {
      if (hostId !== null) await page.evaluate((id) => window.piwright.closeSession(id), hostId)
    } catch {}
    await browser.close()
  }
}

main().catch((err) => {
  console.error('SMOKE FAIL:', err.message)
  process.exit(1)
})
