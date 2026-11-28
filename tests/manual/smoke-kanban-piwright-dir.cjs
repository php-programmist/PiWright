/* Смоук переезда канбана в .piwright: легаси-.pi/kanban мигрирует rename'ом при первом
 * обращении, доски читаются/пишутся в новом месте, канбан-стейт (сворачивание колонок)
 * уходит в отдельный .piwright/kanban/settings.json, а не в settings.json проекта.
 * Запуск против smoke-инстанса:
 *   npm run build
 *   npx electron . --smoke --remote-debugging-port=9223 --user-data-dir=%TEMP%\piwright-smoke-userdata
 *   node tests/manual/smoke-kanban-piwright-dir.cjs
 */
const { execSync } = require('node:child_process')
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { chromium } = require('playwright-core')

const BOARD = 'SMOKE-MIG'
const rx = (ru, en) => new RegExp(`${ru}|${en}`)

function legacyBoard() {
  const column = (id, name) => ({ id, name })
  return {
    version: 1,
    id: 'b-00000001',
    name: BOARD,
    rev: 1,
    workflow: '1. Pick a task\n2. Move to Review when done',
    columns: [
      column('col-00000001', 'Backlog'),
      column('col-00000002', 'Todo'),
      column('col-00000003', 'In Progress'),
      column('col-00000004', 'Review'),
      column('col-00000005', 'Done')
    ],
    cards: [
      {
        id: 'c-00000001',
        columnId: 'col-00000002',
        title: 'SMOKE-CARD-1',
        description: '',
        images: [],
        comments: [],
        order: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      }
    ]
  }
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'piwright-smoke-mig-'))
  const winDir = dir.replace(/\//g, '\\')
  const run = (cmd) => execSync(cmd, { cwd: dir, stdio: 'pipe' })
  run('git init -q -b main')
  run('git config user.email smoke@test')
  run('git config user.name smoke')
  writeFileSync(join(dir, 'a.txt'), '1')
  run('git add .')
  run('git commit -q -m base-1')

  const legacyDir = join(dir, '.pi', 'kanban')
  const newDir = join(dir, '.piwright', 'kanban')
  mkdirSync(legacyDir, { recursive: true })
  writeFileSync(join(legacyDir, 'b-00000001.json'), JSON.stringify(legacyBoard()), 'utf8')

  const browser = await chromium.connectOverCDP('http://localhost:9223')
  const page = await browser.contexts()[0].pages()[0]
  const log = (...a) => console.log(...a)
  const ok = []
  const check = (name, cond) => { ok.push(cond); log(cond ? `OK  ${name}` : `FAIL ${name}`) }
  try {
    await page.waitForSelector('.right-bar', { timeout: 30000 })
    await page.keyboard.press('Escape')
    await page.waitForTimeout(500)

    await page.evaluate(async (d) => {
      const s = await window.piwright.getSettings()
      const has = (s.projects ?? []).some((p) => p.dir === d)
      if (!has) await window.piwright.setSettings({ projects: [...(s.projects ?? []), { kind: 'native', dir: d }], kanbanEnabled: true })
      return true
    }, winDir)
    await page.reload()
    await page.waitForSelector('.right-bar', { timeout: 30000 })
    await page.waitForTimeout(1200)

    const kbBtn = page.locator('.right-bar button[title="Канбан"], .right-bar button[title="Kanban"]')
    if (!(await kbBtn.getAttribute('class'))?.includes('active')) await kbBtn.click()
    await page.waitForTimeout(800)

    // миграция: доска из легаси-.pi/kanban видна в панели
    const row = page.locator('.kanban-board-row', { hasText: BOARD })
    check('legacy board visible in panel', (await row.count()) === 1)

    // каталог переехал: .piwright/kanban есть, .pi/kanban (и пустая .pi) удалены
    check('new dir has board file', existsSync(join(newDir, 'b-00000001.json')))
    check('legacy dir removed', !existsSync(legacyDir))
    check('empty .pi removed', !existsSync(join(dir, '.pi')))

    // раскрыть дерево, свернуть колонку Todo → стейт в отдельном файле
    await row.locator('.expand').evaluate((el) => el.click())
    await page.waitForTimeout(1000)
    const tree = page.locator('.kanban-tree-board', { hasText: BOARD })
    check('tree shows legacy card', (await tree.locator('.kanban-tree-card', { hasText: 'SMOKE-CARD-1' }).count()) === 1)

    const todoCol = tree.locator('.kanban-tree-col', { hasText: 'Todo' })
    await todoCol.locator('.expand').evaluate((el) => el.click())
    await page.waitForTimeout(800)
    check('collapsed: card hidden', (await tree.locator('.kanban-tree-card', { hasText: 'SMOKE-CARD-1' }).count()) === 0)

    const kanbanState = JSON.parse(readFileSync(join(newDir, 'settings.json'), 'utf8'))
    check('kanban state file has collapsed column', JSON.stringify(kanbanState.kanbanColumnsCollapsed ?? {}).includes('col-00000002'))
    const projectSettings = existsSync(join(dir, '.piwright', 'settings.json'))
      ? JSON.parse(readFileSync(join(dir, '.piwright', 'settings.json'), 'utf8'))
      : {}
    check('project settings has no kanban fields',
      projectSettings.kanbanBoardsExpanded === undefined &&
      projectSettings.kanbanColumnsCollapsed === undefined &&
      projectSettings.kanbanCardAttention === undefined)

    // мутация доски через IPC — файл в новом месте обновляется
    const mutated = await page.evaluate(async (d) => {
      const s = await window.piwright.getSettings()
      const project = (s.projects ?? []).find((p) => p.dir === d)
      if (project === undefined) return 'no project'
      const created = await window.piwright.kanbanCardCreate(project, 'b-00000001', { title: 'SMOKE-CARD-2' })
      return created.ok ? true : `err: ${created.error}`
    }, winDir)
    check('card created via IPC', mutated === true)
    if (mutated !== true) log('mutate result:', mutated)
    const migrated = JSON.parse(readFileSync(join(newDir, 'b-00000001.json'), 'utf8'))
    check('new dir file updated (rev bumped, card added)', migrated.rev >= 2 && migrated.cards.some((c) => c.title === 'SMOKE-CARD-2'))

    // persist: перезагрузка — доска и свёрнутость читаются из нового места
    await page.reload()
    await page.waitForSelector('.right-bar', { timeout: 30000 })
    await page.waitForTimeout(1200)
    const kbBtn2 = page.locator('.right-bar button[title="Канбан"], .right-bar button[title="Kanban"]')
    if (!(await kbBtn2.getAttribute('class'))?.includes('active')) await kbBtn2.click()
    await page.waitForTimeout(800)
    const row2 = page.locator('.kanban-board-row', { hasText: BOARD })
    check('persist: board still listed', (await row2.count()) === 1)
    // после reload доска может быть уже раскрыта (стейт персистится) — раскрываем только если свернута
    const chevron = await row2.locator('.expand').textContent()
    if (chevron === '▶') {
      await row2.locator('.expand').evaluate((el) => el.click())
      await page.waitForTimeout(1000)
    }
    const tree2 = page.locator('.kanban-tree-board', { hasText: BOARD })
    check('persist: tree rendered', (await tree2.locator('.kanban-tree').count()) === 1)
    check('persist: todo still collapsed', (await tree2.locator('.kanban-tree-card', { hasText: 'SMOKE-CARD-1' }).count()) === 0)

    // скриншот (раскрыть дерево, если свернуто)
    const chevron2 = await row2.locator('.expand').textContent()
    if (chevron2 === '▶') {
      await row2.locator('.expand').evaluate((el) => el.click())
      await page.waitForTimeout(1000)
    }
    await page.locator('.kanban-panel').screenshot({ path: join(__dirname, 'out-kanban-piwright-dir.png') })

    // убрать за собой
    await row2.locator('.kanban-board-action').evaluate((el) => el.click())
    await page.waitForTimeout(400)
    await page.locator('.project-menu button', { hasText: rx('Удалить доску', 'Delete board') }).click()
    await page.waitForTimeout(400)
    await page.locator('.files-rename-box button', { hasText: rx('Удалить', 'Delete') }).last().click()
    await page.waitForTimeout(800)
    check('cleanup: board removed', (await page.locator('.kanban-board-row', { hasText: BOARD }).count()) === 0)

    log(`RESULT: ${ok.filter(Boolean).length}/${ok.length}`)
    if (ok.some((v) => !v)) process.exitCode = 1
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
    await browser.close()
  }
}

main().catch((e) => {
  console.error(e.message)
  process.exit(1)
})
