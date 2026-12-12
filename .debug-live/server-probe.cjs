const { chromium } = require('/opt/MultiPush/node_modules/playwright-core')
const fs = require('fs')
const t = () => new Date().toISOString().slice(11, 19)
const SEL = 'img.js_login_qrcode:visible, .js_login_qrcode img:visible, img[src*="scanloginqrcode"]:visible, img[src*="loginqrcode"]:visible, .login__type__container img[src*="qrcode"]:visible'
;(async () => {
  const browser = await chromium.launch({
    executablePath: '/opt/MultiPush/.browsers/chromium-1243/chrome-linux64/chrome',
    headless: true,
    chromiumSandbox: false,
    args: ['--disable-dev-shm-usage', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'],
  })
  const ctx = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 1100 } })
  const page = await ctx.newPage()
  page.on('response', async (r) => {
    const u = r.url()
    if (!/scanloginqrcode\?action=ask|bizlogin\?action=login/.test(u)) return
    let b = ''
    try { b = (await r.text()).slice(0, 200) } catch {}
    console.log(`${t()} RESP ${u.replace(/https:\/\/mp\.weixin\.qq\.com/, '')} :: ${b.replace(/\s+/g, ' ')}`)
  })
  page.on('framenavigated', (f) => { if (f === page.mainFrame()) console.log(`${t()} NAV ${f.url()}`) })
  page.on('crash', () => console.log(`${t()} PAGE CRASH`))
  await page.goto('https://mp.weixin.qq.com/', { waitUntil: 'commit', timeout: 30000 })
  const qr = page.locator(SEL).first()
  await qr.waitFor({ state: 'visible', timeout: 20000 })
  await page.waitForTimeout(1500)
  fs.writeFileSync('/tmp/mp-probe.png', await qr.screenshot({ type: 'png' }))
  console.log(`${t()} QR saved`)
  const deadline = Date.now() + 240000
  let last = ''
  while (Date.now() < deadline) {
    // Exactly what the production driver does on every poll tick.
    let text = ''
    try { text = (await page.content()).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ') } catch (e) { console.log(`${t()} content() threw: ${e.message.split('\n')[0]}`) }
    try { await qr.screenshot({ type: 'png' }) } catch (e) { console.log(`${t()} qr screenshot threw: ${e.message.split('\n')[0]}`) }
    try { await page.bringToFront() } catch {}
    const url = page.url()
    const state = /扫码成功/.test(text) ? 'scanned' : /token=\d+/.test(url) ? 'connected' : 'waiting'
    if (state !== last || /connected/.test(state)) { last = state; console.log(`${t()} poll state=${state} url=${url}`) }
    if (state === 'connected') break
    await page.waitForTimeout(2500)
  }
  console.log(`${t()} END url=${page.url()} cookies=${(await ctx.cookies('https://mp.weixin.qq.com')).map((c) => c.name).join(',')}`)
  await browser.close()
})().catch((e) => { console.error('FATAL', e); process.exit(1) })
