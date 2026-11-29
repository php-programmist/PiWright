/* Smoke: kanban card acceptance checklist — user add/toggle/edit/remove in the card modal,
 * section between Description and Q&A, persistence to the board file. */
const { chromium } = require('playwright-core')
const fs = require('node:fs')
const path = require('node:path')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'
const MARK = `smoke-cl-${Date.now()}`
const BOARD_DIR = 'D:\\Projects\\piwright\\.piwright\\kanban'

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

  if ((await p.locator('.board-card-modal').count()) > 0) {
    await p.keyboard.press('Escape')
    await p.waitForTimeout(400)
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

  // Temp card via UI.
  await p.locator('.board-card-add').first().click()
  await p.waitForTimeout(300)
  await p.keyboard.type(MARK)
  await p.keyboard.press('Enter')
  await p.waitForTimeout(800)

  const link = await p.evaluate(async (mark) => {
    const s = await window.piwright.getSettings()
    const project = s.projects[0]
    const boards = await window.piwright.kanbanBoards(project)
    const board = boards.boards[0]
    const full = await window.piwright.kanbanBoardGet(project, board.id)
    const card = (full.board?.cards ?? []).find((c) => c.title.includes(mark))
    if (!card) return { ok: false, error: 'card not found' }
    return { ok: true, error: null, boardId: board.id, cardId: card.id }
  }, MARK)
  console.log('link:', JSON.stringify(link))
  if (!link.ok) throw new Error('link failed: ' + link.error)

  await p.locator('.board-card', { hasText: MARK }).first().dblclick()
  await p.waitForSelector('.board-card-modal', { timeout: 10000 })
  await p.setViewportSize({ width: 1600, height: 1000 })
  await p.waitForTimeout(400)

  // Add two items via the input (Enter commits).
  const addInput = p.locator('.board-card-modal .board-checklist-add')
  await addInput.fill('smoke criterion one')
  await addInput.press('Enter')
  await p.waitForTimeout(400)
  await addInput.fill('smoke criterion two')
  await addInput.press('Enter')
  await p.waitForTimeout(600)

  const section = await p.evaluate(() => {
    const body = document.querySelector('.board-card-modal .board-modal-body')
    const topLabels = [...body.querySelectorAll(':scope > .board-section-label')].map((e) => e.textContent?.trim())
    const el = body.querySelector('.board-checklist-section')
    const descLabel = [...body.querySelectorAll(':scope > .board-section-label')].find((e) => /Description|Описание/.test(e.textContent ?? ''))
    const actLabel = [...body.querySelectorAll(':scope > .board-section-label')].find((e) => /Activity|Активность/.test(e.textContent ?? ''))
    const clLabel = el?.querySelector(':scope > .board-section-label') ?? null
    const qaLabel = body.querySelector('.board-qa-section > .board-section-label')
    const after = (a, bnd) => a !== null && bnd !== null && Boolean(a.compareDocumentPosition(bnd) & Node.DOCUMENT_POSITION_FOLLOWING)
    const items = [...(el?.querySelectorAll('.board-checklist-item') ?? [])].map((item) => ({
      text: item.querySelector('.board-checklist-text')?.textContent,
      done: item.classList.contains('done'),
      checked: item.querySelector('input[type=checkbox]')?.checked,
    }))
    return {
      inBody: el !== null && el.parentElement === body,
      topLabels,
      orderOk: after(descLabel, clLabel) && after(clLabel, actLabel) && (qaLabel === null || after(clLabel, qaLabel)),
      counter: el?.querySelector('.board-section-count')?.textContent?.trim(),
      items,
    }
  })
  console.log('section:', JSON.stringify(section, null, 1))

  // Toggle first item done.
  await p.locator('.board-card-modal .board-checklist-item input[type=checkbox]').first().click()
  await p.waitForTimeout(600)

  // Edit second item text: click text → inline input → type → Enter.
  await p.locator('.board-card-modal .board-checklist-item .board-checklist-text').nth(1).click()
  await p.waitForTimeout(200)
  const editInput = p.locator('.board-card-modal .board-checklist-edit')
  await editInput.fill('smoke criterion two edited')
  await editInput.press('Enter')
  await p.waitForTimeout(600)

  const afterEdit = await p.evaluate(() => {
    const el = document.querySelector('.board-card-modal .board-checklist-section')
    const items = [...el.querySelectorAll('.board-checklist-item')].map((item) => ({
      text: item.querySelector('.board-checklist-text')?.textContent,
      done: item.classList.contains('done'),
    }))
    return { counter: el.querySelector('.board-section-count')?.textContent?.trim(), items }
  })
  console.log('afterEdit:', JSON.stringify(afterEdit, null, 1))

  // Remove the done item.
  await p.locator('.board-card-modal .board-checklist-item .board-checklist-remove').first().click()
  await p.waitForTimeout(600)

  const afterRemove = await p.evaluate(() => {
    const el = document.querySelector('.board-card-modal .board-checklist-section')
    return {
      counter: el?.querySelector('.board-section-count')?.textContent?.trim(),
      count: el?.querySelectorAll('.board-checklist-item').length ?? 0,
      text: el?.querySelector('.board-checklist-text')?.textContent,
    }
  })
  console.log('afterRemove:', JSON.stringify(afterRemove))

  // Persistence: board file on disk.
  const boardFile = path.join(BOARD_DIR, link.boardId + '.json')
  const raw = JSON.parse(fs.readFileSync(boardFile, 'utf8'))
  const disk = raw.cards.find((c) => c.id === link.cardId)?.checklist ?? []
  console.log('disk:', JSON.stringify(disk))

  // Layout: items fit, no horizontal scroll in the modal body.
  const fit = await p.evaluate(() => {
    const modal = document.querySelector('.board-card-modal')
    const body = modal.querySelector('.board-modal-body')
    const section = body.querySelector('.board-checklist-section')
    const sr = section.getBoundingClientRect()
    const items = [...section.querySelectorAll('.board-checklist-item')]
    const itemsFit = items.every((item) => {
      const ir = item.getBoundingClientRect()
      return ir.right <= sr.right + 1 && ir.left >= sr.left - 1
    })
    return { bodyHScroll: body.scrollWidth > body.clientWidth + 1, itemsFit }
  })
  console.log('fit:', JSON.stringify(fit))

  await p.screenshot({ path: process.env.TEMP + '\\kanban-checklist-smoke.png' })

  // Cleanup: delete temp card.
  await p.locator('.board-card-modal .board-head-danger').click()
  await p.waitForTimeout(500)
  const confirmBtn = p.locator('button', { hasText: /^Delete$|^Удалить$/ }).last()
  if (await confirmBtn.count()) {
    await confirmBtn.click()
    await p.waitForTimeout(800)
  }
  const gone = (await p.locator('.board-card', { hasText: MARK }).count()) === 0
  console.log('deleted:', gone)

  await b.close()

  const okSection =
    section.inBody &&
    section.orderOk &&
    section.counter === '(0/2)' &&
    section.items.length === 2 &&
    section.items.every((i) => !i.done && !i.checked)
  const okEdit =
    afterEdit.counter === '(1/2)' &&
    afterEdit.items[0].done === true &&
    afterEdit.items[1].text === 'smoke criterion two edited'
  const okRemove = afterRemove.counter === '(0/1)' && afterRemove.count === 1 && afterRemove.text === 'smoke criterion two edited'
  const okDisk = disk.length === 1 && disk[0].text === 'smoke criterion two edited' && disk[0].done === false
  const okFit = !fit.bodyHScroll && fit.itemsFit
  const ok = okSection && okEdit && okRemove && okDisk && okFit && gone
  console.log(ok ? 'SMOKE PASS' : 'SMOKE FAIL')
  if (!ok) process.exit(1)
})().catch((e) => {
  console.error(e.message)
  process.exit(1)
})
