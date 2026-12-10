/* Column header drag reorders columns and persists. Card drag still moves the card.
 * Launches its own smoke electron-vite. Port 9241. */
const { spawn } = require('node:child_process')
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const http = require('node:http')
const { chromium } = require('playwright-core')

const REPO = join(__dirname, '..', '..')
const PORT = 9241
const CDP = `http://localhost:${PORT}`
const userData = mkdtempSync(join(tmpdir(), 'piwright-coldnd-user-'))
const projDir = mkdtempSync(join(tmpdir(), 'piwright-coldnd-proj-'))
const PROJECT = { kind: 'native', dir: projDir }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function cdpAlive() {
  return new Promise((resolve) => {
    const req = http.get(`${CDP}/json/version`, (res) => {
      res.resume()
      resolve(res.statusCode === 200)
    })
    req.on('error', () => resolve(false))
    req.setTimeout(1500, () => {
      req.destroy()
      resolve(false)
    })
  })
}

function seedSettings() {
  mkdirSync(userData, { recursive: true })
  const file = join(userData, 'settings.json')
  writeFileSync(
    file,
    JSON.stringify({
      kanbanEnabled: true,
      projectAdvanced: {},
      projects: [PROJECT],
    }),
    'utf8',
  )
  const bytes = readFileSync(file)
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw new Error('settings.json has BOM')
}

async function launchApp() {
  if (await cdpAlive()) throw new Error(`port ${PORT} already open`)
  const cli = join(REPO, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
  const proc = spawn(process.execPath, [cli, 'dev', '--', '--smoke', `--remote-debugging-port=${PORT}`, `--user-data-dir=${userData}`], {
    cwd: REPO,
    stdio: 'inherit',
  })
  const deadline = Date.now() + 90000
  while (!(await cdpAlive())) {
    if (proc.exitCode !== null) throw new Error('electron-vite exited ' + proc.exitCode)
    if (Date.now() > deadline) throw new Error('CDP never came up')
    await sleep(500)
  }
  return proc
}

function killTree(proc) {
  if (proc === undefined || proc.pid === undefined) return
  spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' })
}

async function names(page) {
  return page.locator('.board-view .board-column-name').allTextContents()
}

async function main() {
  seedSettings()
  const proc = await launchApp()
  let browser
  try {
    browser = await chromium.connectOverCDP(CDP)
    const page = browser.contexts().flatMap((c) => c.pages()).find((p) => !p.url().startsWith('devtools://'))
    if (page === undefined) throw new Error('no page')
    await page.waitForSelector('.project-name', { timeout: 30000 })
    await page.locator('.project-name').first().click()
    await page.locator('.right-bar button[title="Kanban"]').click()
    await page.waitForSelector('.kanban-panel', { timeout: 10000 })

    const boardId = await page.evaluate(async (project) => {
      const board = await window.piwright.kanbanBoardCreate(project, 'SmokeColDnd')
      if (!board.ok || board.board === null) throw new Error(board.error || 'boardCreate')
      const card = await window.piwright.kanbanCardCreate(project, board.board.id, { title: 'SmokeCard', columnId: board.board.columns[0].id })
      if (!card.ok) throw new Error(card.error || 'cardCreate')
      return board.board.id
    }, PROJECT)

    await page.waitForSelector('.kanban-board-row .kanban-board-name', { timeout: 15000 })
    await page.locator('.kanban-board-name', { hasText: 'SmokeColDnd' }).click()
    await page.waitForSelector('.board-view .board-column-head', { timeout: 10000 })

    const before = await names(page)
    if (before.length < 3) throw new Error('need 3 columns, got ' + before.join(','))
    await page.evaluate(() => {
      const scroller = document.querySelector('.board-columns')
      if (scroller) scroller.scrollLeft = 0
    })

    const head = page.locator('.board-view .board-column').nth(0).locator('.board-column-head')
    await page.evaluate(() => {
      window.__sawLine = false
      window.__sawDragging = false
      const obs = new MutationObserver(() => {
        if (document.querySelector('.board-column-drop-line')) window.__sawLine = true
        if (document.querySelector('.board-column.dragging')) window.__sawDragging = true
      })
      obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] })
    })
    const boxA = await head.boundingBox()
    if (boxA === null) throw new Error('no source box')
    const dropPoint = await page.evaluate(() => {
      const todo = document.querySelectorAll('.board-view [data-column-id]')[1].getBoundingClientRect()
      const board = document.querySelector('.board-columns').getBoundingClientRect()
      const mid = todo.left + todo.width / 2
      const x = Math.min(todo.right - 4, board.right - 6)
      if (x <= mid) throw new Error('next column midpoint is outside the board')
      return { x, y: todo.top + 14 }
    })
    await page.mouse.move(boxA.x + 40, boxA.y + 12)
    await page.mouse.down()
    await page.mouse.move(boxA.x + 70, boxA.y + 12, { steps: 8 })
    await page.mouse.move(dropPoint.x, dropPoint.y, { steps: 20 })
    await page.mouse.up()
    await sleep(500)
    const marks = await page.evaluate(() => ({ line: window.__sawLine, dragging: window.__sawDragging }))
    const after = await names(page)
    const expected = [before[1], before[0], ...before.slice(2)]
    console.log('before', before.join(' | '))
    console.log('after ', after.join(' | '))
    if (!marks.line) throw new Error('no column drop line')
    if (!marks.dragging) throw new Error('source column not marked dragging')
    if (after.join('|') !== expected.join('|')) throw new Error('order not swapped')

    const persisted = await page.evaluate(async ({ project, boardId }) => {
      const result = await window.piwright.kanbanBoardGet(project, boardId)
      if (!result.ok || result.board === null) throw new Error(result.error || 'get')
      return result.board.columns.map((column) => column.name)
    }, { project: PROJECT, boardId })
    if (persisted.join('|') !== expected.join('|')) throw new Error('disk order ' + persisted.join('|'))

    await page.locator('.board-view .board-column .board-column-btn').nth(0).click()
    await page.locator('.project-menu-item', { hasText: 'Move right' }).click()
    await sleep(400)
    const menuMoved = await names(page)
    const menuExpected = [after[1], after[0], ...after.slice(2)]
    if (menuMoved.join('|') !== menuExpected.join('|')) throw new Error('menu move ' + menuMoved.join('|'))

    const columnsBeforeCard = await names(page)
    const card = page.locator('.board-view .board-card', { hasText: 'SmokeCard' })
    const cardBox = await card.boundingBox()
    const add = page.locator('.board-view .board-column').nth(1).locator('.board-card-add')
    const addBox = await add.boundingBox()
    if (cardBox === null || addBox === null) throw new Error('no card box')
    await page.mouse.move(cardBox.x + 16, cardBox.y + 12)
    await page.mouse.down()
    await page.mouse.move(cardBox.x + 40, cardBox.y + 12, { steps: 6 })
    await page.mouse.move(addBox.x + 12, addBox.y + 8, { steps: 16 })
    await page.mouse.up()
    await sleep(400)
    const cardColumn = await page.evaluate(async ({ project, boardId }) => {
      const result = await window.piwright.kanbanBoardGet(project, boardId)
      const found = result.board.cards.find((item) => item.title === 'SmokeCard')
      const column = result.board.columns.find((item) => item.id === found.columnId)
      return { column: column.name, columns: result.board.columns.map((item) => item.name) }
    }, { project: PROJECT, boardId })
    console.log('card now in', cardColumn.column)
    if (cardColumn.column === 'Backlog') throw new Error('card did not change column')
    if (cardColumn.columns.join('|') !== columnsBeforeCard.join('|')) throw new Error('card drag reordered columns')

    await page.evaluate(async ({ project, boardId }) => {
      await window.piwright.kanbanBoardDelete(project, boardId)
    }, { project: PROJECT, boardId })
    console.log('SMOKE OK')
  } finally {
    if (browser !== undefined) await browser.close().catch(() => {})
    killTree(proc)
  }
}

main().catch((error) => {
  console.error('SMOKE FAIL', error)
  process.exitCode = 1
})
