/* Smoke: переименование проекта и ветки — центральный RenameDialog, не inline.
 * Run: npm run build, electron --smoke --remote-debugging-port=9223, then node tests/manual/smoke-rename-dialog.cjs */
const { chromium } = require('playwright-core')
const { execSync } = require('node:child_process')
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs')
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

const dir = mkdtempSync(join(tmpdir(), 'piwright-smoke-rename-'))
function git(cmd) {
  return execSync(`git ${cmd}`, { cwd: dir, encoding: 'utf8', stdio: 'pipe' })
}
git('init -q -b main')
git('config user.email smoke@test')
git('config user.name smoke')
git('config core.autocrlf false')
writeFileSync(join(dir, 'note.txt'), 'v1')
git('add .')
git('commit -q -m root')
git('branch side')

function branchNames() {
  return git('branch --format=%(refname:short)')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

async function boxCenterDelta(page) {
  return page.evaluate(() => {
    const box = document.querySelector('.files-rename-box')
    if (!(box instanceof HTMLElement)) return null
    const r = box.getBoundingClientRect()
    return {
      dx: Math.abs(r.left + r.width / 2 - window.innerWidth / 2),
      dy: Math.abs(r.top + r.height / 2 - window.innerHeight / 2)
    }
  })
}

async function main() {
  const browser = await chromium.connectOverCDP(CDP)
  const page = browser.contexts()[0].pages().find((p) => !p.url().startsWith('devtools://'))
  if (page === undefined) throw new Error('no app page')
  page.on('pageerror', (e) => console.log('PAGE ERR:', String(e).slice(0, 400)))

  await page.waitForSelector('.right-bar', { timeout: 30000 })
  await page.evaluate(async (d) => {
    await window.piwright.setSettings({ projects: [{ kind: 'native', dir: d }] })
  }, dir)
  await page.reload()
  await page.waitForSelector('.project-name', { timeout: 30000 })
  await page.locator('.project-name').first().click()
  await page.waitForSelector('.branch-toggle-name', { timeout: 20000 })

  const folderName = await page.locator('.project-name').first().innerText()
  check('no inline project input', (await page.locator('.project-rename').count()) === 0)

  await page.locator('button[title="Project menu"]').first().click()
  await page.locator('.project-menu-item', { hasText: 'Rename' }).click()
  await page.waitForSelector('.files-rename-overlay', { timeout: 5000 })
  check('project menu closed', (await page.locator('.project-menu').count()) === 0)
  const projectDelta = await boxCenterDelta(page)
  check('project dialog centered', projectDelta !== null && projectDelta.dx < 30 && projectDelta.dy < 40, JSON.stringify(projectDelta))
  check('project dialog initial', (await page.locator('.files-rename-box input').inputValue()) === folderName, folderName)
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.querySelector('.files-rename-overlay') === null, null, { timeout: 5000 })
  check('escape keeps project name', (await page.locator('.project-name').first().innerText()) === folderName)

  await page.locator('button[title="Project menu"]').first().click()
  await page.locator('.project-menu-item', { hasText: 'Rename' }).click()
  await page.waitForSelector('.files-rename-box input', { timeout: 5000 })
  await page.locator('.files-rename-box input').fill('Renamed Smoke')
  await page.locator('.files-rename-box button.primary').click()
  await page.waitForFunction(() => document.querySelector('.project-name')?.textContent === 'Renamed Smoke', null, { timeout: 5000 })
  check('project renamed', (await page.locator('.project-name').first().innerText()) === 'Renamed Smoke')

  await page.locator('.branch-toggle').click()
  await page.waitForSelector('.branch-popup', { timeout: 5000 })
  await page.locator('.branch-popup .branch-item-name', { hasText: /^side$/ }).click()
  await page.locator('.branch-sub button', { hasText: 'Rename...' }).click()
  await page.waitForSelector('.files-rename-overlay', { timeout: 5000 })
  check('branch popup closed', (await page.locator('.branch-popup').count()) === 0)
  check('no inline branch rename', (await page.locator('.branch-rename-head').count()) === 0)
  const branchDelta = await boxCenterDelta(page)
  check('branch dialog centered', branchDelta !== null && branchDelta.dx < 30 && branchDelta.dy < 40, JSON.stringify(branchDelta))
  check('branch dialog initial', (await page.locator('.files-rename-box input').inputValue()) === 'side')
  await page.locator('.files-rename-overlay').click({ position: { x: 8, y: 8 } })
  await page.waitForFunction(() => document.querySelector('.files-rename-overlay') === null, null, { timeout: 5000 })
  check('outside click keeps branch', branchNames().includes('side') && !branchNames().includes('side-renamed'))

  await page.locator('.branch-toggle').click()
  await page.locator('.branch-popup .branch-item-name', { hasText: /^side$/ }).click()
  await page.locator('.branch-sub button', { hasText: 'Rename...' }).click()
  await page.waitForSelector('.files-rename-box input', { timeout: 5000 })
  await page.locator('.files-rename-box input').fill('side')
  await page.locator('.files-rename-box button.primary').click()
  await page.waitForFunction(() => document.querySelector('.files-rename-overlay') === null, null, { timeout: 5000 })
  check('same name skips rename', branchNames().includes('side'))

  await page.locator('.branch-toggle').click()
  await page.locator('.branch-popup .branch-item-name', { hasText: /^side$/ }).click()
  await page.locator('.branch-sub button', { hasText: 'Rename...' }).click()
  await page.locator('.files-rename-box input').fill('side-renamed')
  await page.locator('.files-rename-box button.primary').click()
  await page.waitForFunction(() => document.querySelector('.files-rename-overlay') === null, null, { timeout: 5000 })
  await page.waitForFunction(() => document.querySelector('.branch-toggle')?.getAttribute('disabled') === null, null, { timeout: 15000 }).catch(() => {})
  const names = branchNames()
  check('branch renamed', names.includes('side-renamed') && !names.includes('side'), names.join(','))

  console.log(`${pass} passed, ${fail} failed`)
  await browser.close()
  if (fail > 0) process.exit(1)
}

main()
  .catch((e) => {
    console.error(e)
    process.exit(1)
  })
  .finally(() => {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // App may still have the project open.
    }
  })
