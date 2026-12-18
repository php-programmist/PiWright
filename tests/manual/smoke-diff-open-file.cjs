/* Смоук открытия файла из диффа: кнопка в шапке диффа, F4, ПКМ-меню файла в Git Log
 * («Open file» / «Show changes»). */
const { chromium } = require('playwright-core')

async function main() {
  const browser = await chromium.connectOverCDP('http://localhost:9223')
  const page = await browser.contexts()[0].pages()[0]
  const log = (...a) => console.log(...a)

  await page.waitForSelector('.right-bar', { timeout: 30000 })

  // Бутстрап: проект piwright + сессия, если пусто
  const boot = await page.evaluate(async () => {
    const s = await window.piwright.getSettings()
    const has = (s.projects ?? []).some((p) => p.dir === 'D:\\Projects\\piwright')
    if (!has) await window.piwright.setSettings({ projects: [...(s.projects ?? []), { kind: 'native', dir: 'D:\\Projects\\piwright' }] })
    return (s.projects ?? []).length
  })
  log('projects in settings:', boot)
  await page.reload()
  await page.waitForSelector('.right-bar', { timeout: 30000 })
  await page.waitForTimeout(1000)

  // Панель сессий может быть свёрнута — развернуть
  if ((await page.locator('aside.sessions-panel').count()) === 0) {
    await page.locator('.left-bar button[title="Projects"], .left-bar button[title="Проекты"]').click()
    await page.waitForTimeout(800)
  }

  const current = await page.locator('.session-row.current').count()
  log('current session rows:', current)
  if (current === 0) {
    const plus = page.locator('button[title="Новая сессия"], button[title="New session"]').first()
    if ((await plus.count()) === 0) throw new Error('new-session button not found')
    await plus.click()
    await page.waitForSelector('.session-row.current', { timeout: 90000 })
    await page.waitForTimeout(2000)
  }

  // Открыть док Git Log
  const gitLogBtn = page.locator('.right-bar button[title*="Git Log"], .right-bar button[title*="История Git"]').first()
  if ((await gitLogBtn.count()) === 0) throw new Error('gitlog button not found')
  for (let i = 0; i < 3; i++) {
    await gitLogBtn.click()
    try {
      await page.waitForSelector('.gitlog-dock', { timeout: 5000 })
      break
    } catch {
      if (i === 2) throw new Error('gitlog dock did not open')
    }
  }
  await page.waitForTimeout(1500)

  // Выбрать коммит с файлами
  const rows = page.locator('.gitlog-row')
  const rowCount = await rows.count()
  log('commit rows:', rowCount)
  let files = 0
  let picked = -1
  for (let i = 0; i < Math.min(rowCount, 15); i++) {
    await rows.nth(i).click()
    await page.waitForTimeout(600)
    files = await page.locator('.gitlog-file').count()
    if (files >= 1) { picked = i; break }
  }
  if (picked < 0) throw new Error('no commit with files found in first 15')
  log('commit #' + picked + ' files:', files)

  // Открыть дифф первого файла
  await page.locator('.gitlog-file').first().click()
  await page.waitForSelector('.diff-overlay', { timeout: 10000 })
  await page.waitForTimeout(1000)

  const openBtn = page.locator('.diff-head button[title="Open file"], .diff-head button[title="Открыть файл"]')
  if ((await openBtn.count()) !== 1) throw new Error('open-file button not found in diff header')

  // Кнопка в шапке → вкладка файла (.file-view)
  const diffTabTitle = ((await page.locator('.tab.active').textContent()) ?? '').trim()
  await openBtn.click()
  await page.waitForSelector('.file-view', { timeout: 10000 })
  await page.waitForTimeout(800)
  const fileErr = await page.locator('.file-view .files-error').count()
  if (fileErr > 0) throw new Error('file failed to load after header button')
  log('header button: file tab opened')

  // Вернуться на вкладку диффа по сохранённому заголовку
  const tabs = page.locator('.tab')
  const tabCount = await tabs.count()
  let diffTabIndex = -1
  for (let i = 0; i < tabCount; i++) {
    const txt = ((await tabs.nth(i).textContent()) ?? '').trim()
    if (txt === diffTabTitle && i !== tabCount - 1) { diffTabIndex = i; break }
  }
  if (diffTabIndex < 0) throw new Error('diff tab not found by title: ' + diffTabTitle)
  log('diff tab index:', diffTabIndex)

  // F4 на активном диффе → снова вкладка файла
  await page.locator('.tab').nth(diffTabIndex).click()
  await page.waitForSelector('.diff-overlay', { timeout: 10000 })
  await page.keyboard.press('F4')
  await page.waitForSelector('.file-view', { timeout: 10000 })
  await page.waitForTimeout(800)
  log('F4: file tab opened')

  // ПКМ на файле в Git Log → меню Open file / Show changes
  const fileRow = page.locator('.gitlog-file').first()
  await fileRow.click({ button: 'right' })
  await page.waitForSelector('.gitlog-menu', { timeout: 5000 })
  const menuItems = page.locator('.gitlog-menu .project-menu-item')
  const itemTexts = await menuItems.allTextContents()
  log('file context menu:', JSON.stringify(itemTexts))
  const showItem = menuItems.filter({ hasText: 'Show changes' }).first()
  if ((await showItem.count()) === 0) throw new Error('Show changes item missing')
  await showItem.click()
  await page.waitForSelector('.diff-overlay', { timeout: 10000 })
  await page.waitForTimeout(800)
  log('Show changes: diff tab opened')

  await fileRow.click({ button: 'right' })
  await page.waitForSelector('.gitlog-menu', { timeout: 5000 })
  const openItem = page.locator('.gitlog-menu .project-menu-item').filter({ hasText: 'Open file' }).first()
  if ((await openItem.count()) === 0) throw new Error('Open file item missing')
  await openItem.click()
  await page.waitForSelector('.file-view', { timeout: 10000 })
  await page.waitForTimeout(800)
  const fileErr2 = await page.locator('.file-view .files-error').count()
  if (fileErr2 > 0) throw new Error('file failed to load from context menu')
  log('Open file: file tab opened')

  // Escape закрывает меню, если оно открыто
  await fileRow.click({ button: 'right' })
  await page.waitForSelector('.gitlog-menu', { timeout: 5000 })
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)
  if ((await page.locator('.gitlog-menu').count()) > 0) throw new Error('Escape did not close file menu')
  log('Escape closes file menu')

  await page.screenshot({ path: 'tests/manual/out-diff-open-file.png' })
  log('SMOKE OK')
  await browser.close()
}

main().catch((err) => {
  console.error('SMOKE FAIL:', err.message)
  process.exit(1)
})
