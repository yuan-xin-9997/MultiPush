import { chromium } from 'playwright-core'
import { writeFileSync } from 'node:fs'
const OUT = '.debug-live'
const t = () => new Date().toISOString().slice(11, 19)
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'] })
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1100 }, locale: 'zh-CN' })
const page = await ctx.newPage()
page.on('response', async (r) => {
  const u = r.url()
  if (!/bizlogin|scanlogin|loginpage/i.test(u)) return
  let body = ''
  try { body = (await r.text()).slice(0, 400) } catch {}
  console.log(`${t()} RESP ${r.status()} ${u.replace(/https:\/\/mp\.weixin\.qq\.com/, '')} :: ${body.replace(/\s+/g, ' ')}`)
})
page.on('framenavigated', (f) => { if (f === page.mainFrame()) console.log(`${t()} NAV ${f.url()}`) })
page.on('requestfailed', (r) => { if (/weixin/.test(r.url())) console.log(`${t()} FAIL ${r.url().replace(/https:\/\/mp\.weixin\.qq\.com/, '')} ${r.failure()?.errorText}`) })
await page.goto('https://mp.weixin.qq.com/', { waitUntil: 'commit', timeout: 45000 })
const SEL = 'img.js_login_qrcode:visible, .js_login_qrcode img:visible, img[src*="scanloginqrcode"]:visible, img[src*="loginqrcode"]:visible, .login__type__container img[src*="qrcode"]:visible'
await page.locator(SEL).first().waitFor({ state: 'visible', timeout: 30000 })
await page.waitForFunction('(() => { const img = document.querySelector("img.js_login_qrcode, .js_login_qrcode img, img[src*=scanloginqrcode], img[src*=loginqrcode], .login__type__container img[src*=qrcode]"); return img && img.complete && img.naturalWidth > 10 })()', undefined, { timeout: 20000 })
const qr = page.locator(SEL).first()
const png = await qr.screenshot({ type: 'png' })
writeFileSync(`${OUT}/qr.png`, png)
const uuid = async () => (await ctx.cookies('https://mp.weixin.qq.com')).find((c) => c.name === 'uuid')?.value
console.log(`${t()} QR saved uuid=${await uuid()}`)
let last = ''
const deadline = Date.now() + 300_000
while (Date.now() < deadline) {
  const text = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 160)
  const u = await uuid()
  if (text !== last) { last = text; console.log(`${t()} TEXT ${text} | uuid=${u}`) }
  if (/token=\d+/.test(page.url())) { console.log(`${t()} LOGGED IN ${page.url()}`); break }
  await page.waitForTimeout(2000)
}
console.log(`${t()} final url=${page.url()} cookies=${(await ctx.cookies('https://mp.weixin.qq.com')).map((c) => c.name).join(',')}`)
await browser.close()
