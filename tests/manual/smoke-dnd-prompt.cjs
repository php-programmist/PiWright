/* Smoke: drag a file row from the files panel onto the composer —
 * the @relative path text appears in the prompt textarea. */
const { chromium } = require('playwright-core')

async function main() {
  const browser = await chromium.connectOverCDP('http://localhost:9223')
  const context = browser.contexts()[0]
  const page = context.pages()[0]
  await page.waitForSelector('.projects-panel, .session-row, .history-item', { timeout: 30000 })

  const current = await page.$('.session-row.current')
  if (current === null) {
    const newBtn = await page.$('button[title="New session"], button[title="Новая сессия"]')
    if (newBtn === null) {
      console.log('SMOKE-FAIL: no session and no new-session button')
      process.exit(1)
    }
    await newBtn.click()
    await page.waitForSelector('.composer textarea', { timeout: 90000 })
    console.log('new session created')
  }

  const filesBtn = await page.$('button[title="Files"], button[title="Файлы"]')
  if (filesBtn === null) {
    console.log('SMOKE-FAIL: files toggle button not found')
    process.exit(1)
  }
  await filesBtn.click()
  await page.waitForSelector('.tree-row.file', { timeout: 15000 })
  const fileName = await page.$eval('.tree-row.file .tree-name', (el) => el.textContent)
  console.log('file row:', fileName)

  const result = await page.evaluate((name) => {
    const row = Array.from(document.querySelectorAll('.tree-row.file')).find(
      (el) => el.querySelector('.tree-name')?.textContent === name
    )
    if (row === undefined) return 'SMOKE-FAIL: row not found'
    const dt = new DataTransfer()
    row.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }))
    const composer = document.querySelector('.composer')
    if (composer === null) return 'SMOKE-FAIL: composer not found'
    composer.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }))
    composer.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
    return null
  }, fileName)
  if (result !== null) {
    console.log(result)
    process.exit(1)
  }

  await page.waitForFunction(
    (n) => {
      const ta = document.querySelector('.composer textarea')
      return ta !== null && ta.value.length >= n
    },
    fileName.length + 1,
    { timeout: 5000 }
  )
  const value = await page.$eval('.composer textarea', (el) => el.value)
  console.log('prompt value:', JSON.stringify(value))
  if (!value.includes(`@`) || !value.includes(fileName)) {
    console.log('SMOKE-FAIL: path not injected')
    process.exit(1)
  }
  console.log('SMOKE-OK')
  process.exit(0)
}

main().catch((err) => {
  console.log('SMOKE-FAIL:', err.message)
  process.exit(1)
})
