/* Smoke: kanban card Q&A section in the wide body between description and activity. */
const { chromium } = require('playwright-core')
const fs = require('node:fs')
const path = require('node:path')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'
const MARK = `smoke-qa-${Date.now()}`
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

  // Resolve card id + board id.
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

  // Inject card.qa directly into the board file on disk (recordQa is main-internal,
  // triggered by SessionHost on ask-dialog answers; unit tests cover that path).
  const longWord = 'Supercalifragilisticexpialidocious'.repeat(6)
  const qaEntries = [
    { id: 'q-aaaa0001', question: 'Which auth mechanism for the remote bridge?', answer: 'jwt; note: rotate every 7 days', at: new Date().toISOString() },
    { id: 'q-aaaa0002', question: 'Long word overflow check?', answer: longWord, at: new Date().toISOString() },
    { id: 'q-aaaa0003', question: 'Multiline answer?', answer: 'line one\nline two\nline three', at: new Date().toISOString() },
  ]
  const boardFile = path.join(BOARD_DIR, link.boardId + '.json')
  const raw = JSON.parse(fs.readFileSync(boardFile, 'utf8'))
  const target = raw.cards.find((c) => c.id === link.cardId)
  target.qa = qaEntries
  fs.writeFileSync(boardFile, JSON.stringify(raw, null, 2))

  // External mutation: close modal, refresh, reopen.
  await p.keyboard.press('Escape')
  await p.waitForTimeout(400)
  await p.locator('.board-head-refresh').click()
  await p.waitForTimeout(800)
  await p.locator('.board-card', { hasText: MARK }).first().dblclick()
  await p.waitForSelector('.board-card-modal', { timeout: 10000 })
  await p.setViewportSize({ width: 1600, height: 1000 })
  await p.waitForTimeout(400)

  const qa = await p.evaluate(() => {
    const body = document.querySelector('.board-card-modal .board-modal-body')
    const railEl = document.querySelector('.board-card-rail')
    const section = body.querySelector('.board-qa-section')
    const labels = [...body.querySelectorAll(':scope > .board-section-label')].map((e) => e.textContent?.trim())
    const items = [...(section?.querySelectorAll('.board-qa-item') ?? [])].map((item) => ({
      question: item.querySelector('.board-qa-question')?.textContent,
      answer: item.querySelector('.board-qa-answer')?.textContent,
      title: item.title,
    }))
    return {
      inBody: section !== null && section.parentElement === body,
      notInRail: railEl.querySelector('.board-qa-section') === null,
      labels,
      count: items.length,
      items,
    }
  })
  console.log('qa:', JSON.stringify(qa, null, 1))

  // Layout: section inside body, no horizontal scroll, long word wraps, multiline preserved.
  const fit = await p.evaluate(() => {
    const modal = document.querySelector('.board-card-modal')
    const body = modal.querySelector('.board-modal-body')
    const section = body.querySelector('.board-qa-section')
    const mr = modal.getBoundingClientRect()
    const sr = section.getBoundingClientRect()
    const qaItems = [...section.querySelectorAll('.board-qa-item')]
    const itemsFit = qaItems.every((item) => {
      const ir = item.getBoundingClientRect()
      return ir.right <= sr.right + 1 && ir.left >= sr.left - 1
    })
    const answerTexts = [...section.querySelectorAll('.board-qa-answer')]
    const multiline = answerTexts.some((el) => getComputedStyle(el).whiteSpace === 'pre-wrap' && el.textContent.includes('\n'))
    return {
      sectionInsideModal: sr.right <= mr.right + 1 && sr.left >= mr.left - 1,
      bodyHScroll: body.scrollWidth > body.clientWidth + 1,
      itemsFit,
      multiline,
    }
  })
  console.log('fit:', JSON.stringify(fit))

  await p.screenshot({ path: process.env.TEMP + '\\kanban-qa-smoke.png' })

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

  const okQa = qa.inBody && qa.notInRail &&
    qa.count === 3 &&
    qa.items[0].question === 'Which auth mechanism for the remote bridge?' &&
    qa.items[0].answer === 'jwt; note: rotate every 7 days' &&
    qa.items[0].title.length > 0 &&
    qa.labels[0] !== undefined && qa.labels[0].match(/Description|Описание/) !== null
  const okFit = fit.sectionInsideModal && !fit.bodyHScroll && fit.itemsFit && fit.multiline
  const ok = okQa && okFit && gone
  console.log(ok ? 'SMOKE PASS' : 'SMOKE FAIL')
  if (!ok) process.exit(1)
})().catch((e) => {
  console.error(e.message)
  process.exit(1)
})
