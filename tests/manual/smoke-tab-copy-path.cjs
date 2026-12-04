/* Smoke: file-tab context menu copies absolute and project-relative path.
 * Expects a smoke/dev instance on SMOKE_CDP (default http://localhost:9223). */
const { chromium } = require('playwright-core')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'
const PROJECT_DIR = 'D:\\Projects\\piwright'
const KEY = 'native\u0000D:/Projects/piwright'

function check(name, cond, detail = '') {
  if (cond) console.log(`PASS ${name}`)
  else {
    console.log(`FAIL ${name} ${detail}`)
    process.exitCode = 1
  }
}

async function main() {
  const browser = await chromium.connectOverCDP(CDP)
  const page = browser.contexts()[0]?.pages().find((p) => !p.url().startsWith('devtools://'))
  if (!page) throw new Error('no page over CDP')
  await page.waitForSelector('.tab-bar, .projects-panel, .right-bar', { timeout: 30000 })

  await page.evaluate(
    async ({ dir, key }) => {
      const s = await window.piwright.getSettings()
      const projects = s.projects ?? []
      const has = projects.some((p) => p.kind === 'native' && p.dir.replace(/\\/g, '/').replace(/\/+$/, '') === 'D:/Projects/piwright')
      await window.piwright.setSettings({
        projects: has ? projects : [...projects, { kind: 'native', dir }],
        lastProjectKey: key,
        projectTabs: {
          ...(s.projectTabs ?? {}),
          [key]: {
            tabs: [
              { kind: 'file', path: 'package.json' },
              { kind: 'mcp' }
            ],
            activeIndex: 0
          }
        }
      })
    },
    { dir: PROJECT_DIR, key: KEY }
  )
  await page.reload()
  await page.waitForSelector('.tab.file', { timeout: 30000 })

  await page.evaluate(() => {
    window.__copied = []
    const clip = navigator.clipboard
    const orig = clip.writeText.bind(clip)
    clip.writeText = async (text) => {
      window.__copied.push(text)
      try {
        await orig(text)
      } catch {
        /* smoke window may deny the real clipboard; the hook is the assertion */
      }
    }
  })

  const openMenu = async (selector) => {
    await page.evaluate((sel) => {
      const tab = document.querySelector(sel)
      if (!tab) throw new Error(`missing ${sel}`)
      tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }))
    }, selector)
    await page.waitForSelector('.tab-menu', { timeout: 3000 })
  }

  await openMenu('.tab.file')
  const fileMenu = await page.evaluate(() => {
    const menu = document.querySelector('.tab-menu')
    const menuBox = menu.getBoundingClientRect()
    const items = [...menu.querySelectorAll('.tab-menu-item')].map((b) => {
      const box = b.getBoundingClientRect()
      return {
        text: b.textContent?.trim() ?? '',
        overflow: b.scrollWidth > b.clientWidth + 1 || box.right > menuBox.right + 1 || box.bottom > menuBox.bottom + 1
      }
    })
    return { items, menuOverflow: menu.scrollWidth > menu.clientWidth + 1 }
  })
  const labels = fileMenu.items.map((i) => i.text)
  console.log('file menu:', labels.join(' | '))
  const copyPath = labels.find((t) => t === 'Copy path' || t === 'Копировать путь')
  const copyRel = labels.find((t) => t === 'Copy relative path' || t === 'Копировать относительный путь')
  check('file tab has Copy path', copyPath !== undefined, labels.join('|'))
  check('file tab has Copy relative path', copyRel !== undefined, labels.join('|'))
  check('copy items sit above Close', labels.indexOf(copyPath) >= 0 && labels.indexOf(copyPath) < labels.indexOf(labels.find((t) => t === 'Close' || t === 'Закрыть') ?? ''), labels.join('|'))
  check('menu text fits', fileMenu.items.every((i) => !i.overflow) && !fileMenu.menuOverflow, JSON.stringify(fileMenu))

  await page.evaluate((label) => {
    const btn = [...document.querySelectorAll('.tab-menu .tab-menu-item')].find((b) => b.textContent?.trim() === label)
    btn?.click()
  }, copyPath)
  await page.waitForFunction(() => window.__copied.length >= 1, null, { timeout: 3000 })
  const absolute = await page.evaluate(() => window.__copied[0])
  check('absolute path copied', absolute === 'D:\\Projects\\piwright\\package.json', absolute)

  await openMenu('.tab.file')
  await page.evaluate((label) => {
    const btn = [...document.querySelectorAll('.tab-menu .tab-menu-item')].find((b) => b.textContent?.trim() === label)
    btn?.click()
  }, copyRel)
  await page.waitForFunction(() => window.__copied.length >= 2, null, { timeout: 3000 })
  const relative = await page.evaluate(() => window.__copied[1])
  check('relative path copied', relative === 'package.json', relative)

  await openMenu('.tab.mcp')
  const mcpLabels = await page.evaluate(() =>
    [...document.querySelectorAll('.tab-menu .tab-menu-item')].map((b) => b.textContent?.trim() ?? '')
  )
  console.log('mcp menu:', mcpLabels.join(' | '))
  check(
    'tab without path has no copy items',
    !mcpLabels.some((t) => t === 'Copy path' || t === 'Копировать путь' || t === 'Copy relative path' || t === 'Копировать относительный путь'),
    mcpLabels.join('|')
  )

  if (process.exitCode === 1) {
    console.log('SMOKE-FAIL')
    process.exit(1)
  }
  console.log('SMOKE-OK')
  process.exit(0)
}

main().catch((err) => {
  console.log('SMOKE-FAIL:', err.message)
  process.exit(1)
})
