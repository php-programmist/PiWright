/* Smoke: массовые действия панели Git (чекбоксы + тулбар в шапке).
 * 1) Чекбоксы в строках файлов, папках и заголовках секций; выбор файла показывает
 *    тулбар массовых действий (stage/unstage/rollback/delete) со счётчиком.
 * 2) Rollback изменённого файла возвращает содержимое HEAD; rollback untracked удаляет
 *    файл с диска; unstage перемещает staged-файл в changes; delete удаляет с диска.
 * 3) Чекбокс заголовка секции выделяет все файлы секции; confirm-диалоги на rollback/delete.
 * Run: npm run build, smoke instance on 9223 (SMOKE_CDP), then node tests/manual/smoke-git-mass-actions.cjs */
const { chromium } = require('playwright-core')
const { execSync } = require('node:child_process')
const { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'
let pass = 0
let fail = 0
function check(name, cond, detail = '') {
  if (cond) {
    pass += 1
    console.log(`ok: ${name}${detail ? ` — ${detail}` : ''}`)
  } else {
    fail += 1
    console.log(`FAIL: ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const outer = mkdtempSync(join(tmpdir(), 'piwright-smoke-gitmass-'))
const winDir = outer.replace(/\//g, '\\')
function gitIn(dir, cmd) {
  execSync(`git ${cmd}`, { cwd: dir, stdio: 'pipe' })
}

gitIn(outer, 'init -q -b main')
gitIn(outer, 'config user.email smoke@test')
gitIn(outer, 'config user.name smoke')
writeFileSync(join(outer, 'app.txt'), 'app-v1')
writeFileSync(join(outer, 'keep.txt'), 'keep-v1')
gitIn(outer, 'add .')
gitIn(outer, 'commit -q -m base')
writeFileSync(join(outer, 'app.txt'), 'app-v2')
writeFileSync(join(outer, 'untracked.txt'), 'temp')
writeFileSync(join(outer, 'staged.txt'), 'staged-data')
gitIn(outer, 'add staged.txt')

async function main() {
  const browser = await chromium.connectOverCDP(CDP)
  const page = browser.contexts()[0].pages()[0]
  page.on('pageerror', (e) => console.log('PAGE ERR:', String(e).slice(0, 300)))

  await page.waitForSelector('.right-bar', { timeout: 30000 })
  await page.evaluate(async (dir) => {
    const s = await window.piwright.getSettings()
    if (!(s.projects ?? []).some((p) => p.dir === dir)) {
      await window.piwright.setSettings({ projects: [...(s.projects ?? []), { kind: 'native', dir }] })
    }
  }, winDir)
  await page.reload()
  await page.waitForSelector('.right-bar', { timeout: 30000 })
  await page.waitForTimeout(1000)

  if ((await page.locator('aside.sessions-panel').count()) === 0) {
    await page.locator('.left-bar button[title="Projects"], .left-bar button[title="Проекты"]').click()
    await page.waitForTimeout(800)
  }
  const current = await page.locator('.session-row.current').count()
  if (current === 0) {
    await page.locator('button[title="Новая сессия"], button[title="New session"]').first().click()
    await page.waitForSelector('.session-row.current', { timeout: 90000 })
    await page.waitForTimeout(2000)
  }

  if ((await page.locator('.git-panel').count()) === 0) {
    await page.locator('.right-bar button[title="Git"]').first().click()
    await page.waitForSelector('.git-panel', { timeout: 10000 })
  }
  await page.waitForSelector('.git-file', { timeout: 15000 })
  await page.waitForTimeout(1500)

  // --- Чекбоксы и тулбар ---
  check('file rows have checkboxes', (await page.locator('.git-file .git-check').count()) === 3)
  check('section titles have checkboxes', (await page.locator('.git-section-title .git-check').count()) === 2)
  check('toolbar hidden without selection', (await page.locator('.git-head .git-sel-count').count()) === 0)

  const appRow = page.locator('.git-file', { hasText: 'app.txt' })
  await appRow.locator('.git-check').click()
  await page.waitForTimeout(300)
  check('toolbar appears on selection', (await page.locator('.git-head .git-sel-count').count()) === 1)
  const countText = (await page.locator('.git-head .git-sel-count').textContent()) ?? ''
  check('selection count is 1', countText.trim() === '1', countText)
  const massButtons = await page.locator('.git-head button.icon[title*="("]').count()
  check('four mass action buttons', massButtons === 4, `count=${massButtons}`)

  // --- Rollback изменённого файла ---
  await page.locator('.git-head button[title^="Rollback"], .git-head button[title^="Откатить"]').first().click()
  await page.waitForSelector('.confirm-box', { timeout: 5000 })
  check('rollback confirm dialog shown', (await page.locator('.confirm-box').count()) === 1)
  await page.locator('.confirm-box button.primary').click()
  await page.waitForTimeout(1500)
  check('reverted file left the list', (await page.locator('.git-file', { hasText: 'app.txt' }).count()) === 0)
  check('reverted content restored', readFileSync(join(outer, 'app.txt'), 'utf8') === 'app-v1')
  check('selection cleared after action', (await page.locator('.git-head .git-sel-count').count()) === 0)

  // --- Rollback untracked: удаление с диска ---
  await page.locator('.git-file', { hasText: 'untracked.txt' }).locator('.git-check').click()
  await page.waitForTimeout(200)
  await page.locator('.git-head button[title^="Rollback"], .git-head button[title^="Откатить"]').first().click()
  await page.waitForSelector('.confirm-box', { timeout: 5000 })
  await page.locator('.confirm-box button.primary').click()
  await page.waitForTimeout(1500)
  check('untracked file left the list', (await page.locator('.git-file', { hasText: 'untracked.txt' }).count()) === 0)
  check('untracked file deleted from disk', !existsSync(join(outer, 'untracked.txt')))

  // --- Unstage staged-файла массовым действием ---
  await page.locator('.git-file', { hasText: 'staged.txt' }).locator('.git-check').click()
  await page.waitForTimeout(200)
  await page.locator('.git-head button[title^="Unstage"], .git-head button[title^="Снять индекс"]').first().click()
  await page.waitForTimeout(1500)
  const stagedSection = page.locator('.git-section-title', { hasText: 'проиндексировано' }).or(page.locator('.git-section-title', { hasText: 'staged' }))
  const stagedCount = (await stagedSection.textContent()) ?? ''
  check('staged section empty after mass unstage', /\(0\)/.test(stagedCount), stagedCount.trim())

  // --- Массовое удаление ---
  await page.locator('.git-file', { hasText: 'staged.txt' }).locator('.git-check').click()
  await page.waitForTimeout(200)
  await page.locator('.git-head button[title^="Delete"], .git-head button[title^="Удалить"]').first().click()
  await page.waitForSelector('.confirm-box', { timeout: 5000 })
  await page.locator('.confirm-box button.primary').click()
  await page.waitForTimeout(1500)
  check('deleted file left the list', (await page.locator('.git-file', { hasText: 'staged.txt' }).count()) === 0)
  check('deleted file removed from disk', !existsSync(join(outer, 'staged.txt')))

  // --- Чекбокс секции: выделить все changes ---
  writeFileSync(join(outer, 'more1.txt'), '1')
  writeFileSync(join(outer, 'more2.txt'), '2')
  await page.locator('.git-head button[title="Refresh"], .git-head button[title="Обновить"]').first().click()
  await page.waitForTimeout(1500)
  const changesTitle = page.locator('.git-section-title', { hasText: 'changes' }).or(page.locator('.git-section-title', { hasText: 'изменени' })).last()
  await changesTitle.locator('.git-check').click()
  await page.waitForTimeout(300)
  const selCount = (await page.locator('.git-head .git-sel-count').textContent()) ?? ''
  const changesFiles = await page.locator('.git-file .git-check').count()
  check('section checkbox selects all files', selCount.trim() === String(changesFiles), `sel=${selCount.trim()} files=${changesFiles}`)
  // Снять всё повторным кликом
  await changesTitle.locator('.git-check').click()
  await page.waitForTimeout(300)
  check('section checkbox clears selection', (await page.locator('.git-head .git-sel-count').count()) === 0)

  // --- Pass criteria: нет переполнения ---
  const overflow = await page.evaluate(() => {
    const bad = []
    for (const el of document.querySelectorAll('.git-panel, .git-head')) {
      if (el.scrollWidth > el.clientWidth + 1) bad.push(`${el.className}: ${el.scrollWidth}>${el.clientWidth}`)
    }
    return bad
  })
  check('no horizontal overflow', overflow.length === 0, overflow.join('; '))

  await page.screenshot({ path: 'tests/manual/out-git-mass-actions.png' })
  console.log(`SMOKE ${pass > 0 && fail === 0 ? 'OK' : 'FAILED'} ${pass}/${pass + fail}`)
  await browser.close()
  try {
    rmSync(outer, { recursive: true, force: true })
  } catch {
    // temp-репо может держать живая сессия смоук-инстанса — не критично
  }
  process.exit(fail === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error('SMOKE ERROR:', e)
  process.exit(1)
})
