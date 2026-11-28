/* РЎРјРѕСѓРє РєРѕРЅРєСѓСЂРµРЅС‚РЅРѕР№ РїСЂР°РІРєРё РєР°РЅР±Р°РЅР° (SMOKE_CDP, РїРѕ СѓРјРѕР»С‡Р°РЅРёСЋ 9223):
 * РїРѕРєР° РѕС‚РєСЂС‹С‚ РјРѕРґР°Р» РєР°СЂС‚РѕС‡РєРё Рё РїРѕР»СЊР·РѕРІР°С‚РµР»СЊ РїРµС‡Р°С‚Р°РµС‚ РѕРїРёСЃР°РЅРёРµ, В«Р°РіРµРЅС‚В» РґРІРёРіР°РµС‚ РґСЂСѓРіСѓСЋ
 * РєР°СЂС‚РѕС‡РєСѓ (rev СЂР°СЃС‚С‘С‚). РђРІС‚РѕСЃРѕС…СЂР°РЅРµРЅРёРµ СЃ СѓСЃС‚Р°СЂРµРІС€РёРј rev РґРѕР»Р¶РЅРѕ СЃР°РјРѕ РїРµСЂРµС‡РёС‚Р°С‚СЊ РґРѕСЃРєСѓ,
 * РїРѕРІС‚РѕСЂРёС‚СЊ РґРµР»СЊС‚Сѓ Рё СЃРѕС…СЂР°РЅРёС‚СЊ С‚РµРєСЃС‚ вЂ” Р±РµР· СЌРєСЂР°РЅР° РѕС€РёР±РєРё Рё Р±РµР· РїРѕС‚РµСЂРё РїСЂР°РІРѕРє.
 * РЎРѕР·РґР°С‘С‚ РІСЂРµРјРµРЅРЅСѓСЋ РґРѕСЃРєСѓ SmokeRace Рё СѓРґР°Р»СЏРµС‚ РµС‘ РІ РєРѕРЅС†Рµ.
 */
const { chromium } = require('playwright-core')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'
const PROJECT = { kind: 'native', dir: 'D:\\Projects\\piwright' }
const TEXT = 'Race smoke description ' + Date.now()

const until = async (fn, ms, what) => {
  const end = Date.now() + ms
  let last
  while (Date.now() < end) {
    last = await fn()
    if (last) return last
    await new Promise((r) => setTimeout(r, 300))
  }
  throw new Error('timeout: ' + what + ' вЂ” ' + JSON.stringify(last))
}

;(async () => {
  const b = await chromium.connectOverCDP(CDP)
  const p = b.contexts()[0].pages()[0]

  // РєР°РЅР±Р°РЅ РІРєР»СЋС‡С‘РЅ?
  const enabled = await p.evaluate(async () => {
    const s = await window.piwright.getSettings()
    return s.kanbanEnabled === true
  })
  if (!enabled) {
    await p.evaluate(async () => {
      const s = await window.piwright.getSettings()
      await window.piwright.setSettings({ ...s, kanbanEnabled: true })
    })
    await p.reload()
    await p.waitForTimeout(1500)
  }

  // РІСЂРµРјРµРЅРЅР°СЏ РґРѕСЃРєР° + РґРІРµ РєР°СЂС‚РѕС‡РєРё
  const setup = await p.evaluate(async (project) => {
    const board = await window.piwright.kanbanBoardCreate(project, 'SmokeRace')
    if (!board.ok) throw new Error('boardCreate: ' + board.error)
    const col = board.board.columns[0].id
    const a = await window.piwright.kanbanCardCreate(project, board.board.id, { title: 'RaceA', columnId: col })
    const c = await window.piwright.kanbanCardCreate(project, board.board.id, { title: 'RaceB', columnId: col })
    if (!a.ok || !c.ok) throw new Error('cardCreate failed')
    return { boardId: board.board.id, cardA: a.board.cards.find((x) => x.title === 'RaceA').id, cardB: c.board.cards.find((x) => x.title === 'RaceB').id, col2: board.board.columns[1].id }
  }, PROJECT)
  console.log('setup:', JSON.stringify(setup))

  // РѕС‚РєСЂС‹С‚СЊ РґРѕСЃРєСѓ РІ UI: РїР°РЅРµР»СЊ РєР°РЅР±Р°РЅР° в†’ СЃС‚СЂРѕРєР° РґРѕСЃРєРё
  await p.locator('.right-bar button[title="Kanban"], .right-bar button[title="РљР°РЅР±Р°РЅ"]').click()
  await until(async () => (await p.locator('.kanban-board-row', { hasText: 'SmokeRace' }).count()) > 0, 15000, 'board row')
  await p.locator('.kanban-board-row', { hasText: 'SmokeRace' }).locator('.kanban-board-name').click()
  await until(async () => (await p.locator('.board-view .board-card', { hasText: 'RaceA' }).count()) > 0, 15000, 'board cards')

  // РѕС‚РєСЂС‹С‚СЊ РјРѕРґР°Р» РєР°СЂС‚РѕС‡РєРё A Рё РІРІРµСЃС‚Рё РѕРїРёСЃР°РЅРёРµ (debounce Р°РІС‚РѕСЃРѕС…СЂР°РЅРµРЅРёСЏ 2СЃ РµС‰С‘ РЅРµ РёСЃС‚С‘Рє)
  await p.locator('.board-view .board-card', { hasText: 'RaceA' }).first().dblclick()
  await until(async () => (await p.locator('.board-card-modal').count()) > 0, 10000, 'card modal')
  await p.locator('.board-card-modal .board-modal-description').click()
  await p.keyboard.type(TEXT, { delay: 15 })

  // РїР°СЂР°Р»Р»РµР»СЊРЅР°СЏ Р·Р°РїРёСЃСЊ В«Р°РіРµРЅС‚Р°В»: РґРІРёРіР°РµРј РєР°СЂС‚РѕС‡РєСѓ B в†’ rev РЅР° РґРёСЃРєРµ СЂР°СЃС‚С‘С‚
  await p.evaluate(async ({ project, boardId, cardB, col2 }) => {
    const r = await window.piwright.kanbanCardMove(project, boardId, { id: cardB, columnId: col2 })
    if (!r.ok) throw new Error('cardMove: ' + r.error)
  }, { project: PROJECT, boardId: setup.boardId, cardB: setup.cardB, col2: setup.col2 })

  // Р¶РґС‘Рј Р°РІС‚РѕСЃРѕС…СЂР°РЅРµРЅРёРµ + Р°РІС‚Рѕ-РїРѕРІС‚РѕСЂ; РїСЂР°РІРєР° РѕР±СЏР·Р°РЅР° РґРѕРµС…Р°С‚СЊ РґРѕ РґРёСЃРєР°
  await until(async () => {
    const board = await p.evaluate(async ({ project, boardId }) => window.piwright.kanbanBoardGet(project, boardId), { project: PROJECT, boardId: setup.boardId })
    return board.ok && board.board.cards.find((x) => x.id === setup.cardA).description === TEXT
  }, 15000, 'description persisted')

  // СЌРєСЂР°РЅР° РѕС€РёР±РєРё Р±С‹С‚СЊ РЅРµ РґРѕР»Р¶РЅРѕ, РјРѕРґР°Р» Р¶РёРІ
  const modalOpen = (await p.locator('.board-card-modal').count()) > 0
  const fatal = (await p.locator('.board-view > .panel-hint').count()) > 0
  console.log('modal open:', modalOpen, '| fatal error screen:', fatal)
  if (!modalOpen || fatal) throw new Error('UI lost card editor after concurrent write')

  // СѓР±РѕСЂРєР°
  await p.keyboard.press('Escape')
  await p.evaluate(async ({ project, boardId }) => window.piwright.kanbanBoardDelete(project, boardId), { project: PROJECT, boardId: setup.boardId })
  console.log('SMOKE OK')
  await b.close()
})().catch(async (e) => {
  console.error('SMOKE FAIL:', e.message)
  process.exit(1)
})
