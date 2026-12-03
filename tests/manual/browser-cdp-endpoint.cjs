/** `localhost:port/<token>` from the running app window. Proxy must already be up. */
async function browserCdpEndpoint(page) {
  let endpoint = null
  for (let i = 0; i < 20; i++) {
    endpoint = await page.evaluate(() => window.piwright.browserCdpEndpoint()).catch(() => null)
    if (typeof endpoint === 'string' && /^[^/]+:\d+\/[0-9a-f]{64}$/.test(endpoint)) return endpoint
    if (typeof page.waitForTimeout === 'function') await page.waitForTimeout(250)
    else await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`browser CDP endpoint missing: ${JSON.stringify(endpoint)}`)
}

module.exports = { browserCdpEndpoint }
