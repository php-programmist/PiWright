/* Smoke: диалог push (коммиты + теги, галка выкл, force-предупреждение, Ctrl+Shift+K).
 * Run: npm run build, electron --smoke --remote-debugging-port=9223, then node tests/manual/smoke-push-dialog.cjs */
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

const dir = mkdtempSync(join(tmpdir(), 'piwright-smoke-push-'))
const bare = mkdtempSync(join(tmpdir(), 'piwright-smoke-push-bare-'))
const empty = mkdtempSync(join(tmpdir(), 'piwright-smoke-push-empty-'))
function git(cmd) {
  return execSync(`git ${cmd}`, { cwd: dir, encoding: 'utf8', stdio: 'pipe' })
}
git('init -q -b main')
git('config user.email smoke@test')
git('config user.name smoke')
git('config core.autocrlf false')
writeFileSync(join(dir, 'note.txt'), 'v1')
git('add .')
git('commit -q -m root-commit')
git('tag v-old')
git(`remote add origin "${bare}"`)
execSync('git init -q --bare -b main', { cwd: bare, stdio: 'pipe' })
git('push -q -u origin main')
const subject = 'ahead commit with a very long subject that must ellipsize inside the push dialog'
git(`commit -q --allow-empty -m "${subject}"`)
git('tag v-ahead')

function ahead() {
  return git('rev-list --count @{u}..HEAD').trim()
}

async function overflowOf(page, selector) {
  return page.locator(selector).evaluate((el) => {
    const bad = []
    const walk = (node) => {
      if (!(node instanceof HTMLElement)) return
      const style = getComputedStyle(node)
      const scrollable = style.overflowX === 'auto' || style.overflowX === 'scroll' || style.overflowY === 'auto' || style.overflowY === 'scroll'
      if (!scrollable && node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 2) {
        bad.push(`${node.className || node.tagName} ${node.scrollWidth}>${node.clientWidth}`)
      }
      for (const child of node.children) walk(child)
    }
    walk(el)
    return bad
  })
}

async function openApp(page, projectDir) {
  await page.waitForSelector('.right-bar', { timeout: 30000 })
  await page.evaluate(async (d) => {
    await window.piwright.setSettings({ projects: [{ kind: 'native', dir: d }] })
  }, projectDir)
  await page.reload()
  await page.waitForSelector('.right-bar', { timeout: 30000 })
  await page.waitForTimeout(800)
  if ((await page.locator('.session-row.current').count()) === 0) {
    await page.locator('button[title="Новая сессия"], button[title="New session"]').first().click()
    await page.waitForSelector('.session-row.current', { timeout: 90000 })
    await page.waitForTimeout(1500)
  }
  if ((await page.locator('.git-panel').count()) === 0) {
    await page.locator('.right-bar button[title="Git"]').first().click()
    await page.waitForSelector('.git-panel', { timeout: 10000 })
  }
}

async function openGitProject(page, projectDir) {
  await openApp(page, projectDir)
  await page.waitForSelector('.branch-toggle-name', { timeout: 15000 })
}

async function main() {
  const browser = await chromium.connectOverCDP(CDP)
  const page = browser.contexts()[0].pages().find((p) => !p.url().startsWith('devtools://'))
  if (page === undefined) throw new Error('no app page')
  page.on('pageerror', (e) => console.log('PAGE ERR:', String(e).slice(0, 400)))

  await openGitProject(page, dir)
  check('arrow preview gone', (await page.locator('.push-commits-toggle').count()) === 0)
  check('one commit ahead before dialog', ahead() === '1', ahead())

  await page.locator('.git-panel button.push').evaluate((el) => el.click())
  await page.waitForSelector('.push-dialog .push-commit-subject', { timeout: 10000 })
  const subjects = (await page.locator('.push-dialog .push-commit-subject').allTextContents()).join(' | ')
  check('dialog lists ahead commit', subjects.includes('ahead commit'), subjects.slice(0, 160))
  const tags = (await page.locator('.push-dialog-tag').allTextContents()).join(' | ')
  check('dialog shows tag on unpushed commit', tags.includes('v-ahead'), tags)
  check('dialog hides tag already on remote history', !tags.includes('v-old'), tags)
  check('tag checkbox off', (await page.locator('.push-dialog-check input').isChecked()) === false)
  check('push enabled', (await page.locator('.push-dialog button.primary').isDisabled()) === false)
  const forceBtn = page.locator('.push-dialog button.danger', { hasText: 'Force push' })
  check('force push button in dialog', (await forceBtn.count()) === 1)
  check('force push enabled when ahead', (await forceBtn.isDisabled()) === false)
  const clipped = await overflowOf(page, '.push-dialog')
  check('dialog text fits', clipped.length === 0, clipped.join('; '))
  const box = await page.locator('.push-dialog').boundingBox()
  check('dialog within viewport width', box !== null && box.width <= 560 + 2 && box.width >= 280, box ? String(box.width) : 'none')
  await page.screenshot({ path: 'tests/manual/out-push-dialog.png' })
  await page.keyboard.press('Escape')
  await page.waitForSelector('.push-dialog', { state: 'detached', timeout: 5000 })
  check('escape did not push', ahead() === '1')

  await page.locator('.branch-toggle').click()
  await page.waitForSelector('.branch-popup', { timeout: 5000 })
  await page.locator('.branch-item', { hasText: 'main' }).first().click()
  await page.waitForSelector('.branch-sub', { timeout: 5000 })
  await page.locator('.branch-sub .branch-item', { hasText: 'Force push (lease)' }).click()
  await page.waitForSelector('.push-dialog-warn', { timeout: 10000 })
  const warn = (await page.locator('.push-dialog-warn').first().textContent()) ?? ''
  check('force warning', warn.includes('overwrite'), warn)
  check('force button label', ((await page.locator('.push-dialog button.primary').textContent()) ?? '').includes('Force push'))
  await page.locator('.push-dialog .conflict-actions button', { hasText: 'Cancel' }).click()
  await page.waitForSelector('.push-dialog', { state: 'detached', timeout: 5000 })
  check('cancel did not push', ahead() === '1')

  await page.keyboard.press('Control+Shift+K')
  await page.waitForSelector('.push-dialog .push-commit-subject', { timeout: 10000 })
  check('hotkey opens dialog', (await page.locator('.push-dialog').count()) === 1)
  await page.locator('.push-dialog-check input').check()
  await page.locator('.push-dialog button.primary').click()
  await page.waitForSelector('.push-dialog', { state: 'detached', timeout: 20000 })
  check('confirm pushed the commit', ahead() === '0', ahead())
  const remoteTags = git('ls-remote --tags origin')
  check('checked tags were pushed', remoteTags.includes('refs/tags/v-ahead'), remoteTags.trim())
  check('unchecked history tag stayed local', !remoteTags.includes('refs/tags/v-old'), remoteTags.trim())

  await page.keyboard.press('Control+Shift+K')
  await page.waitForSelector('.push-dialog', { timeout: 10000 })
  await page.waitForFunction(
    () => (document.querySelector('.push-dialog')?.textContent ?? '').includes('Nothing to push'),
    undefined,
    { timeout: 10000 }
  )
  const hint = (await page.locator('.push-dialog').innerText()).replace(/\s+/g, ' ')
  check('empty dialog stays open', hint.includes('Nothing to push'), hint.slice(0, 240))
  check('empty dialog lists local tag missing on remote', hint.includes('v-old'), hint.slice(0, 240))
  check('empty push disabled until tags are checked', await page.locator('.push-dialog button.primary').isDisabled())
  await page.locator('.push-dialog-check input').check()
  check('tags-only push enabled', (await page.locator('.push-dialog button.primary').isDisabled()) === false)
  await page.screenshot({ path: 'tests/manual/out-push-dialog-empty.png' })
  const tip = git('rev-parse HEAD').trim()
  await page.locator('.push-dialog button.primary').click()
  await page.waitForSelector('.push-dialog', { state: 'detached', timeout: 20000 })
  const tagsOnlyRemote = git('ls-remote --tags origin')
  check('tags-only push sent v-old', tagsOnlyRemote.includes('refs/tags/v-old'), tagsOnlyRemote.trim())
  check('tags-only push left the branch', git('rev-parse HEAD').trim() === tip && ahead() === '0')
  await page.keyboard.press('Control+Shift+K')
  await page.waitForFunction(
    () => (document.querySelector('.push-dialog')?.textContent ?? '').includes('No local tags to push'),
    undefined,
    { timeout: 10000 }
  )
  check('no tags left to push', (await page.locator('.push-dialog-tag').count()) === 0)
  check('push disabled when no tags left', await page.locator('.push-dialog button.primary').isDisabled())
  await page.keyboard.press('Escape')
  await page.waitForSelector('.push-dialog', { state: 'detached', timeout: 5000 })

  await openApp(page, empty)
  await page.keyboard.press('Control+Shift+K')
  await page.waitForTimeout(1500)
  check('hotkey ignores non-git project', (await page.locator('.push-dialog').count()) === 0)

  console.log(`\n${pass} passed, ${fail} failed`)
  if (fail > 0) process.exit(1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
}).finally(() => {
  for (const path of [dir, bare, empty]) {
    try {
      rmSync(path, { recursive: true, force: true })
    } catch {
      // electron may still hold the project directory
    }
  }
})
