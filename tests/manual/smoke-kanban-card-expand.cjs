/** Смоук: иконка в шапке модалки карточки открывает вкладку задачи и закрывает модалку.
 *  На вкладке задачи той же кнопки нет. */
const { chromium } = require('playwright-core')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'
const BOARD = 'SMOKE-EXPAND'
const CARD = 'SMOKE-EXPAND-1'
const PROJECT_DIR = process.env.SMOKE_PROJECT || 'D:\\Projects\\piwright'
const rx = (ru, en) => new RegExp(`${ru}|${en}`)
let failed = false
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`)
  if (!ok) failed = true
}

async function setKanban(page, enabled) {
  await page.evaluate(async (on) => {
    const current = await window.piwright.getSettings()
    await window.piwright.setSettings({ ...current, kanbanEnabled: on })
  }, enabled)
  await page.reload()
  await page.waitForTimeout(2500)
}

async function setProject(page, dir) {
  await page.evaluate(async (path) => {
    const current = await window.piwright.getSettings()
    await window.piwright.setSettings({ ...current, projects: [{ kind: 'native', dir: path }] })
  }, dir)
  await page.reload()
  await page.waitForTimeout(3000)
}

;(async () => {
  const b = await chromium.connectOverCDP(CDP)
  const p = b.contexts()[0].pages()[0]
  await p.waitForTimeout(1500)
  await p.keyboard.press('Escape')
  await p.waitForTimeout(400)

  await setKanban(p, true)
  await setProject(p, PROJECT_DIR)

  const updateClose = p.locator('.update-popup-close')
  if (await updateClose.count()) await updateClose.evaluate((el) => el.click())

  for (const label of [CARD, BOARD]) {
    for (let i = 0; i < 5; i += 1) {
      const stale = p.locator('.tab-bar .tab', { hasText: label })
      if ((await stale.count()) === 0) break
      await stale.first().locator('.tab-close').evaluate((el) => el.click())
      await p.waitForTimeout(300)
    }
  }

  const kbBtn = p.locator('.right-bar button[title="Канбан"], .right-bar button[title="Kanban"]')
  if (!(await kbBtn.getAttribute('class'))?.includes('active')) await kbBtn.click()
  await p.waitForTimeout(800)

  const oldRow = p.locator('.kanban-board-row', { hasText: BOARD })
  if (await oldRow.count()) {
    await oldRow.locator('.kanban-board-action').evaluate((el) => el.click())
    await p.waitForTimeout(400)
    await p.locator('.project-menu button', { hasText: rx('Удалить доску', 'Delete board') }).click()
    await p.waitForTimeout(400)
    await p.locator('.files-rename-box button', { hasText: rx('Удалить', 'Delete') }).last().click()
    await p.waitForTimeout(800)
  }

  await p.locator('.kanban-add').evaluate((el) => el.click())
  await p.locator('.kanban-name-input').fill(BOARD)
  await p.locator('.kanban-name-input').press('Enter')
  await p.waitForTimeout(800)
  await p.locator('.kanban-board-name', { hasText: BOARD }).click()
  await p.waitForTimeout(1000)

  const column = (name) => p.locator('.board-column', { has: p.locator('.board-column-name', { hasText: name }) })
  await column('Backlog').locator('.board-card-add').click()
  await column('Backlog').locator('.kanban-name-input').fill(CARD)
  await column('Backlog').locator('.kanban-name-input').press('Enter')
  await p.waitForTimeout(500)

  await column('Backlog').locator('.board-card', { hasText: CARD }).dblclick()
  await p.waitForTimeout(500)
  const expand = p.locator('.board-card-overlay .board-head-expand')
  check('expand button in modal header', (await expand.count()) === 1)
  const tip = (await expand.getAttribute('title')) ?? ''
  check('expand tooltip localized', rx('Открыть в отдельной вкладке', 'Open in separate tab').test(tip))

  const header = p.locator('.board-card-overlay .board-modal-head')
  const order = await header.evaluate((el) =>
    [...el.children].map((child) => child.className).join(' ')
  )
  check('expand sits before delete and close', /board-head-expand[\s\S]*board-head-danger[\s\S]*settings-close/.test(order))

  await expand.evaluate((el) => el.click())
  await p.waitForTimeout(800)
  check('task tab in tab-bar', (await p.locator('.tab-bar .tab', { hasText: CARD }).count()) === 1)
  check('task view rendered', (await p.locator('.task-view').count()) === 1)
  check('modal closed', (await p.locator('.board-card-overlay').count()) === 0)
  check('no expand button on task tab', (await p.locator('.task-view .board-head-expand').count()) === 0)
  const title = await p.locator('.task-view .board-modal-title').inputValue()
  check('task view shows card', title === CARD)

  const box = await p.locator('.task-view .board-modal-head').boundingBox()
  const overflow = await p.locator('.task-view .board-modal-head').evaluate((el) => el.scrollWidth > el.clientWidth + 1)
  check('header has box', box !== null && box.width > 0)
  check('header does not overflow', overflow === false)

  process.exit(failed ? 1 : 0)
})().catch((err) => {
  console.error(err)
  process.exit(1)
})
