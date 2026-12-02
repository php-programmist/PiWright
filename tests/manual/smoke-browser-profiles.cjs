// Смоук профилей браузера: создание через UI, изоляция кук между партициями,
// импорт из Netscape-файла даёт рабочие куки, удаление профиля закрывает его табы.
// Запуск: собрать приложение, поднять на 9223 с чистым userdata, затем
// SMOKE_CDP=http://localhost:9223 node tests/manual/smoke-browser-profiles.cjs
const { chromium } = require('playwright-core')
const http = require('node:http')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'

;(async () => {
  // Локальный сервер: /set?name=N&value=V ставит куку, / рендерит document.cookie.
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    if (url.pathname === '/set') {
      res.setHeader('Set-Cookie', `${url.searchParams.get('name')}=${url.searchParams.get('value')}; Path=/`)
      res.end('ok')
      return
    }
    res.end('<html><body><div id="cookies"></div><script>document.getElementById("cookies").textContent = document.cookie</script></body></html>')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const base = `http://localhost:${port}`

  const b = await chromium.connectOverCDP(CDP)
  let p = null
  for (const candidate of b.contexts()[0].pages()) {
    const isApp = await candidate.evaluate(() => typeof window.piwright === 'object' && window.piwright !== null).catch(() => false)
    if (isApp) { p = candidate; break }
  }
  if (p === null) throw new Error('app window not found among CDP targets')
  await p.waitForTimeout(1000)

  const log = (name, ok, extra = '') => console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`)
  // Табы браузера появляются как новые CDP-цели на существующем соединении —
  // второй connectOverCDP не нужен (close() роняет полученные с него page).
  const tabPages = () => b.contexts()[0].pages()

  // 1. Панель: флаг + открытие + закрытие старых табов
  await p.evaluate(() => window.piwright.setSettings({ browserEnabled: true }))
  await p.reload()
  await p.waitForTimeout(1500)
  if ((await p.locator('[data-testid="browser-panel"]').count()) === 0) {
    await p.evaluate(() => document.querySelector('[data-testid="browser-toggle"]').click())
    await p.waitForTimeout(500)
  }
  while ((await p.locator('[data-testid="browser-tab-close"]').count()) > 0) {
    await p.locator('[data-testid="browser-tab-close"]').first().click()
    await p.waitForTimeout(250)
  }
  log('panel open, no stale tabs', (await p.locator('[data-testid="browser-tab"]').count()) === 0)

  // 1b. Удалить профили прошлых прогонов (реестр переживает рестарт) + reload панели:
  // селектор читает стор, IPC-удаления мимо стора не подхватываются без перемонтирования.
  const profiles0 = await p.evaluate(() => window.piwright.browserProfilesList())
  let removedStale = false
  for (const profile of profiles0.profiles) {
    if (profile.id !== 'default') {
      await p.evaluate((id) => window.piwright.browserProfilesDelete(id), profile.id)
      removedStale = true
    }
  }
  if (removedStale) {
    await p.reload()
    await p.waitForTimeout(1500)
  }
  log('stale profiles removed', (await p.locator('[data-testid="browser-profile"] option').allTextContents()).join(',') === 'Default')

  // 2. Селектор профиля: только Default
  const selector = p.locator('[data-testid="browser-profile"]')
  log('profile selector present', (await selector.count()) === 1)
  log('only Default initially', (await selector.locator('option').allTextContents()).join(',') === 'Default')

  // 3. Создание профиля через попап управления
  await p.locator('[data-testid="browser-profiles-btn"]').click()
  await p.waitForSelector('[data-testid="browser-profiles"]', { timeout: 3000 })
  await p.fill('[data-testid="browser-profile-name"]', 'Work')
  await p.locator('[data-testid="browser-profile-create"]').click()
  await p.waitForFunction(() => document.querySelectorAll('[data-testid="browser-profile"] option').length === 2, null, { timeout: 5000 })
  log('profile created via UI popup', true)
  // id профиля берём из IPC (имя → id)
  const profiles1 = await p.evaluate(() => window.piwright.browserProfilesList())
  const work = profiles1.profiles.find((x) => x.name === 'Work')
  log('Work profile in registry', profiles1.ok && work !== undefined, JSON.stringify(profiles1.profiles))
  await p.locator('[data-testid="browser-profiles-btn"]').click()

  // 4. Селектор переключён на Work (создание выбирает новый профиль)
  log('selector switched to Work', (await selector.inputValue()) === work.id)

  // 5. Новый таб через «+» получает профиль Work
  await p.locator('[data-testid="browser-tab-add"]').click()
  await p.waitForFunction(() => document.querySelectorAll('[data-testid="browser-tab"]').length >= 1, null, { timeout: 5000 })
  const list1 = await p.evaluate(() => window.piwright.browserList())
  const workTab = list1.tabs.find((x) => x.profileId === work.id)
  log('new tab uses selected profile', workTab !== undefined, JSON.stringify(list1.tabs.map((x) => x.profileId)))

  // 6. Кука в профиле Work
  await p.fill('[data-testid="browser-url"]', `${base}/set?name=smoke&value=workval`)
  await p.press('[data-testid="browser-url"]', 'Enter')
  await p.waitForFunction(() => document.querySelector('[data-testid="browser-url"]')?.value.includes('/set'), null, { timeout: 10000 })
  await p.waitForTimeout(1200)
  let pages = tabPages()
  let workPage = pages.find((x) => x.url().startsWith(base))
  log('work tab page over CDP', workPage !== undefined)
  const cookieInWork = await workPage.evaluate(() => document.cookie)
  log('cookie set in Work profile', cookieInWork.includes('smoke=workval'), cookieInWork)

  // 7. Изоляция: таб Default не видит куку Work
  await selector.selectOption('default')
  await p.locator('[data-testid="browser-tab-add"]').click()
  await p.waitForFunction(() => document.querySelectorAll('[data-testid="browser-tab"]').length >= 2, null, { timeout: 5000 })
  await p.fill('[data-testid="browser-url"]', `${base}/`)
  await p.press('[data-testid="browser-url"]', 'Enter')
  await p.waitForTimeout(1500)
  pages = tabPages()
  const defaultPage = pages.filter((x) => x.url().startsWith(base)).find((x) => !x.url().includes('/set'))
  const cookieInDefault = defaultPage ? await defaultPage.evaluate(() => document.cookie) : '<no page>'
  log('Default profile isolated from Work', cookieInDefault === '', cookieInDefault)

  // 8. Импорт из Netscape-файла в профиль Work → кука живая
  const fs = require('node:fs')
  const path = require('node:path')
  const os = require('node:os')
  const file = path.join(os.tmpdir(), `piwright-smoke-cookies-${Date.now()}.txt`)
  fs.writeFileSync(file, `# Netscape HTTP Cookie File\nlocalhost\tFALSE\t/\tFALSE\t1893456000\tfilesmoke\tfileval\n`)
  const importRes = await p.evaluate((args) => window.piwright.browserImportFile(args.profileId, args.file), { profileId: work.id, file })
  log('import from file ok', importRes.ok && importRes.imported === 1 && importRes.skipped === 0, JSON.stringify(importRes))
  // Переключаемся на таб Work и перезагружаем — кука из файла должна подействовать
  await p.evaluate((id) => window.piwright.browserActivate(id), workTab.id)
  await p.evaluate((args) => window.piwright.browserNavigate(args.id, args.url), { id: workTab.id, url: `${base}/` })
  await p.waitForTimeout(1500)
  pages = tabPages()
  workPage = pages.find((x) => x.url() === `${base}/`)
  const cookieAfterImport = workPage ? await workPage.evaluate(() => document.cookie) : '<no page>'
  log(
    'imported cookie works alongside existing',
    cookieAfterImport.includes('filesmoke=fileval') && cookieAfterImport.includes('smoke=workval'),
    cookieAfterImport
  )
  fs.rmSync(file, { force: true })

  // 9. Удаление профиля: табы профиля закрываются, из реестра уходит
  const delRes = await p.evaluate((id) => window.piwright.browserProfilesDelete(id), work.id)
  await p.waitForTimeout(500)
  const list2 = await p.evaluate(() => window.piwright.browserList())
  const profiles2 = await p.evaluate(() => window.piwright.browserProfilesList())
  log(
    'profile deleted, its tabs closed',
    delRes.ok && list2.tabs.every((x) => x.profileId === 'default') && profiles2.profiles.length === 1,
    JSON.stringify({ tabs: list2.tabs.map((x) => x.profileId), profiles: profiles2.profiles })
  )
  // Селектор в сторе обновляет только in-app удаление (deleteProfile с refresh);
  // после IPC-удаления перематываем панель reload'ом.
  await p.reload()
  await p.waitForTimeout(1500)
  log('selector back to Default only', (await p.locator('[data-testid="browser-profile"] option').allTextContents()).join(',') === 'Default')

  // 10. Уборка: табы + панель
  while ((await p.locator('[data-testid="browser-tab-close"]').count()) > 0) {
    await p.locator('[data-testid="browser-tab-close"]').first().click()
    await p.waitForTimeout(250)
  }
  await p.evaluate(() => document.querySelector('[data-testid="browser-panel"] .git-head .icon').click())
  await p.waitForTimeout(300)

  server.close()
  await b.close()
  console.log('SMOKE DONE')
})().catch((e) => {
  console.error('SMOKE ERROR', e)
  process.exit(1)
})
