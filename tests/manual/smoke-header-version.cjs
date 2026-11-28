/* Smoke: версия приложения в шапке (справа), оффер обновления и попап не обрезаны. */
const { chromium } = require('playwright-core')

const CDP = process.env.SMOKE_CDP || 'http://localhost:9223'

async function main() {
  const browser = await chromium.connectOverCDP(CDP)
  const page = browser.contexts()[0].pages()[0]
  await page.waitForSelector('.app-header', { timeout: 30000 })

  const version = page.locator('.app-header .app-version')
  await version.waitFor({ timeout: 10000 })
  const vText = (await version.textContent()).trim()
  console.log('version text:', vText)
  if (!/^v\d/.test(vText)) throw new Error('version text unexpected: ' + vText)

  const vb = await version.boundingBox()
  const hb = await page.locator('.app-header').boundingBox()
  console.log('version box:', JSON.stringify(vb), 'header box:', JSON.stringify(hb))
  if (vb.x + vb.width > hb.x + hb.width + 1) throw new Error('version overflows header right edge')
  if (vb.y < hb.y || vb.y + vb.height > hb.y + hb.height + 1) throw new Error('version vertically outside header')

  // Оффер обновления: подставляем фейковый availableVersion через стор нельзя —
  // проверяем позиционирование попапа «обновлено» через DOM-инъекцию классов нельзя.
  // Вместо этого проверяем, что попап/оффер отсутствуют в футере панели проектов.
  const footVersion = await page.locator('.panel-foot .app-version').count()
  if (footVersion !== 0) throw new Error('version still rendered in sessions panel footer')
  const footOffer = await page.locator('.panel-foot .update-offer').count()
  if (footOffer !== 0) throw new Error('update-offer still rendered in sessions panel footer')

  // Клик по версии открывает changelog-модалку
  await version.click()
  await page.waitForSelector('.changelog-modal, [class*="changelog"]', { timeout: 5000 })
  console.log('changelog modal opened: ok')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)

  // Инъекция оффера обновления и попапа: проверяем, что ничего не обрезано.
  await page.evaluate(() => {
    const header = document.querySelector('.app-header')
    const offer = document.createElement('div')
    offer.className = 'update-offer'
    offer.innerHTML = '<span class="update-offer-text">Доступно обновление до версии 99.0.0</span><div class="update-offer-buttons"><button class="update-offer-install">Скачать</button><button class="update-offer-dismiss">Не предлагать эту версию</button></div>'
    const popup = document.createElement('div')
    popup.className = 'update-popup'
    popup.innerHTML = '<div class="update-popup-text"><b>PiWright обновлён до 99.0.0</b><span>Нажмите на версию, чтобы посмотреть историю изменений</span></div><button class="update-popup-close">×</button>'
    header.insertBefore(offer, header.querySelector('.app-version'))
    header.appendChild(popup)
  })
  await page.waitForTimeout(300)

  const check = await page.evaluate(() => {
    const out = []
    for (const sel of ['.update-offer', '.update-popup']) {
      const el = document.querySelector(sel)
      if (!el) { out.push(sel + ': missing'); continue }
      const r = el.getBoundingClientRect()
      const clippedX = r.right > window.innerWidth || r.left < 0
      const clippedY = r.bottom > window.innerHeight || r.top < 0
      out.push(`${sel}: rect=${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.right)},${Math.round(r.bottom)} clippedX=${clippedX} clippedY=${clippedY}`)
    }
    return out
  })
  console.log(check.join('\n'))
  for (const line of check) if (/clippedX=true|clippedY=true|missing/.test(line)) throw new Error(line)

  await page.evaluate(() => {
    document.querySelector('.update-offer')?.remove()
    document.querySelector('.update-popup')?.remove()
  })

  await browser.close()
  console.log('SMOKE OK')
}

main().catch((e) => { console.error('SMOKE FAIL:', e.message); process.exit(1) })
