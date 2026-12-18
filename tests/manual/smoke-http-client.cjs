/* Смоук HTTP-клиента: .http файл в редакторе (подсветка/тулбар), запуск запроса против
 * локального сервера, ответ под редактором, тесты обработчика, Run All, история,
 * импорт cURL, селектор окружений. Проект — временный каталог, сервер — внутри скрипта. */
const { chromium } = require('playwright-core')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const PASS = []
const FAIL = []

function check(name, cond, detail) {
  if (cond) {
    PASS.push(name)
    console.log('PASS:', name)
  } else {
    FAIL.push(name)
    console.log('FAIL:', name, detail ?? '')
  }
}

async function main() {
  const browser = await chromium.connectOverCDP('http://localhost:9223')
  const page = await browser.contexts()[0].pages()[0]
  const log = (...a) => console.log(...a)

  // Локальный сервер: /echo возвращает JSON c body, /ping эхоит заголовок x-token.
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c.toString('utf8')))
    req.on('end', () => {
      if (req.url === '/echo') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, body }))
        return
      }
      if (req.url === '/ping') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ pong: true, token: req.headers['x-token'] ?? null }))
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  log('test server port:', port)

  // Временный проект с .http файлом и окружением
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'piwright-http-smoke-'))
  const httpContent = [
    '### echo request',
    `POST http://127.0.0.1:${port}/echo`,
    'Content-Type: application/json',
    '',
    '{"name": "{{name}}"}',
    '',
    '> {%',
    'client.global.set("token", "tok-42");',
    'client.test("status ok", () => client.assert(response.status === 200));',
    '%}',
    '',
    '### ping with token',
    `GET http://127.0.0.1:${port}/ping`,
    'X-Token: {{token}}'
  ].join('\n')
  fs.writeFileSync(path.join(dir, 'api.http'), httpContent)
  fs.writeFileSync(path.join(dir, 'http-client.env.json'), JSON.stringify({ dev: { name: 'smoke-name' } }))
  fs.writeFileSync(path.join(dir, 'bad.http'), 'GET http://127.0.0.1:1/nope')

  // Subdir-кейс: env рядом с файлом в подкаталоге (PHPStorm «For File»)
  fs.mkdirSync(path.join(dir, 'sub'))
  fs.writeFileSync(path.join(dir, 'sub', 'http-client.env.json'), JSON.stringify({ dev: { name: 'sub-name' } }))
  fs.writeFileSync(
    path.join(dir, 'sub', 'inner.http'),
    ['### inner echo', `POST http://127.0.0.1:${port}/echo`, 'Content-Type: application/json', '', '{"name": "{{name}}"}'].join('\n')
  )
  const project = { kind: 'native', dir }

  // Бутстрап: проект в настройках + сессия
  await page.waitForSelector('.right-bar', { timeout: 30000 })
  await page.evaluate(async (proj) => {
    const s = await window.piwright.getSettings()
    if (!(s.projects ?? []).some((p) => p.dir === proj.dir)) {
      await window.piwright.setSettings({ projects: [...(s.projects ?? []), proj] })
    }
  }, project)
  await page.reload()
  await page.waitForSelector('.right-bar', { timeout: 30000 })
  await page.waitForTimeout(1200)

  // Закрыть все вкладки (восстановленные сессии мешают)
  const closeTabs = await page.evaluate(() => {
    let closed = 0
    for (const btn of document.querySelectorAll('.tab .tab-close')) {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      closed++
    }
    return closed
  })
  log('closed tabs:', closeTabs)
  await page.waitForTimeout(800)

  // Развернуть панель сессий, если свёрнута
  if ((await page.locator('aside.sessions-panel').count()) === 0) {
    await page.locator('.left-bar button[title="Projects"], .left-bar button[title="Проекты"]').click()
    await page.waitForTimeout(800)
  }

  // Новая сессия у временного проекта
  const dirName = path.basename(dir)
  const projectRow = page.locator('.project-row', { hasText: dirName }).first()
  await projectRow.waitFor({ timeout: 30000 })
  const plus = projectRow.locator('button[title="Новая сессия"], button[title="New session"]').first()
  await plus.click()
  await page.waitForSelector('.session-row.current', { timeout: 90000 })
  await page.waitForTimeout(2000)
  log('session created for', dirName)

  // Открыть панель Files и кликнуть api.http
  const filesBtn = page.locator('button[title="Files"], button[title="Файлы"]').first()
  if ((await page.locator('.files-panel').count()) === 0) await filesBtn.click()
  await page.waitForSelector('.files-body .tree-row', { timeout: 20000 })
  const httpRow = page.locator('.files-body .tree-row', { hasText: 'api.http' }).first()
  await httpRow.click()
  await page.waitForSelector('.http-view', { timeout: 10000 })
  await page.waitForTimeout(1500)
  check('http view opened', true)

  // Подсветка: Monaco отрисовал строки с токенами (keyword метода)
  const hasTokens = await page.evaluate(() => {
    const spans = [...document.querySelectorAll('.http-view .view-lines span')]
    return spans.some((s) => s.className.includes('mtk')) && spans.length > 10
  })
  check('syntax highlighting rendered', hasTokens)

  // CodeLens «Run» над запросом
  await page.waitForTimeout(800)
  const lenses = await page.evaluate(() => document.querySelectorAll('.http-view .codelens-decoration').length)
  check('codelens present', lenses >= 1, String(lenses))

  // Селектор окружений содержит dev
  const envOptions = await page.evaluate(() =>
    [...document.querySelectorAll('.http-env-select option')].map((o) => o.textContent)
  )
  check('env select has dev', envOptions.includes('dev'), JSON.stringify(envOptions))

  // Выбрать окружение dev (дефолт — No Environment, как в PHPStorm)
  await page.selectOption('.http-env-select', 'dev')
  await page.waitForTimeout(300)

  // Запуск первого запроса (Run)
  await page.locator('.http-toolbar button', { hasText: 'Run' }).first().click()
  await page.waitForSelector('.http-response .http-status-2xx', { timeout: 15000 })
  await page.waitForTimeout(500)
  const bodyText = await page.locator('.http-response .http-body').textContent()
  check('response 200 shown', true)
  check('env variable resolved in body', bodyText.includes('smoke-name'), bodyText.slice(0, 120))

  // Тесты обработчика
  await page.locator('.http-response-tabs button', { hasText: /Tests|Тесты/ }).click()
  await page.waitForTimeout(300)
  const testLine = await page.locator('.http-test-pass').first().textContent()
  check('handler test passed', testLine.includes('status ok'), testLine)

  // Обратно на Body перед Run All
  await page.locator('.http-response-tabs button', { hasText: /Body|Тело/ }).click()
  await page.waitForTimeout(300)

  // Run All — второй запрос уходит с глобальной переменной
  await page.locator('.http-toolbar button', { hasText: /Run All|Выполнить все/ }).click()
  await page.waitForFunction(() => document.querySelectorAll('.http-history-menu').length === 0, null, { timeout: 2000 }).catch(() => {})
  await page.waitForTimeout(2500)
  const lastBody = await page.locator('.http-response .http-body').textContent()
  check('run all executed second request', lastBody.includes('tok-42'), lastBody.slice(0, 160))

  // История: 3 записи (Run + Run All × 2; меню рендерится до загрузки — ждём поллингом)
  await page.locator('.http-history-wrap button').first().click()
  await page.waitForFunction(
    () => document.querySelectorAll('.http-history-menu > button:not(.http-history-clear)').length >= 3,
    null,
    { timeout: 5000 }
  )
  const historyCount = await page.locator('.http-history-menu > button:not(.http-history-clear)').count()
  check('history has 3 entries', historyCount === 3, String(historyCount))
  await page.keyboard.press('Escape')
  await page.locator('.http-view .http-editor').click()
  await page.waitForTimeout(300)

  // Импорт cURL
  await page.evaluate(() => navigator.clipboard.writeText('curl -X POST http://example.com/from-curl -H "A: b" -d x=1'))
  await page.locator('.http-toolbar button', { hasText: /Import cURL|Импорт cURL/ }).click()
  await page.waitForTimeout(1200)
  const saved = await page.evaluate(async (proj) => {
    const r = await window.piwright.filesRead(proj, 'api.http')
    return r.ok ? r.content : ''
  }, project)
  check('curl imported into file', saved.includes('### Imported cURL') && saved.includes('POST http://example.com/from-curl'), saved.slice(-200))

  // Ошибка запуска недоступного сервера видна пользователю (bad.http создан на этапе сиддинга)
  const badRow = page.locator('.files-body .tree-row', { hasText: 'bad.http' }).first()
  await badRow.click()
  await page.waitForSelector('.http-view', { timeout: 10000 })
  await page.waitForTimeout(1000)
  await page.locator('.http-toolbar button', { hasText: 'Run' }).first().click()
  await page.waitForSelector('.files-error', { timeout: 15000 })
  check('connection error surfaced', true)

  // Лейаут: нет горизонтального переполнения
  const layout = await page.evaluate(() => {
    const toolbar = document.querySelector('.http-toolbar')
    const response = document.querySelector('.http-response')
    const view = document.querySelector('.http-view')
    const overflow = (el) => (el ? el.scrollWidth - el.clientWidth : -1)
    return { toolbar: overflow(toolbar), response: overflow(response), view: overflow(view) }
  })
  check('no horizontal overflow', layout.toolbar <= 1 && layout.response <= 1 && layout.view <= 1, JSON.stringify(layout))

  // Subdir: inner.http видит env из своего каталога
  const subRow = page.locator('.files-body .tree-row', { hasText: 'sub' }).first()
  await subRow.click()
  await page.waitForSelector('.files-body .tree-row:has-text("inner.http")', { timeout: 10000 })
  const innerRow = page.locator('.files-body .tree-row', { hasText: 'inner.http' }).first()
  await innerRow.click()
  await page.waitForSelector('.http-view', { timeout: 10000 })
  await page.waitForTimeout(1200)
  const innerEnvs = await page.evaluate(() => [...document.querySelectorAll('.http-env-select option')].map((o) => o.textContent))
  check('subdir file sees its env', innerEnvs.includes('dev'), JSON.stringify(innerEnvs))
  await page.selectOption('.http-env-select', 'dev')
  await page.locator('.http-toolbar button', { hasText: 'Run' }).first().click()
  await page.waitForSelector('.http-response .http-body', { timeout: 15000 })
  await page.waitForTimeout(500)
  const innerBody = await page.locator('.http-response .http-body').textContent()
  check('subdir env variable resolved', innerBody.includes('sub-name'), innerBody.slice(0, 120))

  // Скриншот чистого состояния: обратно на api.http
  const apiRow = page.locator('.files-body .tree-row', { hasText: 'api.http' }).first()
  await apiRow.click()
  await page.waitForTimeout(1200)
  await page.screenshot({ path: 'tests/manual/http-client-smoke.png' })

  server.close()
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    // Каталог может быть занят вотчером работающего приложения — temp очистится сам.
  }
  console.log(`SMOKE ${FAIL.length === 0 ? 'OK' : 'FAILED'}: ${PASS.length} passed, ${FAIL.length} failed`)
  process.exit(FAIL.length === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error('SMOKE ERROR:', err)
  process.exit(1)
})
