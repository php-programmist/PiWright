/* UI smoke "Sync with…" (files panel → deploy-sync tab): context menu item, compare rows
 * (only differences), tab badge phases, op cycling, diff viewer, apply uploads/downloads,
 * green dot when everything is synced. Run: node tests/manual/smoke-files-sync.cjs
 * (expects smoke instance on 9223, fake ssh on 2299, seeded by smoke-files-sync-setup.cjs) */
const { chromium } = require('playwright-core')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'
const PROJECT_DIR = process.env.SMOKE_SYNC_PROJECT
const REMOTE_ROOT = process.env.SMOKE_SYNC_REMOTE
if (!PROJECT_DIR || !REMOTE_ROOT) throw new Error('set SMOKE_SYNC_PROJECT and SMOKE_SYNC_REMOTE (see smoke-files-sync-setup.cjs)')

const fs = require('node:fs')
const path = require('node:path')
let pass = 0
let fail = 0
function check(name, cond, detail = '') {
  if (cond) {
    pass += 1
    console.log(`PASS ${name}`)
  } else {
    fail += 1
    console.log(`FAIL ${name} ${detail}`)
  }
}

const remotePath = (...parts) => path.join(REMOTE_ROOT, ...parts)
const localSrc = (...parts) => path.join(PROJECT_DIR, 'src', ...parts)

async function main() {
  const browser = await chromium.connectOverCDP(CDP)
  const page = browser.contexts()[0]?.pages()[0]
  if (!page) throw new Error('no page over CDP')

  const until = async (fn, timeout = 15000, what = 'condition') => {
    const start = Date.now()
    for (;;) {
      if (await fn()) return true
      if (Date.now() - start > timeout) throw new Error(`timeout waiting for ${what}`)
      await page.waitForTimeout(250)
    }
  }

  const evalClick = (selector) =>
    page.evaluate((sel) => {
      const el = document.querySelector(sel)
      if (!el) return false
      el.click()
      return true
    }, selector)

  // 1. Open the Files panel (toggle button by title, state persists in localStorage).
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.title === 'Files' || b.title === 'Файлы')
    if (btn && !btn.className.includes('active')) btn.click()
  })
  await until(async () => (await page.locator('.files-panel').count()) > 0, 5000, 'files panel')
  check('files panel opens', true)

  // 2. Context menu on the "src" dir row → "Sync with…".
  await until(async () => (await page.locator('.files-panel .tree-row', { hasText: 'src' }).count()) > 0, 10000, 'src row')
  await page.evaluate(() => {
    const row = [...document.querySelectorAll('.files-panel .tree-row')].find((r) => r.querySelector('.tree-name')?.textContent === 'src')
    if (!row) throw new Error('src row not found')
    const rect = row.getBoundingClientRect()
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 10, clientY: rect.top + 5 }))
  })
  await until(async () => (await page.locator('.files-menu').count()) > 0, 5000, 'context menu')
  const menuTexts = await page.locator('.files-menu .project-menu-item').allTextContents()
  check('menu has Sync with…', menuTexts.some((x) => x.trim() === 'Sync with…' || x.trim() === 'Синхронизировать с…'), menuTexts.join('|'))

  // Single target → tab opens without a picker.
  await page.evaluate(() => {
    const item = [...document.querySelectorAll('.files-menu .project-menu-item')].find(
      (b) => b.textContent?.trim() === 'Sync with…' || b.textContent?.trim() === 'Синхронизировать с…'
    )
    item?.click()
  })
  await until(async () => (await page.locator('.deploy-sync-view').count()) > 0, 10000, 'deploy-sync tab')
  check('sync tab opens without target picker', true)

  // 3. Compare rows: only differences, project-relative paths, grouped by folder.
  await until(async () => (await page.locator('.deploy-sync-view .deploy-sync-row:not(.deploy-sync-header, .deploy-sync-dir)').count()) > 0, 20000, 'compare rows')
  await page.waitForTimeout(500)
  const rowNames = await page.evaluate(() =>
    [...document.querySelectorAll('.deploy-sync-view .deploy-sync-row:not(.deploy-sync-header, .deploy-sync-dir)')].map((r) => {
      const names = [...r.querySelectorAll('.deploy-sync-name')].map((el) => el.textContent?.trim() ?? '')
      return names[0] || names[1]
    })
  )
  check(
    'rows are differences only',
    rowNames.length === 4 && rowNames.includes('diff.txt') && rowNames.includes('local-only.txt') && rowNames.includes('remote-only.txt') && rowNames.includes('nested-diff.txt'),
    rowNames.join('|')
  )
  const dirHeads = await page.evaluate(() =>
    [...document.querySelectorAll('.deploy-sync-view .deploy-sync-dir .deploy-sync-name')].map((el) => el.textContent?.trim())
  )
  check('folder group header shown', dirHeads.length === 1 && dirHeads[0] === 'sub/', dirHeads.join('|'))
  const rowOrder = await page.evaluate(() =>
    [...document.querySelectorAll('.deploy-sync-view .deploy-sync-row:not(.deploy-sync-header)')].map((r) => {
      if (r.className.includes('deploy-sync-dir')) return `dir:${r.querySelector('.deploy-sync-name')?.textContent?.trim()}`
      const names = [...r.querySelectorAll('.deploy-sync-name')].map((el) => el.textContent?.trim() ?? '')
      return names[0] || names[1]
    })
  )
  check('root files before folder group', rowOrder.slice(0, 4).join('|') === 'diff.txt|local-only.txt|remote-only.txt|dir:sub/' && rowOrder[4] === 'nested-diff.txt', rowOrder.join('|'))

  // 4. Tab badge: yellow (ready) after the list is prepared.
  const dotClass = await page.locator('.tab.active .tab-dot, .tab .tab-dot').first().getAttribute('class')
  check('tab badge ready (yellow)', dotClass !== null && dotClass.includes('sync-ready'), dotClass ?? 'none')

  // 5. Default ops: upload for differ/local-only, none for remote-only.
  const ops = await page.evaluate(() => {
    const out = {}
    for (const row of document.querySelectorAll('.deploy-sync-view .deploy-sync-row:not(.deploy-sync-header, .deploy-sync-dir)')) {
      const names = [...row.querySelectorAll('.deploy-sync-name')].map((el) => el.textContent?.trim() ?? '')
      const name = names[0] || names[1]
      const op = row.querySelector('.deploy-sync-op')
      out[name] = { icon: op?.textContent?.trim(), cls: op?.className ?? '' }
    }
    return out
  })
  check('default upload for differ', ops['diff.txt']?.cls.includes('op-upload'), JSON.stringify(ops['diff.txt']))
  check('default upload for local-only', ops['local-only.txt']?.cls.includes('op-upload'), JSON.stringify(ops['local-only.txt']))
  check('default none for remote-only', ops['remote-only.txt']?.cls.includes('op-none'), JSON.stringify(ops['remote-only.txt']))

  // 5b. One-sided names: the name is shown only on the side where the file exists.
  const oneSided = await page.evaluate(() => {
    const out = {}
    for (const row of document.querySelectorAll('.deploy-sync-view .deploy-sync-row:not(.deploy-sync-header, .deploy-sync-dir)')) {
      const names = [...row.querySelectorAll('.deploy-sync-name')].map((el) => el.textContent?.trim() ?? '')
      out[names[0] || names[1]] = { left: names[0], right: names[1] }
    }
    return out
  })
  check('remote-only name only on right', oneSided['remote-only.txt']?.left === '' && oneSided['remote-only.txt']?.right === 'remote-only.txt', JSON.stringify(oneSided['remote-only.txt']))
  check('local-only name only on left', oneSided['local-only.txt']?.right === '' && oneSided['local-only.txt']?.left === 'local-only.txt', JSON.stringify(oneSided['local-only.txt']))
  check('differ name on both sides', oneSided['diff.txt']?.left === 'diff.txt' && oneSided['diff.txt']?.right === 'diff.txt', JSON.stringify(oneSided['diff.txt']))

  // 6. Click a differing row → diff viewer shows local vs remote content.
  await page.evaluate(() => {
    const row = [...document.querySelectorAll('.deploy-sync-view .deploy-sync-row')].find((r) => r.textContent?.includes('diff.txt'))
    row?.click()
  })
  await until(async () => (await page.locator('.deploy-sync-diff .view-lines, .deploy-sync-diff .monaco-diff-editor').count()) > 0, 15000, 'diff editor')
  check('diff viewer opens for selected file', true)

  // 7. Cycle ops: remote-only none→download, differ/local-only upload→…→none. Apply → only the download runs.
  const cycleOp = (fileName, times) =>
    page.evaluate(
      ({ fileName, times }) => {
        const row = [...document.querySelectorAll('.deploy-sync-view .deploy-sync-row')].find((r) => r.textContent?.includes(fileName))
        for (let i = 0; i < times; i += 1) row?.querySelector('.deploy-sync-op')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      },
      { fileName, times }
    )
  await cycleOp('remote-only.txt', 1)
  await cycleOp('diff.txt', 2)
  await cycleOp('local-only.txt', 2)
  await until(async () => {
    const icons = await page.evaluate(() =>
      [...document.querySelectorAll('.deploy-sync-view .deploy-sync-row:not(.deploy-sync-header, .deploy-sync-dir) .deploy-sync-op')].map((el) => el.className)
    )
    return icons.filter((c) => c.includes('op-none')).length === 2 && icons.filter((c) => c.includes('op-download')).length === 1
  }, 5000, 'ops cycled')
  check('op cycles on click', true)

  await evalClick('.deploy-sync-head button.active')
  await until(async () => fs.existsSync(localSrc('remote-only.txt')), 20000, 'downloaded remote-only.txt')
  check('apply downloads remote-only file', true)
  check('apply did not upload yet', fs.readFileSync(remotePath('www', 'diff.txt'), 'utf8') === 'remote')

  // 8. After re-compare the remaining rows are ready again (yellow), then apply uploads.
  await until(async () => {
    const dot = await page.locator('.tab .tab-dot').first().getAttribute('class')
    return dot !== null && dot.includes('sync-ready')
  }, 15000, 'ready after apply')
  check('tab badge back to ready after partial apply', true)

  await evalClick('.deploy-sync-head button.active')
  await until(async () => {
    const dot = await page.locator('.tab .tab-dot').first().getAttribute('class')
    return dot !== null && dot.includes('sync-done')
  }, 30000, 'sync done badge')
  check('tab badge green when everything synced', true)
  check('remote diff.txt updated', fs.readFileSync(remotePath('www', 'diff.txt'), 'utf8') === 'local version of diff file')
  check('remote local-only.txt uploaded', fs.existsSync(remotePath('www', 'local-only.txt')))

  // 9. "Nothing to sync" hint in the emptied list.
  const hint = await page.locator('.deploy-sync-view .panel-hint').first().textContent()
  check('nothing to sync hint', hint !== null && (hint.includes('Nothing to sync') || hint.includes('Нет различий')), hint ?? '')

  // 10. Layout: no horizontal overflow.
  const overflow = await page.evaluate(() => {
    const els = [...document.querySelectorAll('.deploy-sync-view')]
    return els.filter((el) => el.scrollWidth > el.clientWidth + 1).length
  })
  check('no horizontal overflow', overflow === 0)

  await page.screenshot({ path: 'tests/manual/smoke-files-sync.png', fullPage: false })
  console.log(`SMOKE ${pass}/${pass + fail}`)
}

main()
  .catch((err) => {
    console.error(err)
    fail += 1
  })
  .finally(() => {
    process.exit(fail > 0 ? 1 : 0)
  })
