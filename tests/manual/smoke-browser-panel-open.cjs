/* Smoke E2E: browser env without tabs + agent opens the browser panel itself.
 * 1) new session -> env dump must contain PIWRIGHT_BROWSER_CDP + PIWRIGHT_BROWSER_PANEL (no tabs!)
 * 2) proxy must answer /json/version with zero tabs
 * 3) real prompt "call browser_open_panel" -> browser panel becomes visible in UI. */
const { chromium } = require('playwright-core')
const fs = require('node:fs')

const CDP = process.env.SMOKE_CDP ?? 'http://localhost:9223'
const PROJ = 'C:\\Users\\akostin\\AppData\\Local\\Temp\\piwright-smoke-project'
const DUMP = PROJ + '\\pi-env-dump.json'

async function main() {
  const browser = await chromium.connectOverCDP(CDP)
  const page = browser.contexts()[0].pages()[0]
  if (!page) throw new Error('no page')

  // 1. New session (browser feature on, ZERO tabs open)
  const sess = await page.evaluate(async (proj) => {
    const project = { id: 'p-smoke', dir: proj, name: 'piwright-smoke-project', kind: 'native' }
    return window.piwright.newSession(project)
  }, PROJ)
  console.log('newSession:', JSON.stringify(sess).slice(0, 120))
  const hostId = sess.hostId

  let dump = null
  for (let i = 0; i < 60; i++) {
    await page.waitForTimeout(1000)
    try { dump = fs.readFileSync(DUMP, 'utf8'); break } catch { /* spawn pending */ }
  }
  if (dump === null) throw new Error('env dump never appeared')
  const env = JSON.parse(dump)
  console.log('PIWRIGHT_BROWSER_CDP =', JSON.stringify(env['PIWRIGHT_BROWSER_CDP'] ?? null))
  console.log('PIWRIGHT_BROWSER_PANEL =', JSON.stringify(env['PIWRIGHT_BROWSER_PANEL'] ?? null))
  if (!env['PIWRIGHT_BROWSER_CDP']) throw new Error('FAIL: PIWRIGHT_BROWSER_CDP missing with zero tabs')
  if (env['PIWRIGHT_BROWSER_PANEL'] !== '1') throw new Error('FAIL: PIWRIGHT_BROWSER_PANEL missing')

  // 2. Proxy answers with zero tabs
  const endpoint = env['PIWRIGHT_BROWSER_CDP']
  if (!/^[^/]+:\d+\/[0-9a-f]{64}$/.test(endpoint)) throw new Error(`FAIL: CDP endpoint has no token: ${endpoint}`)
  const mcp = env['PLAYWRIGHT_MCP_CDP_ENDPOINT']
  if (mcp !== `http://${endpoint}`) throw new Error(`FAIL: PLAYWRIGHT_MCP_CDP_ENDPOINT=${mcp}`)
  const ver = await (await fetch(`http://${endpoint}/json/version`)).json()
  const list = await (await fetch(`http://${endpoint}/json/list`)).json()
  console.log('proxy version Browser =', ver.Browser, '| tabs =', list.length)
  if (list.length !== 0) throw new Error('FAIL: expected zero tabs')

  // 3. Panel visibility BEFORE agent action
  const openBefore = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="browser-panel"]')
    return el !== null
  })
  console.log('panel visible before =', openBefore)

  // 4. Real agent turn: call browser_open_panel
  fs.writeFileSync(DUMP + '.prompted', '1', 'utf8')
  await page.evaluate(async ([hostId]) => {
    await window.piwright.prompt(hostId, 'Call the browser_open_panel tool now. Do nothing else.', undefined, undefined)
  }, [hostId])

  // wait for panel to appear (agent turn may take ~30-60s)
  let openAfter = false
  for (let i = 0; i < 120; i++) {
    await page.waitForTimeout(1000)
    openAfter = await page.evaluate(() => document.querySelector('[data-testid="browser-panel"]') !== null)
    if (openAfter) break
  }
  console.log('panel visible after =', openAfter)
  if (!openAfter) throw new Error('FAIL: browser panel did not open after browser_open_panel tool call')

  console.log('SMOKE PASS')
  await browser.close()
}

main().catch((e) => { console.error('SMOKE FAIL:', e.message); process.exit(1) })
