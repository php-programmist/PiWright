const { chromium } = require('playwright-core')

const AUDIO_URL =
  'data:text/html,' +
  encodeURIComponent(
    '<title>audible</title><body><script>const c=new AudioContext();const o=c.createOscillator();const g=c.createGain();g.gain.value=0.05;o.connect(g);g.connect(c.destination);o.start();</script></body>'
  )

;(async () => {
  const b = await chromium.connectOverCDP('http://localhost:9223')
  const pages = b.contexts()[0].pages()
  let p = null
  for (const cand of pages) {
    try {
      const has = await cand.evaluate(() => typeof window.piwright !== 'undefined')
      if (has) {
        p = cand
        break
      }
    } catch {}
  }
  if (p === null) throw new Error('app page with window.piwright not found among ' + pages.length + ' pages')
  await p.waitForTimeout(1000)

  const log = (name, ok, extra = '') => console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`)
  const tabInfo = () => p.evaluate(() => window.piwright.browserList())
  const activeId = async () => {
    const tabs = await p.evaluate(() => Array.from(document.querySelectorAll('[data-testid="browser-tab"]'), (el) => el.getAttribute('data-tabid')))
    const activeIdx = await p.evaluate(() => {
      const els = Array.from(document.querySelectorAll('[data-testid="browser-tab"]'))
      return els.findIndex((el) => el.classList.contains('active'))
    })
    return tabs[activeIdx] ?? null
  }
  const goUrl = async (url) => {
    await p.fill('[data-testid="browser-url"]', url)
    await p.press('[data-testid="browser-url"]', 'Enter')
    await p.waitForFunction(
      (u) => {
        const el = document.querySelector('[data-testid="browser-url"]')
        return el instanceof HTMLInputElement && el.value === u
      },
      url,
      { timeout: 20000 }
    )
  }

  // Подготовка: флаг браузера + панель
  await p.evaluate(() => window.piwright.setSettings({ browserEnabled: true }))
  await p.reload()
  await p.waitForTimeout(1500)
  await p.evaluate(() => document.querySelector('[data-testid="browser-toggle"]').click())
  await p.waitForSelector('[data-testid="browser-panel"]', { timeout: 5000 })
  await p.locator('[data-testid="browser-tab-add"]').click()
  await p.waitForFunction(() => document.querySelectorAll('[data-testid="browser-tab"]').length === 1, null, { timeout: 8000 })
  log('panel + tab ready', true)

  // --- MUTE ---
  await goUrl(AUDIO_URL)
  let list = await tabInfo()
  const tabAId = await activeId()
  log('audio tab active, not muted', list.tabs.some((t) => t.id === tabAId && t.muted === false))
  const audible = await p
    .waitForFunction(
      async () => {
        const res = await window.piwright.browserList()
        return res.tabs.some((t) => t.audio === true)
      },
      null,
      { timeout: 10000 }
    )
    .then(() => true)
    .catch(() => false)
  log('audio-state-changed sets audible indicator', audible)
  log('mute button in tab bar', (await p.locator('[data-testid="browser-tab-mute"]').count()) === 1)
  await p.locator('[data-testid="browser-tab-mute"]').click()
  await p.waitForFunction(
    async () => {
      const res = await window.piwright.browserList()
      return res.tabs.some((t) => t.muted === true)
    },
    null,
    { timeout: 5000 }
  )
  log('mute click mutes tab', true)
  log('mute button shows muted style', await p.evaluate(() => document.querySelector('[data-testid="browser-tab-mute"]')?.classList.contains('muted') ?? false))
  await p.locator('[data-testid="browser-tab-mute"]').click()
  await p.waitForFunction(
    async () => {
      const res = await window.piwright.browserList()
      return res.tabs.every((t) => t.muted === false)
    },
    null,
    { timeout: 5000 }
  )
  log('second click unmutes', true)

  // --- ZOOM ---
  const zoom0 = await p.evaluate((id) => window.piwright.browserGetZoom(id), tabAId)
  log('zoom starts 0', zoom0.ok && zoom0.level === 0, JSON.stringify(zoom0))
  await p.locator('[data-testid="browser-zoom-btn"]').click()
  await p.waitForSelector('[data-testid="browser-zoom"]', { timeout: 5000 })
  const zoomItems = (await p.locator('[data-testid="browser-zoom-item"]').count())
  log('zoom popup with steps', zoomItems === 11, String(zoomItems))
  await p.locator('[data-testid="browser-zoom-item"]', { hasText: '161%' }).click()
  await p.waitForFunction(
    () => {
      const el = document.querySelector('[data-testid="browser-zoom-value"]')
      return el !== null && Math.abs(parseInt(el.textContent, 10) - 161) <= 1
    },
    null,
    { timeout: 5000 }
  )
  log('zoom popup sets 161%', true)
  const zoom1 = await p.evaluate((id) => window.piwright.browserGetZoom(id), tabAId)
  log('zoom level = ladder step 5 (161%)', zoom1.ok && zoom1.level === 5, JSON.stringify(zoom1))
  // Ctrl+= / Ctrl+0 — акселераторы меню приложения. Синтетические клавиши CDP в smoke-окне
  // (showInactive, вне мониторов) не проходят нативный accel-путь окна — проверяем тот же
  // сервисный вызов, который делает пункт меню, через IPC.
  const stepReset0 = await p.evaluate((id) => window.piwright.browserZoomStep(id, 'reset'), tabAId)
  log('menu zoom reset step', stepReset0.ok && stepReset0.level === 0, JSON.stringify(stepReset0))
  const stepIn = await p.evaluate((id) => window.piwright.browserZoomStep(id, 'in'), tabAId)
  log('menu zoom-in step (browserZoomStep in)', stepIn.ok && stepIn.level === 1, JSON.stringify(stepIn))
  const stepOut = await p.evaluate((id) => window.piwright.browserZoomStep(id, 'out'), tabAId)
  log('menu zoom-out step', stepOut.ok && stepOut.level === 0, JSON.stringify(stepOut))
  // per-origin persist: 161% на example.com, затем новый таб того же origin
  const stamp = Date.now()
  const zoomUrl = `https://example.com/?piwright-zoom-smoke=${stamp}`
  await goUrl(zoomUrl)
  await p.locator('[data-testid="browser-zoom-btn"]').click()
  await p.waitForSelector('[data-testid="browser-zoom"]', { timeout: 5000 })
  await p.locator('[data-testid="browser-zoom-item"]', { hasText: '161%' }).click()
  await p.waitForFunction(
    async () => {
      const res = await window.piwright.browserList()
      return res.tabs.some((t) => Math.abs((t.zoomLevel ?? 0) - 5) < 0.01)
    },
    null,
    { timeout: 5000 }
  )
  log('zoom 161% set on example.com', true)
  await p.locator('[data-testid="browser-tab-add"]').click()
  await p.waitForFunction(() => document.querySelectorAll('[data-testid="browser-tab"]').length === 2, null, { timeout: 8000 })
  await goUrl(`https://example.com/?piwright-zoom-smoke=${stamp + 1}`)
  await p.waitForFunction(
    () => {
      const el = document.querySelector('[data-testid="browser-zoom-value"]')
      return el !== null && Math.abs(parseInt(el.textContent, 10) - 161) <= 1
    },
    null,
    { timeout: 8000 }
  ).catch(() => null)
  const newTabId = await activeId()
  const zoomNewTabLevel = await p.evaluate((id) => window.piwright.browserList().then((res) => (res.ok ? res.tabs.find((t) => t.id === id)?.zoomLevel ?? null : null)), newTabId)
  log('new tab of same origin gets stored zoom', zoomNewTabLevel === 5, String(zoomNewTabLevel))
  // другой origin — зум не наследуется
  await goUrl('https://example.org/')
  await p.waitForTimeout(1000)
  const otherTabId = await activeId()
  const zoomOtherLevel = await p.evaluate((id) => window.piwright.browserList().then((res) => (res.ok ? res.tabs.find((t) => t.id === id)?.zoomLevel ?? null : null)), otherTabId)
  log('other origin keeps zoom 0', zoomOtherLevel === 0, String(zoomOtherLevel))

  // --- DEVTOOLS ---
  const devUrl = (tag) => 'data:text/html,' + encodeURIComponent(`<title>${tag}</title><body><h1>${tag} marker</h1><p>${tag} text</p></body>`)
  const devProbe = async () => {
    for (const cand of b.contexts()[0].pages()) {
      if (!cand.url().startsWith('devtools://')) continue
      const info = await cand
        .evaluate(() => {
          const collect = (root, acc, depth) => {
            if (depth > 12 || acc.length > 200) return acc
            for (const el of root.querySelectorAll('*')) {
              if (el.shadowRoot) collect(el.shadowRoot, acc, depth + 1)
              const text = (el.textContent || '').trim()
              if (text.includes('DTSMOKE_A') || text.includes('DTSMOKE_B') || text.includes('DTSMOKE_C')) acc.push(text.slice(0, 24))
              if (acc.length > 200) return acc
            }
            return acc
          }
          return { vw: innerWidth, vh: innerHeight, hits: Array.from(new Set(collect(document, [], 0))) }
        })
        .catch(() => null)
      if (info !== null) return info
    }
    return null
  }
  const devAreaSize = () =>
    p.evaluate(() => {
      const el = document.querySelector('[data-testid="browser-devtools-area"]')
      if (el === null) return null
      const r = el.getBoundingClientRect()
      return [Math.round(r.width), Math.round(r.height)]
    })
  const devInspects = async (tag, label) => {
    const probe = await devProbe()
    const size = await devAreaSize()
    const ok =
      probe !== null &&
      size !== null &&
      probe.hits.some((h) => h.includes(tag)) &&
      Math.abs(probe.vw - size[0]) <= 2 &&
      Math.abs(probe.vh - size[1]) <= 2
    log(label, ok, JSON.stringify({ probe, size }))
    return ok
  }
  await goUrl(devUrl('DTSMOKE_A'))
  await p.locator('[data-testid="browser-devtools-btn"]').click()
  await p.waitForSelector('[data-testid="browser-devtools-area"]', { timeout: 10000 })
  await p.waitForTimeout(7000)
  const devId = await activeId()
  list = await tabInfo()
  log('devtools opens docked area', list.tabs.find((t) => t.id === devId)?.devToolsOpen === true)
  await devInspects('DTSMOKE_A', 'devtools inspects active tab (A) at dock size')
  const devArea = await p.evaluate(() => {
    const el = document.querySelector('[data-testid="browser-devtools-area"]')
    if (el === null) return null
    const r = el.getBoundingClientRect()
    const body = document.querySelector('[data-testid="browser-area"]').getBoundingClientRect()
    return { devTop: Math.round(r.top), devH: Math.round(r.height), bodyBottom: Math.round(body.bottom), bodyH: Math.round(body.height) }
  })
  log('devtools docked below tab area', devArea !== null && devArea.devTop >= devArea.bodyBottom - 2 && devArea.devH >= 120 && devArea.bodyH > 100, JSON.stringify(devArea))
  // переключение таба — док остаётся и привязан к новому активному
  await p.locator('[data-testid="browser-tab-add"]').click()
  await p.waitForFunction(() => document.querySelectorAll('[data-testid="browser-tab"]').length === 3, null, { timeout: 8000 })
  const stillDocked = (await p.locator('[data-testid="browser-devtools-area"]').count()) === 1
  const newActive = await activeId()
  const newInfo = (await tabInfo()).tabs.find((t) => t.id === newActive)
  log('devtools follows active tab', stillDocked && newInfo?.devToolsOpen === true)
  await goUrl(devUrl('DTSMOKE_B'))
  await p.waitForTimeout(5000)
  await devInspects('DTSMOKE_B', 'devtools retargets to the switched tab (B)')
  // ресайз дока
  const before = await p.evaluate(() => document.querySelector('[data-testid="browser-devtools-area"]').getBoundingClientRect().height)
  const rz = await p.locator('[data-testid="browser-devtools-resizer"]').boundingBox()
  await p.mouse.move(rz.x + rz.width / 2, rz.y + 2)
  await p.mouse.down()
  await p.mouse.move(rz.x + rz.width / 2, rz.y - 100, { steps: 8 })
  await p.mouse.up()
  await p.waitForTimeout(600)
  const after = await p.evaluate(() => document.querySelector('[data-testid="browser-devtools-area"]').getBoundingClientRect().height)
  const s1 = await p.evaluate(() => window.piwright.getSettings())
  log(
    'devtools resizer grows dock + persists',
    after > before + 50 && s1.panels?.browser?.devToolsHeight === Math.round(after),
    JSON.stringify({ before: Math.round(before), after: Math.round(after), persisted: s1.panels?.browser?.devToolsHeight })
  )
  // персист открытого дока после reload (setSettings заменяет block целиком — шлём всю запись)
  const cur = await p.evaluate(() => window.piwright.getSettings())
  const browserEntry = { ...(cur.panels?.browser ?? {}), open: true, devTools: true }
  await p.evaluate((entry) => window.piwright.setSettings({ panels: { browser: entry } }), browserEntry)
  await p.reload()
  await p.waitForTimeout(2500)
  const dockedAfterReload = (await p.locator('[data-testid="browser-devtools-area"]').count()) === 1
  log('devtools dock restored after reload', dockedAfterReload)
  await goUrl(devUrl('DTSMOKE_C'))
  await p.waitForTimeout(6000)
  await devInspects('DTSMOKE_C', 'devtools after reload inspects the active tab (C)')
  // toggle закрывает
  await p.locator('[data-testid="browser-devtools-btn"]').click()
  await p.waitForSelector('[data-testid="browser-devtools-area"]', { state: 'detached', timeout: 10000 })
  const s3 = await p.evaluate(() => window.piwright.getSettings())
  log('devtools closes and persists closed', s3.panels?.browser?.devTools === false)
  // Ctrl+Shift+I — пункт меню View. Синтетические клавиши CDP в smoke-окне не проходят
  // нативный accel-путь — проверяем сервисный вызов toggle, который делает пункт меню.
  const dtId = await activeId()
  const dtOpen = await p.evaluate((id) => window.piwright.browserDevToolsToggle(id), dtId)
  const openedByToggle = dtOpen.ok && (await p.locator('[data-testid="browser-devtools-area"]').count()) === 1
  log('devtools toggle (menu action) opens dock', openedByToggle)
  await p.waitForTimeout(7000)
  await devInspects('DTSMOKE_C', 'devtools reopen on the same tab inspects it (C)')
  await p.locator('[data-testid="browser-devtools-btn"]').click()
  await p.waitForSelector('[data-testid="browser-devtools-area"]', { state: 'detached', timeout: 10000 })

  // переполнение
  const overflow = await p.evaluate(() => {
    const doc = document.documentElement
    const panel = document.querySelector('[data-testid="browser-panel"]')
    return { doc: doc.scrollWidth - doc.clientWidth, panel: panel === null ? 0 : panel.scrollWidth - panel.clientWidth }
  })
  log('no horizontal overflow', overflow.doc <= 1 && overflow.panel <= 1, JSON.stringify(overflow))

  await p.screenshot({ path: 'var-smoke-browser-mute-zoom-devtools.png' })

  // Уборка
  await p.evaluate(() => window.piwright.setSettings({ browserEnabled: false, panels: { browser: { open: false, devTools: false } } }))
  await b.close()
})().catch((e) => {
  console.error(e.message)
  process.exit(1)
})
