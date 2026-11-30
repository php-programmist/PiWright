/* Smoke: активная ветка первая в попапе селектора веток шапки.
 * Репо: main + dev + feature/x (checked out). Активная feature/x — первый .branch-item после «New branch...»,
 * дальше pinned-порядок (dev закреплена через settings.pinnedBranches). Смоук без пина: активная сверху.
 * Run: npm run build, smoke instance on 9227 (SMOKE_CDP), then node tests/manual/smoke-branch-first.cjs */
const { chromium } = require('playwright-core')
const { execSync } = require('node:child_process')
const { mkdtempSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9227'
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

const repo = mkdtempSync(join(tmpdir(), 'piwright-smoke-branch-'))
const winDir = repo.replace(/\//g, '\\')
function gitIn(cmd) {
  execSync(`git ${cmd}`, { cwd: repo, stdio: 'pipe' })
}

gitIn('init -q -b main')
gitIn('config user.email smoke@test')
gitIn('config user.name smoke')
writeFileSync(join(repo, 'a.txt'), 'v1')
gitIn('add .')
gitIn('commit -q -m init')
gitIn('branch dev')
gitIn('branch zeta')
gitIn('checkout -q -b feature/x')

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

  const current = await page.locator('.session-row.current').count()
  if (current === 0) {
    await page.locator('button[title="Новая сессия"], button[title="New session"]').first().click()
    await page.waitForSelector('.session-row.current', { timeout: 90000 })
    await page.waitForTimeout(2000)
  }

  // Селектор веток в шапке: тумблер показывает активную ветку
  await page.waitForSelector('.branch-toggle', { timeout: 20000 })
  const toggleName = await page.locator('.branch-toggle-name').textContent()
  check('toggle shows current branch', toggleName === 'feature/x', toggleName ?? '')

  // Открыть попап, собрать порядок веток (без «New branch...»)
  await page.locator('.branch-toggle').click()
  await page.waitForSelector('.branch-popup', { timeout: 5000 })
  await page.waitForTimeout(500)
  const names = await page.locator('.branch-popup .branch-item .branch-item-name').allTextContents()
  check('active branch first in popup', names[0] === 'feature/x', names.join(', '))
  check('main/master next, then alphabet', JSON.stringify(names) === JSON.stringify(['feature/x', 'main', 'dev', 'zeta']), names.join(', '))
  const firstGlyph = await page.locator('.branch-popup .branch-item', { has: page.locator('.branch-item-name') }).first().locator('.branch-glyph').textContent()
  check('first item marked with star', firstGlyph === '★', firstGlyph ?? '')
  await page.screenshot({ path: 'tests/manual/out-branch-first.png' })
  await page.keyboard.press('Escape')

  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
