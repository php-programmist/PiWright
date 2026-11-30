/* Smoke: copy from chat. Attach over CDP, create a session, send a prompt, then:
 * 1) copy icon under the agent message (same row as fork/rewind), click flips icon to check and back;
 * 2) right-click on a selection inside the agent reply opens a "Copy" menu;
 * 3) Settings > General has "Automatically copy selected text in chat"; enabled → selecting
 *    text shows a fading "Copied" toast. */
const { chromium } = require('playwright-core')

async function readClip(page) {
  try {
    return await page.evaluate(() => navigator.clipboard.readText())
  } catch {
    return null
  }
}

async function selectInside(page, selector) {
  return page.evaluate((sel) => {
    const root = document.querySelector(sel)
    if (root === null) return null
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    let node = null
    while ((node = walker.nextNode()) !== null) {
      if (node.textContent.trim().length >= 6) break
    }
    if (node === null) return null
    const text = node.textContent
    const start = Math.max(0, Math.floor(text.length / 2) - 3)
    const end = Math.min(text.length, start + 6)
    const range = document.createRange()
    range.setStart(node, start)
    range.setEnd(node, end)
    const s = window.getSelection()
    s.removeAllRanges()
    s.addRange(range)
    const rect = root.getBoundingClientRect()
    return { picked: text.slice(start, end), x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
  }, selector)
}

async function main() {
  const browser = await chromium.connectOverCDP('http://localhost:9223')
  const context = browser.contexts()[0]
  const page = context.pages()[0]
  await page.waitForSelector('.projects-panel, .session-row, .history-item', { timeout: 30000 })

  // close all tabs so the new session is created in a fresh one
  for (;;) {
    const close = await page.$('.tab .tab-close')
    if (close === null) break
    await close.click().catch(() => {})
    await page.waitForTimeout(400)
  }
  const newBtn = await page.$('button[title="New session"], button[title="Новая сессия"]')
  if (newBtn === null) throw new Error('new session button not found')
  await newBtn.click()
  await page.waitForSelector('.composer textarea', { timeout: 90000 })
  console.log('new session created')

  const textarea = await page.$('.composer textarea')
  await textarea.fill('Ответь ровно одним словом: привет')
  await page.locator('.send-wrap button').first().click()
  await page.waitForFunction(() => document.querySelectorAll('.transcript .assistant-message').length > 0, null, { timeout: 180000 })
  await page.waitForFunction(() => !document.querySelector('.dot.streaming'), null, { timeout: 180000 })
  console.log('assistant answered')

  // 1) copy icon in the actions row, same line as fork
  const row = page.locator('.assistant-message').first().locator('.msg-actions-row')
  const layout = await row.evaluate((el) => {
    const buttons = Array.from(el.querySelectorAll('button.msg-action'))
    return {
      titles: buttons.map((b) => b.title),
      tops: buttons.map((b) => Math.round(b.getBoundingClientRect().top))
    }
  })
  console.log('row layout:', JSON.stringify(layout))
  if (!layout.titles.includes('Copy')) throw new Error(`no Copy button in row: ${JSON.stringify(layout.titles)}`)
  if (new Set(layout.tops).size !== 1) throw new Error(`copy icon not on one line with fork: tops ${layout.tops}`)

  const copyBtn = page.locator('.assistant-message').first().locator('button.msg-action[title="Copy"]')
  const before = await copyBtn.innerHTML()
  await copyBtn.click()
  await page.waitForFunction(
    ([prev]) => {
      const b = document.querySelector('.assistant-message button.msg-action[title="Copy"]')
      return b !== null && b.innerHTML !== prev
    },
    [before],
    { timeout: 3000 }
  )
  const clip1 = await readClip(page)
  console.log('clipboard after copy click:', clip1 === null ? '(read denied)' : JSON.stringify(clip1.slice(0, 40)))
  await page.waitForFunction(
    ([prev]) => {
      const b = document.querySelector('.assistant-message button.msg-action[title="Copy"]')
      return b !== null && b.innerHTML === prev
    },
    [before],
    { timeout: 4000 }
  )
  console.log('copy icon flips to check and back: ok')

  // 2) right-click on a selection opens the Copy menu
  const sel = await selectInside(page, '.assistant-message')
  if (sel === null) throw new Error('could not select text inside assistant message')
  await page.evaluate(({ x, y }) => {
    const target = document.querySelector('.assistant-message')
    target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y }))
  }, sel)
  await page.waitForSelector('.chat-sel-menu', { timeout: 3000 })
  const menuText = (await page.$eval('.chat-sel-menu .project-menu-item', (el) => el.textContent)).trim()
  console.log('selection menu item:', menuText)
  if (menuText !== 'Copy') throw new Error(`unexpected menu item: ${menuText}`)
  await page.click('.chat-sel-menu .project-menu-item')
  await page.waitForSelector('.chat-sel-menu', { state: 'detached', timeout: 3000 })
  const clip2 = await readClip(page)
  if (clip2 !== null && !clip2.includes(sel.picked)) throw new Error(`clipboard mismatch: expected substring ${JSON.stringify(sel.picked)}, got ${JSON.stringify(clip2.slice(0, 60))}`)
  console.log('selection menu copy: ok', clip2 === null ? '(clipboard read denied)' : '')

  // 3) setting checkbox + auto-copy toast
  await page.click('.settings-btn')
  await page.waitForSelector('.settings-content', { timeout: 5000 })
  const check = page.locator('.settings-content label.settings-check', { hasText: 'Automatically copy selected text in chat' })
  if ((await check.count()) !== 1) throw new Error('auto-copy checkbox not found in Settings > General')
  const input = check.locator('input[type="checkbox"]')
  if (await input.isChecked()) throw new Error('auto-copy checkbox should default to off')
  await input.click()
  if (!(await input.isChecked())) throw new Error('auto-copy checkbox did not turn on')
  await page.waitForTimeout(800)
  await page.click('.settings-close')
  await page.waitForSelector('.settings-content', { state: 'detached', timeout: 5000 })
  console.log('setting enabled')

  const sel2 = await selectInside(page, '.assistant-message')
  if (sel2 === null) throw new Error('could not re-select text')
  await page.evaluate(() => {
    document.querySelector('.transcript').dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }))
  })
  await page.waitForSelector('.copy-toast', { timeout: 3000 })
  const toastText = (await page.$eval('.copy-toast', (el) => el.textContent)).trim()
  console.log('toast:', toastText)
  if (toastText !== 'Copied') throw new Error(`unexpected toast text: ${toastText}`)
  const clip3 = await readClip(page)
  if (clip3 !== null && !clip3.includes(sel2.picked)) throw new Error(`auto-copy clipboard mismatch: got ${JSON.stringify(clip3.slice(0, 60))}`)
  await page.waitForSelector('.copy-toast', { state: 'detached', timeout: 4000 })
  console.log('auto-copy toast appears and fades: ok')

  console.log('SMOKE-OK')
  process.exit(0)
}

main().catch((err) => {
  console.error('SMOKE-FAIL:', err.message)
  process.exit(1)
})
