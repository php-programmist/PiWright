/* Smoke: drag&drop move of files/folders in the Files panel.
 * Attach over CDP, open Files panel for the seeded project, simulate HTML5 DnD
 * (dragstart/dragover/drop with DataTransfer), confirm each move in the dialog,
 * verify the on-disk layout via filesList and the tree re-render.
 * Run: node tests/manual/smoke-files-move.cjs  (expects smoke instance on 9223) */
const { chromium } = require('playwright-core')
const os = require('node:os')
const path = require('node:path')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'
const projDir = path.join(os.tmpdir(), 'piwright-smoke-move-proj')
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

let page

async function listing(rel) {
  return page.evaluate(async (args) => {
    const r = await window.piwright.filesList({ kind: 'native', dir: args.dir }, args.rel)
    return r.ok ? r.entries.map((e) => `${e.kind}:${e.name}`) : [`error:${r.error}`]
  }, { dir: projDir, rel })
}

async function rowNames() {
  return page.evaluate(() => [...document.querySelectorAll('.files-body .tree-row .tree-name')].map((e) => e.textContent))
}

async function rowHandle(name) {
  return page.evaluateHandle((n) => {
    const rows = [...document.querySelectorAll('.files-body .tree-row')]
    return rows.find((r) => r.querySelector('.tree-name')?.textContent === n) ?? null
  }, name)
}

/** Simulate DnD of row `srcName` onto row `targetName` (or '.files-body' when 'root'). */
async function dragDrop(srcName, targetName) {
  const dt = await page.evaluateHandle(() => new DataTransfer())
  const src = await rowHandle(srcName)
  if (await src.evaluate((el) => el === null)) throw new Error(`source row not found: ${srcName}`)
  await src.evaluate((el, dt2) => {
    el.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt2 }))
  }, dt)
  const target = targetName === 'root' ? await page.$('.files-body') : await (await rowHandle(targetName)).asElement()
  if (target === null) throw new Error(`target not found: ${targetName}`)
  await target.evaluate((el, dt2) => {
    el.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt2 }))
    el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt2 }))
  }, dt)
  await src.evaluate((el, dt2) => {
    el.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt2 }))
  }, dt)
  await dt.dispose()
}

async function confirmDialog() {
  await page.waitForSelector('.files-rename-overlay .confirm-box', { timeout: 5000 })
  const message = await page.$eval('.confirm-message', (el) => el.textContent?.trim() ?? '')
  await page.click('.files-rename-actions button.primary')
  await page.waitForFunction(() => document.querySelector('.files-rename-overlay') === null, null, { timeout: 5000 })
  return message
}

async function waitForRowCount(n) {
  await page.waitForFunction((cnt) => document.querySelectorAll('.files-body .tree-row').length === cnt, n, { timeout: 5000 })
}

async function main() {
  const browser = await chromium.connectOverCDP(CDP)
  page = browser.contexts()[0].pages()[0]

  await page.waitForSelector('.project-row', { timeout: 30000 })
  await page.click('.project-name')
  const filesBtn = await page.$('button[title="Files"], button[title="Файлы"]')
  if (filesBtn === null) throw new Error('Files toggle button not found')
  const panelOpen = await page.evaluate(() => document.querySelector('.files-panel') !== null)
  if (!panelOpen) await filesBtn.click()
  await page.waitForSelector('.files-body .tree-row', { timeout: 20000 })
  await waitForRowCount(3)
  console.log('files panel open')

  const rows0 = await rowNames()
  check('initial rows dirs-first', JSON.stringify(rows0) === JSON.stringify(['beta', 'gamma', 'alpha.txt']), JSON.stringify(rows0))

  // dragstart keeps text/plain for chat injection
  const chatPayload = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('.files-body .tree-row')]
    const row = rows.find((r) => r.querySelector('.tree-name')?.textContent === 'alpha.txt')
    const dt = new DataTransfer()
    row.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }))
    row.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }))
    return { plain: dt.getData('text/plain'), types: [...dt.types] }
  })
  check('text/plain @path preserved', chatPayload.plain === '@alpha.txt', chatPayload.plain)
  check('move mime type set', chatPayload.types.includes('application/x-piwright-files-move'), JSON.stringify(chatPayload.types))

  // file -> folder
  await dragDrop('alpha.txt', 'beta')
  const msg1 = await confirmDialog()
  check('file move confirm text', msg1 === 'Move "alpha.txt" to "beta"?', msg1)
  await waitForRowCount(2)
  const rootAfter1 = await listing('')
  const betaAfter1 = await listing('beta')
  check('file moved on disk', !rootAfter1.includes('file:alpha.txt') && betaAfter1.includes('file:alpha.txt'), JSON.stringify({ rootAfter1, betaAfter1 }))

  // expand beta, then folder -> folder
  const betaRow = await rowHandle('beta')
  await betaRow.evaluate((el) => el.click())
  await betaRow.dispose()
  await page.waitForFunction(() => {
    const names = [...document.querySelectorAll('.files-body .tree-row .tree-name')].map((e) => e.textContent)
    return names.includes('alpha.txt') && names.includes('inner.txt')
  }, null, { timeout: 5000 })
  const betaShown = await rowNames()
  check('tree shows moved file in beta', JSON.stringify(betaShown) === JSON.stringify(['beta', 'alpha.txt', 'inner.txt', 'gamma']), JSON.stringify(betaShown))

  await dragDrop('beta', 'gamma')
  const msg2 = await confirmDialog()
  check('dir move confirm text', msg2 === 'Move "beta" to "gamma"?', msg2)
  await page.waitForFunction(() => document.querySelectorAll('.files-body .tree-row').length === 1, null, { timeout: 5000 })
  const gammaAfter2 = await listing('gamma')
  check('dir moved on disk', gammaAfter2.includes('dir:beta'), JSON.stringify(gammaAfter2))

  // expand gamma — moved subtree visible again under the new parent
  const gammaRow = await rowHandle('gamma')
  await gammaRow.evaluate((el) => el.click())
  await gammaRow.dispose()
  await page.waitForFunction(() => document.querySelectorAll('.files-body .tree-row').length === 4, null, { timeout: 5000 })
  const after2 = await rowNames()
  check('expanded subtree remapped', JSON.stringify(after2) === JSON.stringify(['gamma', 'beta', 'alpha.txt', 'inner.txt']), JSON.stringify(after2))

  // guards via IPC: dir into itself, same-parent no-op, escape
  const guards = await page.evaluate(async (dir) => {
    const intoSelf = await window.piwright.filesMove({ kind: 'native', dir }, 'gamma/beta', 'gamma/beta')
    const sameParent = await window.piwright.filesMove({ kind: 'native', dir }, 'gamma/beta', 'gamma')
    const escape = await window.piwright.filesMove({ kind: 'native', dir }, 'alpha.txt', '../../outside')
    return { intoSelf, sameParent, escape }
  }, projDir)
  check('move into itself rejected', guards.intoSelf.ok === false, JSON.stringify(guards.intoSelf))
  check('same-parent move is ok no-op', guards.sameParent.ok === true, JSON.stringify(guards.sameParent))
  check('escape path rejected', guards.escape.ok === false, JSON.stringify(guards.escape))

  // file back to root via body drop
  await dragDrop('alpha.txt', 'root')
  const msg3 = await confirmDialog()
  check('root move confirm text', msg3 === 'Move "alpha.txt" to project root?', msg3)
  await page.waitForFunction(() => document.querySelectorAll('.files-body .tree-row').length === 4, null, { timeout: 5000 })
  const rootAfter3 = await listing('')
  check('file moved back to root', rootAfter3.includes('file:alpha.txt'), JSON.stringify(rootAfter3))
  const after3 = await rowNames()
  check('final tree layout', JSON.stringify(after3) === JSON.stringify(['gamma', 'beta', 'inner.txt', 'alpha.txt']), JSON.stringify(after3))

  await page.screenshot({ path: 'tests/manual/smoke-files-move.png' })
  console.log(`SMOKE ${fail === 0 ? 'OK' : 'FAILED'} ${pass}/${pass + fail}`)
  process.exit(fail === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error('SMOKE ERROR', err)
  process.exit(1)
})
