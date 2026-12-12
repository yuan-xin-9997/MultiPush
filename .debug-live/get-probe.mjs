import { chromium } from 'playwright-core'
const t = () => new Date().toISOString().slice(11, 19)
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
const ctx = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 1100 } })
const page = await ctx.newPage()
let phase = 'before'
page.on('response', async (r) => {
  const u = r.url()
  if (!/scanloginqrcode\?action=ask/.test(u)) return
  let b = ''
  try { b = await r.text() } catch {}
  console.log(`${t()} [${phase}] ASK ${b.replace(/\s+/g, ' ')}`)
})
const uuid = async () => (await ctx.cookies('https://mp.weixin.qq.com')).find((c) => c.name === 'uuid')?.value
const SEL = 'img.js_login_qrcode:visible, .js_login_qrcode img:visible, img[src*="scanloginqrcode"]:visible'
await page.goto('https://mp.weixin.qq.com/', { waitUntil: 'commit', timeout: 45000 })
const qr = page.locator(SEL).first()
await qr.waitFor({ state: 'visible', timeout: 30000 })
const src1 = await qr.getAttribute('src')
console.log(`${t()} ready uuid=${await uuid()} src=${src1}`)
await page.waitForTimeout(10_000)
phase = 'after'
const resp = await ctx.request.get('https://mp.weixin.qq.com/', { timeout: 15000 })
const html = await resp.text()
console.log(`${t()} HTTP GET / -> ${resp.status()} uuid=${await uuid()} isLoginPage=${/scanloginqrcode|js_login_qrcode/.test(html)}`)
await page.waitForTimeout(20_000)
const src2 = await qr.getAttribute('src').catch(() => 'gone')
console.log(`${t()} src after=${src2} changed=${src1 !== src2} text=${(await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 60)}`)
await browser.close()
