/* Smoke: селектор репозитория git (корень + вложенные; корень без .git).
 * A) Проект = репозиторий + вложенный spec: селектор в панели и шапке синхронны,
 *    файлы показываются только выбранного репо, ветка в шапке — выбранного репо,
 *    дропдаун коммитов к push у кнопки Push, выбор персистится после reload.
 * B) Проект без .git в корне, два дочерних репо: дефолт — первый ребёнок,
 *    селектор работает, «detached» в шапке не показывается, gitlog читает ребёнка.
 * Run: npm run build, smoke instance on 9227 (SMOKE_CDP), then node tests/manual/smoke-git-repo-select.cjs */
const { chromium } = require('playwright-core')
const { execSync } = require('node:child_process')
const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = require('node:fs')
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

const dirA = mkdtempSync(join(tmpdir(), 'piwright-smoke-reposel-a-'))
const dirB = mkdtempSync(join(tmpdir(), 'piwright-smoke-reposel-b-'))
function gitIn(dir, cmd) {
  execSync(`git ${cmd}`, { cwd: dir, stdio: 'pipe' })
}

// A: корень-репозиторий + вложенный spec (spec запушен на bare и на 1 коммит впереди)
gitIn(dirA, 'init -q -b main')
gitIn(dirA, 'config user.email smoke@test')
gitIn(dirA, 'config user.name smoke')
writeFileSync(join(dirA, 'app.txt'), 'app-v1')
gitIn(dirA, 'add .')
gitIn(dirA, 'commit -q -m root-only-commit')
writeFileSync(join(dirA, 'app.txt'), 'app-v2')
const specDir = join(dirA, 'spec')
mkdirSync(specDir)
gitIn(specDir, 'init -q -b main')
gitIn(specDir, 'config user.email smoke@test')
gitIn(specDir, 'config user.name smoke')
writeFileSync(join(specDir, 'journal.md'), 'journal-v1')
gitIn(specDir, 'add .')
gitIn(specDir, 'commit -q -m spec-root')
writeFileSync(join(specDir, 'journal.md'), 'journal-v2')
const bareA = mkdtempSync(join(tmpdir(), 'piwright-smoke-reposel-bare-'))
gitIn(bareA, 'init -q --bare -b main')
gitIn(specDir, `remote add origin "${bareA}"`)
gitIn(specDir, 'push -q -u origin main')
gitIn(specDir, 'commit -q --allow-empty -m spec-ahead-commit')

// B: корень без .git, два дочерних репо
mkdirSync(join(dirB, 'app'), { recursive: true })
mkdirSync(join(dirB, 'lib'), { recursive: true })
writeFileSync(join(dirB, 'readme.txt'), 'not in repo')
gitIn(join(dirB, 'app'), 'init -q -b main')
gitIn(join(dirB, 'app'), 'config user.email smoke@test')
gitIn(join(dirB, 'app'), 'config user.name smoke')
writeFileSync(join(dirB, 'app', 'main.ts'), 'app-v1')
gitIn(join(dirB, 'app'), 'add .')
gitIn(join(dirB, 'app'), 'commit -q -m app-init-commit')
writeFileSync(join(dirB, 'app', 'main.ts'), 'app-v2')
gitIn(join(dirB, 'lib'), 'init -q -b trunk')
gitIn(join(dirB, 'lib'), 'config user.email smoke@test')
gitIn(join(dirB, 'lib'), 'config user.name smoke')
writeFileSync(join(dirB, 'lib', 'lib.rs'), 'lib-v1')
gitIn(join(dirB, 'lib'), 'add .')
gitIn(join(dirB, 'lib'), 'commit -q -m lib-init-commit')
writeFileSync(join(dirB, 'lib', 'lib.rs'), 'lib-v2')

async function addProjectAndOpenSession(page, dir) {
  await page.waitForSelector('.right-bar', { timeout: 30000 })
  await page.evaluate(async (d) => {
    const s = await window.piwright.getSettings()
    await window.piwright.setSettings({ projects: [{ kind: 'native', dir: d }] })
  }, dir)
  await page.reload()
  await page.waitForSelector('.right-bar', { timeout: 30000 })
  await page.waitForTimeout(1000)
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
  await page.waitForTimeout(1500)
}

async function main() {
  const browser = await chromium.connectOverCDP(CDP)
  const page = browser.contexts()[0].pages()[0]
  page.on('pageerror', (e) => console.log('PAGE ERR:', String(e).slice(0, 300)))

  // --- Проект A: корень + вложенный spec ---
  await addProjectAndOpenSession(page, dirA)
  const panelSelect = page.locator('.git-panel .git-repo-select')
  check('panel repo select visible', (await panelSelect.count()) === 1)
  const panelOptions = await panelSelect.locator('option').allTextContents()
  check('panel select has root + spec', panelOptions.length === 2 && panelOptions.includes('spec'), panelOptions.join(' | '))
  const rootName = dirA.split(/[\\/]/).pop()
  check('default selection is the root repo', (await panelSelect.inputValue()) === '', await panelSelect.inputValue())
  await page.waitForSelector('.git-file', { timeout: 15000 })
  const rootFiles = await page.locator('.git-file-name').allTextContents()
  check('root files only before switch', rootFiles.includes('app.txt') && !rootFiles.includes('journal.md'), rootFiles.join(', '))

  const hdrSelect = page.locator('.app-header .hdr-repo-select')
  check('header repo select visible', (await hdrSelect.count()) === 1)
  check('header select synced with panel', (await hdrSelect.inputValue()) === (await panelSelect.inputValue()))

  // Переключение на spec в панели
  await panelSelect.selectOption('spec')
  await page.waitForTimeout(1500)
  check('header follows panel switch', (await hdrSelect.inputValue()) === 'spec', await hdrSelect.inputValue())
  const specFiles = await page.locator('.git-file-name').allTextContents()
  check('spec files after switch (prefix stripped)', specFiles.includes('journal.md') && !specFiles.includes('app.txt'), specFiles.join(', '))

  // Ветка в шапке — ветка выбранного репо (spec: main)
  await page.waitForTimeout(800)
  const branchName = (await page.locator('.branch-toggle-name').textContent()) ?? ''
  check('header branch is selected repo branch', branchName === 'main', branchName)

  // Диалог push: spec на 1 коммит впереди upstream. Стрелка-превью убрана.
  check('push commits arrow removed', (await page.locator('.git-panel .push-commits-toggle').count()) === 0)
  await page.locator('.git-panel button.push').click()
  await page.waitForSelector('.push-dialog .push-commit-subject', { timeout: 10000 })
  const popup = (await page.locator('.push-dialog .push-commit-subject').allTextContents()).join(' | ')
  check('push dialog lists ahead commit', popup.includes('spec-ahead-commit'), popup.slice(0, 120))
  check('tag checkbox off', (await page.locator('.push-dialog-check input').isChecked()) === false)
  await page.keyboard.press('Escape')
  await page.waitForSelector('.push-dialog', { state: 'detached', timeout: 5000 })
  await page.screenshot({ path: 'tests/manual/out-git-repo-select-1-spec.png' })

  // Персист выбора: reload → spec остаётся выбранным
  await page.reload()
  await page.waitForSelector('.git-panel .git-repo-select', { timeout: 30000 })
  await page.waitForTimeout(1500)
  check('selection persisted after reload', (await page.locator('.git-panel .git-repo-select').inputValue()) === 'spec', await page.locator('.git-panel .git-repo-select').inputValue())

  // --- Проект B: корень без .git, два дочерних репо ---
  await addProjectAndOpenSession(page, dirB)
  const panelSelectB = page.locator('.git-panel .git-repo-select')
  check('B: panel repo select visible', (await panelSelectB.count()) === 1)
  const optionsB = await panelSelectB.locator('option').allTextContents()
  check('B: select has app + lib', optionsB.length === 2 && optionsB.includes('app') && optionsB.includes('lib'), optionsB.join(' | '))
  check('B: default is first child (app)', (await panelSelectB.inputValue()) === 'app', await panelSelectB.inputValue())
  await page.waitForSelector('.git-file', { timeout: 15000 })
  const appFiles = await page.locator('.git-file-name').allTextContents()
  check('B: app files shown by default', appFiles.includes('main.ts') && !appFiles.includes('lib.rs'), appFiles.join(', '))
  const branchB = (await page.locator('.branch-toggle-name').textContent()) ?? ''
  check('B: header branch from child repo', branchB === 'main', branchB)
  check('B: no detached label in header', (await page.locator('.app-header .git-branch').count()) === 0)

  await panelSelectB.selectOption('lib')
  await page.waitForTimeout(1500)
  const libFiles = await page.locator('.git-file-name').allTextContents()
  check('B: lib files after switch', libFiles.includes('lib.rs') && !libFiles.includes('main.ts'), libFiles.join(', '))
  const branchLib = (await page.locator('.branch-toggle-name').textContent()) ?? ''
  check('B: header branch follows lib (trunk)', branchLib === 'trunk', branchLib)

  // gitlog без корня: дефолт — первый ребёнок, история app
  await page.locator('.right-bar button[title*="Git Log"]').first().click()
  await page.waitForSelector('.gitlog-dock', { timeout: 10000 })
  await page.waitForTimeout(2000)
  const gitlogSelect = page.locator('.gitlog-repo-select')
  check('B: gitlog repo select visible', (await gitlogSelect.count()) === 1)
  check('B: gitlog default is app', (await gitlogSelect.inputValue()) === 'app', await gitlogSelect.inputValue())
  const subjects = (await page.locator('.gitlog-subject').allTextContents()).join(' | ')
  check('B: gitlog shows app history', subjects.includes('app-init-commit') && !subjects.includes('lib-init-commit'), subjects.slice(0, 120))
  await page.screenshot({ path: 'tests/manual/out-git-repo-select-2-noroot.png' })

  // --- Pass criteria: нет переполнения ---
  const overflow = await page.evaluate(() => {
    const bad = []
    for (const sel of ['.git-panel', '.git-head', '.app-header', '.gitlog-dock']) {
      for (const el of document.querySelectorAll(sel)) {
        if (el.scrollWidth > el.clientWidth + 1) bad.push(`${sel}: ${el.scrollWidth}>${el.clientWidth}`)
      }
    }
    return bad
  })
  check('no horizontal overflow', overflow.length === 0, overflow.join('; '))

  console.log(`SMOKE ${pass > 0 && fail === 0 ? 'OK' : 'FAILED'} ${pass}/${pass + fail}`)
  await browser.close()
  try {
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
    rmSync(bareA, { recursive: true, force: true })
  } catch {
    // temp-репо может держать живая сессия смоук-инстанса — не критично
  }
  process.exit(fail === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error('SMOKE ERROR:', e)
  process.exit(1)
})
