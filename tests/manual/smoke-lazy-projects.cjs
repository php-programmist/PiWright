/* Smoke: kanban c-4412fc03 — lazy project loading on startup.
   Phases:
   seed   — node smoke-lazy-projects.cjs seed <user-data-dir>  (2 native projects, lastProjectKey = A)
   setup  — app running on fresh userdata: create a session in each project, collapse both,
            stay on project A, quit the app afterwards (harness kills the process).
   verify — app restarted on the same userdata: only project A's session is restored+started,
            project B's history is loaded on expand, B's session starts on first switch.
   SMOKE_CDP=http://localhost:9223 */
const fs = require('node:fs')
const path = require('node:path')
const { chromium } = require('playwright-core')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'
const DIR_A = 'D:\\tmp\\piwright-smoke-lazy-a'
const DIR_B = 'D:\\tmp\\piwright-smoke-lazy-b'
const KEY_A = 'native\u0000D:/tmp/piwright-smoke-lazy-a'

function seed(ud) {
  fs.mkdirSync(ud, { recursive: true })
  for (const dir of [DIR_A, DIR_B]) fs.mkdirSync(dir, { recursive: true })
  const settings = {
    language: 'en',
    projects: [
      { kind: 'native', dir: DIR_A, name: 'lazy-a' },
      { kind: 'native', dir: DIR_B, name: 'lazy-b' }
    ],
    lastProjectKey: KEY_A
  }
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify(settings, null, 2), 'utf8')
  console.log('SEEDED', path.join(ud, 'settings.json'))
}

async function waitUntil(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = await fn()
    if (last) return last
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error('timeout: ' + label + ' — last: ' + JSON.stringify(last))
}

async function main() {
  const phase = process.env.SMOKE_PHASE || process.argv[2] || 'setup'
  if (phase === 'seed') return seed(process.argv[3])
  const browser = await chromium.connectOverCDP(CDP)
  const page = browser.contexts()[0].pages()[0]
  try {
    await page.waitForSelector('.project', { timeout: 30000 })
    const projectCount = await page.locator('.project').count()
    if (projectCount !== 2) throw new Error('expected 2 seeded projects, got ' + projectCount)
    const projects = await page.evaluate(async () => (await window.piwright.getSettings()).projects)

    if (phase === 'setup') {
      // Раскрыть оба проекта, создать сессию в каждом, отправить короткий промпт (pi пишет
      // файл сессии только после первого сообщения — иначе история пуста), дождаться ready.
      const expands = page.locator('.project .expand')
      await expands.nth(0).click()
      await expands.nth(1).click()
      for (const project of projects) {
        const hostId = await page.evaluate(async (p) => {
          const created = await window.piwright.newSession(p)
          return created.hostId
        }, project)
        await waitUntil(async () => {
          const row = (await page.evaluate(async () => (await window.piwright.listSessions()).active)).find((r) => r.hostId === hostId)
          return row !== undefined
        }, 120000, 'session row appeared')
        await page.evaluate(async ([id]) => { await window.piwright.prompt(id, 'Reply with OK.') }, [hostId])
        await waitUntil(async () => {
          const row = (await page.evaluate(async () => (await window.piwright.listSessions()).active)).find((r) => r.hostId === hostId)
          return row !== undefined && row.state === 'ready' && row.sessionId !== null
        }, 180000, 'session turn done')
      }

      // Свернуть оба проекта (expandedProjects = {}), остаться на проекте A.
      await expands.nth(0).click()
      await expands.nth(1).click()
      await page.locator('.project-name').nth(0).click()
      await waitUntil(async () => (await page.evaluate(async () => (await window.piwright.getSettings()).lastProjectKey)) === KEY_A, 10000, 'lastProjectKey = A')
      console.log('SETUP OK')
      return
    }

    if (phase === 'verify') {
      // Ядро фичи: при старте поднимается только сессия последнего активного проекта (A).
      const restored = await waitUntil(async () => {
        const snap = await page.evaluate(async () => (await window.piwright.listSessions()).active)
        return snap.length === 1 && String(snap[0].project.dir).includes('lazy-a') ? snap : null
      }, 90000, 'only project A session restored')
      console.log('restored only A:', restored[0].title)

      // Отложенные вкладки не потеряны из настроек.
      const openTabs = await page.evaluate(async () => (await window.piwright.getSettings()).openSessionTabs)
      if (openTabs.length !== 2) throw new Error('openSessionTabs lost deferred tab: ' + JSON.stringify(openTabs))

      // Раскрытие B подтягивает историю (созданная в setup сессия B видна в History).
      // Клик — через evaluate с ретраем: обычный клик может попасть в ре-рендер панели.
      await waitUntil(async () => {
        await page.evaluate(() => {
          const el = document.querySelectorAll('.project .expand')[1]
          if (el instanceof HTMLElement) el.click()
        })
        await page.waitForSelector('.project-children', { timeout: 3000 }).catch(() => null)
        return (await page.locator('.project-children').count()) > 0
      }, 30000, 'project B expanded')
      await waitUntil(async () => (await page.locator('.history-item').count()) >= 1, 30000, 'project B history loaded on expand')

      // Первое переключение на B: отложенная сессия поднимается.
      await page.evaluate(() => {
        const el = document.querySelectorAll('.project-name')[1]
        if (el instanceof HTMLElement) el.click()
      })
      await waitUntil(async () => (await page.evaluate(async () => (await window.piwright.listSessions()).active.length)) === 2, 120000, 'deferred session B started on switch')
      await page.waitForSelector('.session-row', { timeout: 30000 })
      console.log('SMOKE OK')
      return
    }

    throw new Error('unknown SMOKE_PHASE: ' + phase)
  } finally {
    await browser.close()
  }
}

main().catch((err) => {
  console.error('SMOKE FAIL:', err.message)
  process.exit(1)
})
