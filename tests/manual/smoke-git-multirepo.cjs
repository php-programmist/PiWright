/* Smoke: несколько git-репозиториев в проекте (главный + вложенный spec).
 * 1) Git-панель: селектор репозитория (корень + spec), файлы только выбранного репо,
 *    переключение показывает файлы spec без префикса.
 * 2) Git Log: селект репозитория (.gitlog-repo-select) с 2 опциями, выбор spec показывает
 *    только коммиты spec, файлы коммита — без префикса spec/, клик по файлу открывает дифф.
 * Run: npm run build, smoke instance on 9227 (SMOKE_CDP), then node tests/manual/smoke-git-multirepo.cjs */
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

const outer = mkdtempSync(join(tmpdir(), 'piwright-smoke-multirepo-'))
const winDir = outer.replace(/\//g, '\\')
function gitIn(dir, cmd) {
  execSync(`git ${cmd}`, { cwd: dir, stdio: 'pipe' })
}

// Главный репо: коммит + незакоммиченные правки
gitIn(outer, 'init -q -b main')
gitIn(outer, 'config user.email smoke@test')
gitIn(outer, 'config user.name smoke')
writeFileSync(join(outer, 'app.txt'), 'app-v1')
gitIn(outer, 'add .')
gitIn(outer, 'commit -q -m main-only-commit-beta')
writeFileSync(join(outer, 'app.txt'), 'app-v2')
writeFileSync(join(outer, 'extra.txt'), 'extra')

// Вложенный репо spec: свои коммиты + незакоммиченная правка
const nested = join(outer, 'spec')
mkdirSync(nested)
gitIn(nested, 'init -q -b main')
gitIn(nested, 'config user.email smoke@test')
gitIn(nested, 'config user.name smoke')
writeFileSync(join(nested, 'journal.md'), 'journal-v1')
gitIn(nested, 'add .')
gitIn(nested, 'commit -q -m spec-root')
gitIn(nested, 'commit -q --allow-empty -m spec-only-commit-alpha')
writeFileSync(join(nested, 'journal.md'), 'journal-v2')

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

  // --- Git-панель: селектор репозитория ---
  if ((await page.locator('.git-panel').count()) === 0) {
    await page.locator('.right-bar button[title="Git"], .right-bar button[title="Git"]').first().click()
    await page.waitForSelector('.git-panel', { timeout: 10000 })
  }
  const panelSelect = page.locator('.git-panel .git-repo-select')
  check('panel repo select visible', (await panelSelect.count()) === 1)
  const panelOptions = await panelSelect.locator('option').allTextContents()
  check('panel select has root + spec', panelOptions.length === 2 && panelOptions.includes('spec'), panelOptions.join(' | '))
  check('default selection is the root repo', (await panelSelect.inputValue()) === '', await panelSelect.inputValue())
  await page.waitForSelector('.git-file', { timeout: 15000 })
  await page.waitForTimeout(1500)
  const rootNames = await page.locator('.git-file-name').allTextContents()
  check('root files only before switch', rootNames.includes('app.txt') && !rootNames.includes('journal.md'), rootNames.join(', '))
  await panelSelect.selectOption('spec')
  await page.waitForTimeout(1500)
  const specNames = await page.locator('.git-file-name').allTextContents()
  check('spec files after switch (prefix stripped)', specNames.includes('journal.md') && !specNames.includes('app.txt'), specNames.join(', '))
  await page.screenshot({ path: 'tests/manual/out-git-multirepo-1-spec.png' })

  // --- Git Log: фильтр репозитория ---
  const gitLogBtn = page.locator('.right-bar button[title*="Git Log"], .right-bar button[title*="История Git"]').first()
  await gitLogBtn.click()
  await page.waitForSelector('.gitlog-dock', { timeout: 10000 })
  await page.waitForTimeout(1500)
  const repoSelect = page.locator('.gitlog-repo-select')
  check('repo filter visible', (await repoSelect.count()) === 1)
  const options = await repoSelect.locator('option').allTextContents()
  check('repo filter has main + spec', options.length === 2 && options.includes('spec'), options.join(' | '))
  const beforeSubjects = (await page.locator('.gitlog-subject').allTextContents()).join(' | ')
  check('main history shown by default', beforeSubjects.includes('main-only-commit-beta') && !beforeSubjects.includes('spec-only-commit-alpha'), beforeSubjects.slice(0, 120))
  await repoSelect.selectOption({ label: 'spec' })
  await page.waitForTimeout(1500)
  const specSubjects = (await page.locator('.gitlog-subject').allTextContents()).join(' | ')
  check('spec repo history after filter', specSubjects.includes('spec-only-commit-alpha') && !specSubjects.includes('main-only-commit-beta'), specSubjects.slice(0, 120))
  await page.screenshot({ path: 'tests/manual/out-git-multirepo-2-log-spec.png' })

  // Файлы коммита spec — без префикса; клик открывает дифф (spec-root трогал journal.md,
  // allow-empty коммит файлов не имеет)
  await page.locator('.gitlog-row', { hasText: 'spec-root' }).click()
  await page.waitForSelector('.gitlog-file', { timeout: 10000 })
  const filePaths = await page.locator('.gitlog-file-path').allTextContents()
  check('commit files without spec/ prefix', filePaths.length > 0 && filePaths.every((p) => !p.startsWith('spec/')), filePaths.join(', '))
  await page.locator('.gitlog-file').first().click()
  await page.waitForSelector('.diff-overlay', { timeout: 15000 })
  await page.waitForTimeout(1500)
  const diffTitle = (await page.locator('.diff-title').textContent()) ?? ''
  check('diff tab opened for nested repo file', diffTitle === 'journal.md', diffTitle)
  const diffText = await page.evaluate(() => {
    const editors = document.querySelectorAll('.diff-overlay .monaco-editor .view-lines')
    return [...editors].map((el) => el.textContent).join('\n')
  })
  check('diff content from spec repo', diffText.includes('journal-v'), diffText.slice(0, 80))
  await page.screenshot({ path: 'tests/manual/out-git-multirepo-3-diff.png' })

  // --- Pass criteria: нет переполнения ---
  const overflow = await page.evaluate(() => {
    const bad = []
    for (const sel of ['.git-panel', '.gitlog-dock', '.gitlog-head']) {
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
