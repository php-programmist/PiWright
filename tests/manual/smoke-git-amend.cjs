/* Smoke: amend-режим панели Git (чекбокс Amend над полем сообщения).
 * 1) Чекбокс выключен: кнопка «Commit», поле пустое.
 * 2) Включение чекбокса префиллит поле сообщением HEAD, кнопка становится «Amend».
 * 3) Клик «Amend» вливает staged в HEAD: субъект и число коммитов не меняются,
 *    изменения файла входят в HEAD, индекс пуст, чекбокс сброшен, поле очищено.
 * 4) Повторное включение снова префиллит; выключение очищает поле и возвращает «Commit».
 * 5) Лейаут: нет горизонтального переполнения в блоке коммита.
 * Run: npm run build, smoke instance on 9223 (SMOKE_CDP), then node tests/manual/smoke-git-amend.cjs */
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

const outer = mkdtempSync(join(tmpdir(), 'piwright-smoke-gitamend-'))
const winDir = outer.replace(/\//g, '\\')
function gitIn(dir, cmd) {
  return execSync(`git ${cmd}`, { cwd: dir, encoding: 'utf8' })
}

gitIn(outer, 'init -q -b main')
gitIn(outer, 'config user.email smoke@test')
gitIn(outer, 'config user.name smoke')
writeFileSync(join(outer, 'app.txt'), 'app-v1')
gitIn(outer, 'add .')
gitIn(outer, 'commit -q -m base-subject')
writeFileSync(join(outer, 'app.txt'), 'app-v2')
gitIn(outer, 'add app.txt')
const baseCount = Number(gitIn(outer, 'rev-list --count HEAD').trim())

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

  const amendBox = page.locator('.git-amend input[type="checkbox"]')
  const textarea = page.locator('.git-commit textarea')
  const commitBtn = page.locator('.git-commit button.commit')

  // --- Начальное состояние ---
  check('amend checkbox rendered', (await page.locator('.git-amend').count()) === 1)
  check('amend unchecked initially', !(await amendBox.isChecked()))
  check('button says Commit', /^(Commit|Коммит)$/.test(((await commitBtn.textContent()) ?? '').trim()))

  // --- Включение amend: префилл сообщением HEAD ---
  await amendBox.click()
  await page.waitForFunction(() => document.querySelector('.git-commit textarea')?.value.length > 0, undefined, { timeout: 5000 })
  const prefilled = (await textarea.inputValue()).trim()
  check('message prefilled with HEAD subject', prefilled === 'base-subject', prefilled)
  check('button says Amend', /^(Amend|Исправить)$/.test(((await commitBtn.textContent()) ?? '').trim()))
  check('amend checkbox checked', await amendBox.isChecked())

  // --- Amend: staged вливаются в HEAD ---
  await commitBtn.click()
  await page.waitForTimeout(2000)
  const headSubject = gitIn(outer, 'log -1 --pretty=%s').trim()
  const headCount = Number(gitIn(outer, 'rev-list --count HEAD').trim())
  const headContent = execSync('git show HEAD:app.txt', { cwd: outer, encoding: 'utf8' })
  const stagedAfter = gitIn(outer, 'diff --cached --name-only').trim()
  check('HEAD subject unchanged', headSubject === 'base-subject', headSubject)
  check('no new commit created', headCount === baseCount, `${headCount} vs ${baseCount}`)
  check('file change folded into HEAD', headContent === 'app-v2')
  check('staged area empty after amend', stagedAfter.length === 0)
  check('amend checkbox reset after amend', !(await amendBox.isChecked()))
  check('message cleared after amend', ((await textarea.inputValue()) ?? '').trim().length === 0)
  check('button back to Commit', /^(Commit|Коммит)$/.test(((await commitBtn.textContent()) ?? '').trim()))

  // --- Повторное включение: префилл снова; выключение очищает ---
  writeFileSync(join(outer, 'app.txt'), 'app-v3')
  gitIn(outer, 'add app.txt')
  await page.waitForTimeout(1500)
  await amendBox.click()
  await page.waitForFunction(() => document.querySelector('.git-commit textarea')?.value.length > 0, undefined, { timeout: 5000 })
  check('prefill works again', ((await textarea.inputValue()) ?? '').trim() === 'base-subject')
  await amendBox.click()
  await page.waitForTimeout(300)
  check('uncheck clears message', ((await textarea.inputValue()) ?? '').trim().length === 0)
  check('uncheck restores Commit label', /^(Commit|Коммит)$/.test(((await commitBtn.textContent()) ?? '').trim()))

  // --- Лейаут ---
  const layout = await page.evaluate(() => {
    const box = document.querySelector('.git-commit')
    if (box === null) return { ok: false }
    return { ok: box.scrollWidth <= box.clientWidth + 1, sw: box.scrollWidth, cw: box.clientWidth }
  })
  check('no horizontal overflow in commit block', layout.ok, `scroll=${layout.sw} client=${layout.cw}`)

  console.log(`\nSMOKE ${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`)
  await browser.close()
  try {
    rmSync(outer, { recursive: true, force: true })
  } catch {
    // temp-репо может быть ненадолго зажат git-процессом приложения — не валим прогон
  }
  process.exit(fail === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error('SMOKE ERROR:', e)
  process.exit(1)
})
