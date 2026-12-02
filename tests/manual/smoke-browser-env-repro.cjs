/* Smoke: browser env injection into a new session.
 * 1) create browser tab (proxy starts) 2) create session (pi spawns with env-dump extension)
 * 3) report proxy port + env dump contents. */
const { chromium } = require('playwright-core')

const CDP = process.env.SMOKE_CDP ?? 'http://localhost:9223'
const PROJ = 'C:\\Users\\akostin\\AppData\\Local\\Temp\\piwright-smoke-project'
const DUMP = PROJ + '\\pi-env-dump.json'
const fs = require('node:fs')

async function main() {
  const browser = await chromium.connectOverCDP(CDP)
  const page = browser.contexts()[0].pages()[0]
  if (!page) throw new Error('no page')

  // 1. Browser tab via main-side API
  const created = await page.evaluate(async () => {
    const res = await window.piwright.browserCreate('https://example.com/')
    return res
  })
  console.log('browserCreate:', JSON.stringify(created).slice(0, 200))

  // wait for proxy to spin up (tab event -> sync -> start)
  await page.waitForTimeout(1500)

  // 2. New session
  const sess = await page.evaluate(async (proj) => {
    const project = { id: 'p-smoke', dir: proj, name: 'piwright-smoke-project', kind: 'native' }
    const res = await window.piwright.newSession(project)
    return res
  }, PROJ)
  console.log('newSession:', JSON.stringify(sess).slice(0, 300))

  // 3. Wait for pi spawn + extension load -> env dump file
  let dump = null
  for (let i = 0; i < 60; i++) {
    await page.waitForTimeout(1000)
    try {
      dump = fs.readFileSync(DUMP, 'utf8')
      break
    } catch { /* not yet */ }
  }
  if (dump === null) {
    console.log('RESULT: env dump file NEVER appeared — pi did not spawn or extension did not load')
  } else {
    const env = JSON.parse(dump)
    const keys = Object.keys(env).filter((k) => k.startsWith('PIWRIGHT') || k.startsWith('PLAYWRIGHT'))
    console.log('RESULT piwright/playwright env keys in pi process:', JSON.stringify(keys))
    console.log('PIWRIGHT_BROWSER_CDP =', JSON.stringify(env['PIWRIGHT_BROWSER_CDP'] ?? null))
    console.log('PLAYWRIGHT_MCP_CDP_ENDPOINT =', JSON.stringify(env['PLAYWRIGHT_MCP_CDP_ENDPOINT'] ?? null))
  }

  // 4. Check user-scope mcp.json got the managed entry (proves main-side endpoint != null)
  const mcpPath = process.env.USERPROFILE + '\\.pi\\agent\\mcp.json'
  try {
    const mcp = JSON.parse(fs.readFileSync(mcpPath, 'utf8'))
    console.log('mcp.json piwright-browser entry:', JSON.stringify(mcp['mcpServers']?.['piwright-browser'] ?? null))
  } catch (e) {
    console.log('mcp.json read failed:', e.message)
  }

  await browser.close()
}

main().catch((e) => { console.error('SMOKE FAIL:', e); process.exit(1) })
