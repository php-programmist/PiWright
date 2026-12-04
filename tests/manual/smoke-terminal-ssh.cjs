/* Меню «Профиль нового терминала» содержит SSH-серверы из настроек, без дубля.
 * Запуск: electron --smoke --remote-debugging-port=9223, затем node tests/manual/smoke-terminal-ssh.cjs */
const { chromium } = require('playwright-core')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'
const SERVER_NAME = 'smoke-box'

async function main() {
  const browser = await chromium.connectOverCDP(CDP)
  const page = browser.contexts()[0]?.pages()[0]
  if (page === undefined) throw new Error('no page over CDP')
  await page.waitForSelector('.app', { timeout: 30000 })

  await page.evaluate((name) =>
    window.piwright.setSettings({
      language: 'en',
      projects: [{ kind: 'native', dir: 'D:\\Projects\\piwright' }],
      sshServers: [{ id: 'smoke-box', name, host: '127.0.0.1', port: 22, user: 'smoke', auth: 'agent' }]
    }),
  SERVER_NAME)
  await page.reload()
  await page.waitForSelector('.project-name', { timeout: 30000 })

  const newSession = page.locator('button[title="New session"]')
  await newSession.first().click()
  await page.waitForSelector('.terminal-head, .term-toggle', { timeout: 90000 })
  if ((await page.locator('.terminal-head').count()) === 0) {
    await page.click('.term-toggle')
    await page.waitForSelector('.terminal-head', { timeout: 30000 })
  }

  const arrow = page.locator('.terminal-head .term-profile-arrow')
  await page.waitForFunction(() => {
    const btn = document.querySelector('.terminal-head .term-profile-arrow')
    return btn instanceof HTMLButtonElement && !btn.disabled
  }, null, { timeout: 15000 })
  await arrow.click()
  await page.waitForFunction(() => {
    const labels = [...document.querySelectorAll('.term-profile-menu .tab-menu-item')].map((el) => (el.textContent ?? '').trim())
    return labels.includes('PowerShell') && labels.includes('smoke-box')
  }, null, { timeout: 15000 })

  const labels = await page.locator('.term-profile-menu .tab-menu-item').allTextContents()
  const header = (await page.locator('.term-profile-menu .tab-menu-label').textContent())?.trim()
  const boxCount = labels.filter((label) => label.trim() === SERVER_NAME).length
  if (header !== 'SSH servers') throw new Error(`header: ${header}`)
  if (!labels.some((label) => label.trim() === 'PowerShell')) throw new Error(`no PowerShell: ${labels.join(' | ')}`)
  if (boxCount !== 1) throw new Error(`smoke-box count ${boxCount}: ${labels.join(' | ')}`)

  const menu = await page.locator('.term-profile-menu').boundingBox()
  const overflow = await page.locator('.term-profile-menu').evaluate((el) => el.scrollWidth - el.clientWidth)
  if (menu === null || overflow > 1) throw new Error(`menu overflow ${overflow}`)

  console.log('menu:', header, '|', labels.map((l) => l.trim()).join(' | '))
  console.log('SMOKE PASSED')
  await browser.close()
}

main().catch((e) => {
  console.error('SMOKE FAILED:', e.message)
  process.exit(1)
})
