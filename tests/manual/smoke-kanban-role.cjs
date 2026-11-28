/* Smoke: agent comment role badge in card modal feed. */
const { chromium } = require('playwright-core')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'
const CARD_TITLE = 'Роли при добавлении комментария'

;(async () => {
  const b = await chromium.connectOverCDP(CDP)
  const p = b.contexts()[0].pages()[0]

  const hasProject = await p.locator('.sessions-panel', { hasText: 'piwright' }).count()
  if (!hasProject) {
    await p.evaluate(async () => {
      await window.piwright.setSettings({ projects: [{ kind: 'native', dir: 'D:\\Projects\\piwright' }] })
    })
    await p.reload()
    await p.waitForTimeout(2000)
  }

  // Session only needed to enable kanban via settings; skip when board already visible.
  if ((await p.locator('.board-column').count()) === 0 && (await p.locator('.right-bar button[title="Kanban"]').count()) === 0) {
    if ((await p.locator('.session-row').count()) === 0) {
      await p.locator('button[title*="New session"], button[title*="session"]').first().click()
      await p.waitForSelector('.session-row', { timeout: 90000 })
    }
  }

  if ((await p.locator('.right-bar button[title="Kanban"]').count()) === 0) {
    await p.locator('button[title*="Settings"]').first().click()
    await p.waitForTimeout(800)
    await p.locator('.settings-nav button', { hasText: /Advanced/ }).click()
    await p.waitForTimeout(500)
    const cb = p.locator('label:has-text("kanban boards")').locator('input[type=checkbox]')
    await cb.first().setChecked(true)
    await p.waitForTimeout(2500)
    await p.keyboard.press('Escape')
    await p.waitForTimeout(800)
  }

  if ((await p.locator('.board-column').count()) === 0) {
    if ((await p.locator('.kanban-board-row').count()) === 0) {
      await p.locator('.right-bar button[title="Kanban"]').first().click()
      await p.waitForTimeout(1200)
    }
    const boardRow = p.locator('.kanban-board-row').first()
    if (await boardRow.count()) {
      await boardRow.click()
      await p.waitForTimeout(1000)
    }
  }
  await p.waitForSelector('.board-column', { timeout: 10000 })

  await p.setViewportSize({ width: 1600, height: 1000 })
  await p.locator('.board-card', { hasText: CARD_TITLE }).first().dblclick()
  await p.waitForSelector('.board-card-modal', { timeout: 10000 })
  await p.waitForTimeout(500)
  console.log('modal opened')

  const feed = await p.evaluate(() => {
    return [...document.querySelectorAll('.board-feed-item')].map((item) => ({
      name: item.querySelector('.board-feed-name')?.textContent?.trim() ?? null,
      role: item.querySelector('.board-feed-role')?.textContent?.trim() ?? null,
      hasRoleEl: !!item.querySelector('.board-feed-role'),
      text: (item.querySelector('.board-comment-text')?.textContent ?? '').slice(0, 40)
    }))
  })
  console.log('feed:', JSON.stringify(feed, null, 1))

  const qa = feed.find((f) => f.role === 'QA')
  const noRoleAgent = feed.find((f) => f.name === 'Agent' && !f.hasRoleEl)
  const userNoRole = feed.find((f) => f.name !== 'Agent' && !f.hasRoleEl)
  const badgeOk = !!qa && !!noRoleAgent && !!userNoRole
  console.log('badge check:', JSON.stringify({ qa: !!qa, noRoleAgent: !!noRoleAgent, userNoRole: !!userNoRole }))

  // Layout: badge inline with name/date, no overflow in feed head.
  const fit = await p.evaluate(() => {
    const modal = document.querySelector('.board-card-modal')
    const body = modal.querySelector('.board-modal-body')
    const heads = [...modal.querySelectorAll('.board-feed-head')]
    const overlaps = heads.some((h) => {
      const els = [...h.children].filter((e) => e.offsetParent !== null)
      for (let i = 0; i < els.length - 1; i += 1) {
        const a = els[i].getBoundingClientRect()
        const c = els[i + 1].getBoundingClientRect()
        if (a.right > c.left + 1) return true
      }
      return false
    })
    return { bodyHScroll: body.scrollWidth > body.clientWidth + 1, headOverlaps: overlaps }
  })
  console.log('fit:', JSON.stringify(fit))

  await p.screenshot({ path: process.env.TEMP + '\\kanban-role-smoke.png' })

  await p.keyboard.press('Escape')
  await b.close()
  const ok = badgeOk && !fit.bodyHScroll && !fit.headOverlaps
  console.log(ok ? 'SMOKE PASS' : 'SMOKE FAIL')
  if (!ok) process.exit(1)
})().catch((e) => {
  console.error(e.message)
  process.exit(1)
})
