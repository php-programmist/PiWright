const { chromium } = require('playwright-core')

const SMOKE_CDP = process.env.SMOKE_CDP || 'http://localhost:9223'
const BOARD = 'SMOKE-WF'
const rx = (ru, en) => new RegExp(`${ru}|${en}`)

;(async () => {
  const b = await chromium.connectOverCDP(SMOKE_CDP)
  const p = b.contexts()[0].pages()[0]
  await p.waitForTimeout(1000)
  await p.keyboard.press('Escape')
  await p.waitForTimeout(400)

  const hasProject = await p.locator('.sessions-panel', { hasText: 'piwright' }).count()
  if (!hasProject) {
    await p.evaluate(async () => {
      await window.piwright.setSettings({ projects: [{ kind: 'native', dir: 'D:\\Projects\\piwright' }] })
    })
    await p.reload()
    await p.waitForTimeout(2000)
  }
  if ((await p.locator('.session-row').count()) === 0) {
    await p.locator('button[title="Новая сессия"], button[title="New session"]').first().click()
    await p.waitForSelector('.session-row', { timeout: 90000 })
  }
  if ((await p.locator('.right-bar button[title="Канбан"], .right-bar button[title="Kanban"]').count()) === 0) {
    await p.locator('button[title*="Настройки"], button[title*="Settings"]').first().click()
    await p.waitForTimeout(800)
    await p.locator('.settings-nav button', { hasText: /Advanced|Расширенные/ }).click()
    await p.waitForTimeout(500)
    const cb = p.locator('label:has-text("kanban boards"), label:has-text("канбан-доски")').locator('input[type=checkbox]')
    await cb.first().setChecked(true)
    await p.waitForTimeout(2500)
    await p.keyboard.press('Escape')
    await p.waitForTimeout(800)
  }

  const kbBtn = p.locator('.right-bar button[title="Канбан"], .right-bar button[title="Kanban"]')
  if (!(await kbBtn.getAttribute('class'))?.includes('active')) await kbBtn.click()
  await p.waitForTimeout(800)

  const oldRow = p.locator('.kanban-board-row', { hasText: BOARD })
  if (await oldRow.count()) {
    await oldRow.locator('.kanban-board-action').last().evaluate((el) => el.click())
    await p.waitForTimeout(400)
    await p.locator('.project-menu button', { hasText: rx('Удалить доску', 'Delete board') }).click()
    await p.waitForTimeout(400)
    await p.locator('.files-rename-box button', { hasText: rx('Удалить', 'Delete') }).last().click()
    await p.waitForTimeout(800)
  }

  await p.locator('.kanban-add').click()
  await p.locator('.kanban-name-input').fill(BOARD)
  await p.locator('.kanban-name-input').press('Enter')
  await p.waitForTimeout(800)
  await p.locator('.kanban-board-name', { hasText: BOARD }).click()
  await p.waitForTimeout(1000)

  const column = (name) => p.locator('.board-column', { has: p.locator('.board-column-name', { hasText: name }) })
  const openColumnMenu = async (name) => {
    await column(name).locator('.board-column-btn').click()
    await p.waitForTimeout(300)
    const texts = await p.locator('.files-menu button').evaluateAll((els) => els.map((e) => e.textContent?.trim()))
    console.log(`menu[${name}]:`, JSON.stringify(texts))
  }

  // дефолтная доска: у Todo уже есть workflow → в меню «Изменить/Удалить»
  await openColumnMenu('Todo')
  let menu = p.locator('.files-menu')
  console.log('todo menu has edit-workflow:', await menu.locator('button', { hasText: rx('Редактировать workflow', 'Edit workflow') }).count())
  console.log('todo menu has delete-workflow:', await menu.locator('button', { hasText: rx('Удалить workflow', 'Delete workflow') }).count())
  await p.keyboard.press('Escape')
  await p.waitForTimeout(400)
  await openColumnMenu('Backlog')
  console.log('backlog menu has add-workflow:', await p.locator('.files-menu button', { hasText: rx('Добавить workflow', 'Add workflow') }).count())
  await p.keyboard.press('Escape')
  await p.waitForTimeout(400)

  // изменить workflow Todo через меню колонки
  await openColumnMenu('Todo')
  await menu.locator('button', { hasText: rx('Редактировать workflow', 'Edit workflow') }).click()
  await p.waitForTimeout(400)
  const modal = p.locator('.board-workflow-modal')
  console.log('workflows modal visible:', await modal.count())
  console.log('modal items:', await modal.locator('.board-workflow-item').count())
  console.log('editor open for Todo:', await modal.locator('.board-workflow-textarea').count())
  await modal.locator('.board-workflow-textarea').fill('SMOKE-WF-1: step one\nstep two\nstep three\nstep four')
  await modal.locator('.board-workflow-textarea').blur()
  await p.waitForTimeout(800)
  console.log('modal still open after save:', (await modal.count()) > 0)
  await modal.locator('.board-workflow-foot button').click()
  await p.waitForTimeout(600)
  console.log('editor collapsed after Cancel:', (await modal.locator('.board-workflow-textarea').count()) === 0)
  console.log('preview without reopen:', (await modal.locator('.board-workflow-preview').textContent())?.slice(0, 40))

  // закрыть и открыть шестерёнкой: текст уже на доске, модалка не обязана была закрыться сама
  await p.keyboard.press('Escape')
  await p.waitForTimeout(400)
  await p.locator('.board-head-workflow').click()
  await p.waitForTimeout(400)
  const item = modal.locator('.board-workflow-item', { hasText: 'Todo' })
  console.log('workflow item for Todo:', await item.count())
  const preview = item.locator('.board-workflow-preview')
  console.log('preview text:', (await preview.textContent())?.slice(0, 40))
  const overflow = await preview.evaluate((el) => el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight)
  console.log('preview truncated (overflow):', overflow)
  await preview.click()
  await p.waitForTimeout(300)
  console.log('expanded to editor:', await modal.locator('.board-workflow-textarea').count())
  await modal.locator('.board-workflow-textarea').fill('SMOKE-WF-2: replaced')
  const foot = modal.locator('.board-workflow-foot')
  const footStyle = await foot.evaluate((el) => {
    const s = getComputedStyle(el)
    return { display: s.display, gap: s.gap, marginTop: s.marginTop }
  })
  console.log('foot style:', JSON.stringify(footStyle))
  await modal.locator('.board-workflow-textarea').blur()
  await p.waitForTimeout(800)
  console.log('modal still open after second save:', (await modal.count()) > 0)

  // модалка всё ещё открыта — шестерёнка под оверлеем, «Добавить workflow» уже на экране
  console.log('modal add button:', await modal.locator('.board-workflow-add-btn').count())
  await modal.locator('.board-workflow-add-btn').click()
  await p.waitForTimeout(300)
  console.log('column picker visible:', await modal.locator('.board-workflow-add select').count())
  await modal.locator('.board-workflow-add select').selectOption({ label: 'Backlog' })
  await p.waitForTimeout(300)
  console.log('editor for Backlog empty:', (await modal.locator('.board-workflow-textarea').inputValue()) === '')
  await modal.locator('.board-workflow-textarea').fill('Backlog flow')
  await modal.locator('.board-workflow-textarea').blur()
  await p.waitForTimeout(800)
  await modal.locator('.board-workflow-foot button').click()
  await p.waitForTimeout(600)

  // удалить workflow Backlog из всё ещё открытой модалки
  console.log('items now:', await modal.locator('.board-workflow-item').count())
  await modal.locator('.board-workflow-item', { hasText: 'Backlog' }).locator('button[title*="далить"], button[title*="elete"]').click()
  await p.waitForTimeout(600)
  console.log('items after delete:', await modal.locator('.board-workflow-item').count())
  await p.keyboard.press('Escape')
  await p.waitForTimeout(400)

  // удалить workflow Todo из меню колонки
  await openColumnMenu('Todo')
  await p.locator('.files-menu button', { hasText: rx('Удалить workflow', 'Delete workflow') }).click()
  await p.waitForTimeout(600)
  await p.locator('.board-head-workflow').click()
  await p.waitForTimeout(400)
  console.log('empty hint visible:', await modal.locator('.board-workflow-empty').count())
  console.log('add button still offered when empty:', await modal.locator('.board-workflow-add-btn').count())
  await p.keyboard.press('Escape')
  await p.waitForTimeout(400)

  // убрать за собой
  const kbRow = p.locator('.kanban-board-row', { hasText: BOARD })
  if (await kbRow.count()) {
    await kbRow.locator('.kanban-board-action').evaluate((el) => el.click())
    await p.waitForTimeout(400)
    await p.locator('.project-menu button', { hasText: rx('Удалить доску', 'Delete board') }).click()
    await p.waitForTimeout(400)
    await p.locator('.files-rename-box button', { hasText: rx('Удалить', 'Delete') }).last().click()
    await p.waitForTimeout(800)
  }
  console.log('cleanup board rows left:', await p.locator('.kanban-board-row', { hasText: BOARD }).count())

  await b.close()
})().catch((e) => {
  console.error(e.message)
  process.exit(1)
})
