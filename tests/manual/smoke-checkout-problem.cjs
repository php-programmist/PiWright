/* Smoke: диалог «Git Checkout Problem» при чекауте ветки с локальными изменениями.
 * Репо: main (a.txt v1/v2/v3) + other (первая строка V1). Локальная правка последней строки мержится
 * чисто (Smart Checkout), полная перезапись — конфликт (Don't/Force). Проверки: диалог с файлами,
 * Smart = ветка переключена + изменения и untracked на месте + stash пуст, Don't = ничего не случилось,
 * Force = изменения отброшены. Run: npm run build, smoke instance on 9227 (SMOKE_CDP),
 * then node tests/manual/smoke-checkout-problem.cjs */
const { chromium } = require('playwright-core')
const { execSync } = require('node:child_process')
const { mkdtempSync, writeFileSync, readFileSync, existsSync } = require('node:fs')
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

const repo = mkdtempSync(join(tmpdir(), 'piwright-smoke-co-'))
const winDir = repo.replace(/\//g, '\\')
function gitIn(cmd) {
  execSync(`git ${cmd}`, { cwd: repo, stdio: 'pipe' })
}
function readA() {
  return readFileSync(join(repo, 'a.txt'), 'utf8')
}

gitIn('init -q -b main')
gitIn('config user.email smoke@test')
gitIn('config user.name smoke')
writeFileSync(join(repo, 'a.txt'), 'v1\nv2\nv3\n')
gitIn('add .')
gitIn('commit -q -m init')
gitIn('checkout -q -b other')
writeFileSync(join(repo, 'a.txt'), 'V1\nv2\nv3\n')
gitIn('commit -q -am other-first')
gitIn('checkout -q main')

async function clickBranchItem(page, scope, name) {
  await page.evaluate(
    ([sel, label]) => {
      const items = [...document.querySelectorAll(`${sel} .branch-item`)]
      const item = items.find(
        (b) => b.querySelector('.branch-item-name')?.textContent === label || b.textContent.trim() === label
      )
      if (!item) throw new Error(`branch item not found: ${label}`)
      item.click()
    },
    [scope, name]
  )
}

async function openSubmenu(page, branch) {
  await page.locator('.branch-toggle').click()
  await page.waitForSelector('.branch-popup', { timeout: 5000 })
  await page.waitForTimeout(300)
  await clickBranchItem(page, '.branch-popup', branch)
  await page.waitForSelector('.branch-sub', { timeout: 5000 })
  await page.waitForTimeout(200)
}

async function waitToggle(page, branch) {
  await page.waitForFunction(
    (b) => document.querySelector('.branch-toggle-name')?.textContent === b,
    branch,
    { timeout: 20000 }
  )
}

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

  // Проект после setSettings свёрнут — раскрыть, иначе строки сессий не рендерятся.
  await page.evaluate(() => document.querySelector('.project-row .expand')?.click())
  await page.waitForTimeout(500)

  const current = await page.locator('.session-row.current').count()
  if (current === 0) {
    await page.locator('button[title="Новая сессия"], button[title="New session"]').last().click()
    await page.waitForSelector('.session-row.current', { timeout: 90000 })
    await page.waitForTimeout(2000)
  }

  await page.waitForSelector('.branch-toggle', { timeout: 20000 })
  const toggle0 = await page.locator('.branch-toggle-name').textContent()
  check('starts on main', toggle0 === 'main', toggle0 ?? '')

  // 1. Smart Checkout: чисто мержащаяся правка
  writeFileSync(join(repo, 'a.txt'), 'v1\nv2\nV3\n')
  writeFileSync(join(repo, 'u.txt'), 'untracked')
  await openSubmenu(page, 'other')
  await clickBranchItem(page, '.branch-sub', 'Checkout')
  await page.waitForSelector('.checkout-problem-box', { timeout: 10000 })
  const files = await page.locator('.checkout-problem-file').allTextContents()
  check('dialog lists a.txt', files.some((f) => f.includes('a.txt')), files.join(', '))
  const dialogText = await page.locator('.checkout-problem-text').first().textContent()
  check('dialog explains the problem', (dialogText ?? '').length > 10, (dialogText ?? '').slice(0, 60))
  await page.screenshot({ path: 'tests/manual/out-checkout-problem.png' })

  await page.locator('.checkout-problem-box button.primary').click()
  await page.waitForSelector('.checkout-problem-box', { state: 'detached', timeout: 5000 })
  await waitToggle(page, 'other')
  check('smart: switched to other', true)
  check('smart: local change preserved', readA() === 'V1\nv2\nV3\n', JSON.stringify(readA()))
  check('smart: untracked preserved', existsSync(join(repo, 'u.txt')))
  const stashList = execSync('git stash list', { cwd: repo, stdio: 'pipe' }).toString().trim()
  check('smart: stash empty', stashList === '', stashList)

  // 2. Don't Checkout: конфликтующая правка, ничего не делаем
  writeFileSync(join(repo, 'a.txt'), 'dirty-dont')
  await openSubmenu(page, 'main')
  await clickBranchItem(page, '.branch-sub', 'Checkout')
  await page.waitForSelector('.checkout-problem-box', { timeout: 10000 })
  const buttons = page.locator('.checkout-problem-box .files-rename-actions button')
  await buttons.last().click()
  await page.waitForSelector('.checkout-problem-box', { state: 'detached', timeout: 5000 })
  await page.waitForTimeout(1000)
  const toggleDont = await page.locator('.branch-toggle-name').textContent()
  check("don't: still on other", toggleDont === 'other', toggleDont ?? '')
  check("don't: change untouched", readA() === 'dirty-dont', JSON.stringify(readA()))

  // 3. Force Checkout: изменения отброшены
  await openSubmenu(page, 'main')
  await clickBranchItem(page, '.branch-sub', 'Checkout')
  await page.waitForSelector('.checkout-problem-box', { timeout: 10000 })
  await page.locator('.checkout-problem-force').click()
  await page.waitForSelector('.checkout-problem-box', { state: 'detached', timeout: 5000 })
  await waitToggle(page, 'main')
  check('force: switched to main', true)
  check('force: change discarded', readA() === 'v1\nv2\nv3\n', JSON.stringify(readA()))

  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
