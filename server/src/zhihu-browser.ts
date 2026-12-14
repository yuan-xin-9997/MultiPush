import { chromium, type Browser, type BrowserContext, type APIResponse, type Page } from 'playwright-core'
import { load } from 'cheerio'
import type { ZhihuColumn, ZhihuPublication } from '../../shared/types'
import type { PublisherStorageState } from './publisher-session'
import type { PublisherImage } from './publisher-image'
import { publisherExecutablePath } from './wechat-browser'
import { PublisherContextCache } from './publisher-context-cache'
import { ApiError } from './errors'
import { prepareZhihuContent, zhihuEditorContent, verifyZhihuContent, zhihuImageUrl } from './zhihu-content'

export interface ZhihuIdentity { accountId: string; name: string; urlToken?: string }
export interface ZhihuArticle { title: string; html: string; images: Map<string, PublisherImage>; cover?: PublisherImage; columnTitle?: string }
export interface ZhihuPin { title: string; text: string; images: Map<string, PublisherImage> }
export interface ZhihuLoginAttempt {
  poll(): Promise<{ status: 'waiting' | 'scanned' | 'connected' | 'expired' | 'failed'; qrCode: string | null; message: string; state?: PublisherStorageState; identity?: ZhihuIdentity }>
  close(): Promise<void>
}
export interface ZhihuCheckItem { remoteId: string | null; title: string; since?: number }
export interface ZhihuPublicationCheck { remoteId: string | null; status: 'published' | 'draft' | 'missing' | 'unknown'; url: string | null; message: string }
export interface ZhihuDriver {
  beginLogin(): Promise<ZhihuLoginAttempt>
  checkSession(state: PublisherStorageState): Promise<{ state: PublisherStorageState; identity: ZhihuIdentity }>
  listColumns(state: PublisherStorageState): Promise<{ state: PublisherStorageState; columns: ZhihuColumn[] }>
  publishPin(state: PublisherStorageState, pin: ZhihuPin, mode: 'draft' | 'publish', progress: (value: Partial<Pick<ZhihuPublication, 'message' | 'remoteId' | 'url'>>) => void): Promise<{ state: PublisherStorageState; status: 'published'; remoteId: string; url: string; message: string }>
  checkPublication(state: PublisherStorageState, remoteId: string, title: string): Promise<{ state: PublisherStorageState } & ZhihuPublicationCheck>
  checkPublications(state: PublisherStorageState, items: ZhihuCheckItem[]): Promise<{ state: PublisherStorageState; identity: ZhihuIdentity; results: ZhihuPublicationCheck[] }>
  publish(state: PublisherStorageState, article: ZhihuArticle, mode: 'draft' | 'publish', progress: (value: Partial<Pick<ZhihuPublication, 'message' | 'remoteId' | 'url'>>) => void, resumeDraftId?: string): Promise<{ state: PublisherStorageState; status: 'draft' | 'published'; remoteId: string; url: string; message: string }>
  deleteDraft(state: PublisherStorageState, remoteId: string): Promise<{ state: PublisherStorageState; message: string }>
  close(): Promise<void>
}

const HOME = 'https://www.zhihu.com/'
const COLUMN = 'https://zhuanlan.zhihu.com/'
const QR = '.Qrcode-img, .SignFlow-qrcode img, img[src*="/qrcode/"], .Qrcode canvas'
type Data = Record<string, unknown>
function object(value: unknown): Data { return value && typeof value === 'object' && !Array.isArray(value) ? value as Data : {} }
const expired = () => new ApiError(409, 'zhihu_session_expired', '知乎登录状态已失效，请重新扫码连接')

export async function zhihuResponse(response: APIResponse, action: string): Promise<Data> {
  if (response.status() === 401) throw expired()
  if (response.status() === 403) throw new ApiError(409, 'zhihu_security_check', '知乎要求安全验证或暂时限制了当前请求，请在知乎完成验证后重试')
  const data = object(await response.json().catch(() => null))
  if (!response.ok() || data.error || data.code !== undefined && Number(data.code) !== 0) {
    throw new ApiError(502, 'zhihu_rejected', `${action}失败（HTTP ${response.status()}），请检查知乎账号权限或稍后重试`)
  }
  return data
}

const numericId = (value: unknown): string | null => value !== null && value !== undefined && /^\d+$/.test(String(value)) ? String(value) : null

function jsonValue(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return value }
}

/**
 * Zhihu's publish endpoint has returned the new article id in several shapes
 * (`data.result.publish.id`, a JSON string, `data.id`, ...). Treat a missing id
 * as "not parsed yet" rather than as a rejection: the caller can still confirm
 * the known draft id, and only a non-zero code means the request was refused.
 */
export function parseZhihuPublishOutcome(value: unknown): { id: string | null; rejected: boolean; message: string } {
  const data = object(value)
  const message = typeof data.message === 'string' ? data.message : typeof data.msg === 'string' ? data.msg : ''
  if (data.error || data.code === '' || data.code !== undefined && data.code !== null && Number(data.code) !== 0) return { id: null, rejected: true, message }
  const payload = object(data.data)
  const result = object(jsonValue(payload.result))
  const candidates = [
    object(result.publish).id, result.id,
    payload.publish_id, object(payload.publish).id,
    payload.article_id, object(payload.article).id,
    payload.content_id, object(payload.content).id,
    payload.id, data.id,
  ]
  return { id: candidates.map(numericId).find(Boolean) ?? null, rejected: false, message }
}

export function parseZhihuPublishedId(value: unknown): string | null {
  return parseZhihuPublishOutcome(value).id
}

/** Zhihu may trim or normalize whitespace/full-width characters in titles. */
export function normalizeZhihuTitle(value: string): string {
  return value.normalize('NFKC').replace(/[\s\u200b-\u200d\u2060\ufeff]+/g, '')
}

export function zhihuTitlesMatch(expected: string, actual: string): boolean {
  return normalizeZhihuTitle(expected) === normalizeZhihuTitle(actual)
}

export class PlaywrightZhihuDriver implements ZhihuDriver {
  private browser: Promise<Browser> | null = null
  private readonly contexts = new PublisherContextCache()

  private async context(state?: PublisherStorageState): Promise<BrowserContext> {
    const key = state ? this.contexts.key(state) : null
    if (key) { const cached = this.contexts.get(key); if (cached) return cached }
    if (!this.browser) {
      const executablePath = publisherExecutablePath('zhihu')
      if (!executablePath) throw new ApiError(503, 'zhihu_browser_unavailable', '服务器未安装可用的 Chrome / Chromium 浏览器')
      this.browser = chromium.launch({ executablePath, headless: true, chromiumSandbox: process.env.WECHAT_BROWSER_NO_SANDBOX !== '1', args: ['--disable-dev-shm-usage'] }).then(browser => {
        browser.on('disconnected', () => { this.browser = null })
        return browser
      }).catch(() => { this.browser = null; throw new ApiError(503, 'zhihu_browser_unavailable', '无法启动知乎浏览器，请检查服务器浏览器配置') })
    }
    const context = await (await this.browser).newContext({ storageState: state, locale: 'zh-CN', viewport: { width: 1280, height: 1000 } })
    context.setDefaultTimeout(15_000)
    if (key) this.contexts.set(key, context)
    return context
  }

  private async releaseContext(context: BrowserContext): Promise<void> {
    await this.contexts.release(context)
  }

  private async identity(context: BrowserContext): Promise<ZhihuIdentity> {
    const response = await context.request.get(`${HOME}api/v4/me`, { headers: { 'x-requested-with': 'fetch', Referer: HOME }, timeout: 20_000 })
    const data = await zhihuResponse(response, '检查知乎登录状态')
    if (!data.id || typeof data.name !== 'string') throw expired()
    return { accountId: String(data.id), name: data.name, ...(typeof data.url_token === 'string' ? { urlToken: data.url_token } : {}) }
  }

  async beginLogin(): Promise<ZhihuLoginAttempt> {
    const context = await this.context(), page = await context.newPage()
    let closed = false, qrCode: string | null = null
    const close = async () => { if (!closed) { closed = true; await this.releaseContext(context) } }
    const deadline = Date.now() + 5 * 60_000
    try {
      const response = await page.goto(`${HOME}signin`, { waitUntil: 'domcontentloaded', timeout: 30_000 })
      if (response?.status() === 403) throw new ApiError(409, 'zhihu_security_check', '知乎登录页要求安全验证，请稍后重试或在知乎解除账号限制')
      if (!await page.locator(QR).first().isVisible().catch(() => false)) {
        const switcher = page.locator('.SignFlow-switch, .SignFlow-qrcodeTab').first()
        if (await switcher.isVisible().catch(() => false)) await switcher.click()
        else {
          const tab = page.getByText('扫码登录', { exact: true }).first()
          if (await tab.isVisible().catch(() => false)) await tab.click()
        }
      }
      await page.locator(QR).first().waitFor({ state: 'visible', timeout: 15_000 })
    } catch (error) {
      await close()
      if (error instanceof ApiError) throw error
      throw new ApiError(502, 'zhihu_login_unavailable', '无法取得知乎官方登录二维码，请检查服务器网络或稍后重试')
    }
    return {
      close,
      poll: async () => {
        if (closed || Date.now() > deadline) return { status: 'expired', qrCode: null, message: '知乎登录二维码已过期，请重新获取' }
        if ((await context.cookies(HOME)).some(cookie => cookie.name === 'z_c0' && cookie.value)) {
          try {
            const identity = await this.identity(context)
            return { status: 'connected', qrCode: null, message: '知乎已登录，登录状态已保存', state: await context.storageState(), identity }
          } catch (error) { if (!(error instanceof ApiError && error.code === 'zhihu_session_expired')) throw error }
        }
        const text = await page.locator('body').innerText()
        if (/二维码已失效|二维码已过期/.test(text)) return { status: 'expired', qrCode: null, message: '二维码已失效，请重新获取' }
        const qr = page.locator(QR).first()
        if (await qr.isVisible().catch(() => false)) qrCode = `data:image/png;base64,${(await qr.screenshot({ type: 'png', animations: 'disabled', timeout: 5000 })).toString('base64')}`
        const scanned = /扫码成功|已扫码|在手机上确认/.test(text)
        return { status: scanned ? 'scanned' : 'waiting', qrCode, message: scanned ? '请在知乎 App 中确认登录' : '请使用知乎 App 扫描二维码登录' }
      },
    }
  }

  async checkSession(state: PublisherStorageState) {
    const context = await this.context(state)
    try { const identity = await this.identity(context); return { state: await context.storageState(), identity } }
    catch (error) {
      if (error instanceof ApiError) throw error
      throw new ApiError(502, 'zhihu_check_failed', '知乎连接检查未完成，请检查网络后重试')
    } finally { await this.releaseContext(context) }
  }

  async listColumns(state: PublisherStorageState) {
    const context = await this.context(state)
    try {
      const identity = await this.identity(context)
      const urlToken = identity.urlToken || ''
      if (!urlToken) return { state: await context.storageState(), columns: [] }
      const response = await context.request.get(`${HOME}api/v4/members/${encodeURIComponent(urlToken)}/column-contributions?offset=0&limit=50&include=data%5B*%5D.column.articles_count%2Cvoteup_count`, {
        headers: { 'x-requested-with': 'fetch', Referer: `${HOME}people/${encodeURIComponent(urlToken)}/columns` },
        timeout: 20_000,
      })
      if (!response.ok()) return { state: await context.storageState(), columns: [] }
      const body = await response.json().catch(() => null) as { data?: Array<Record<string, unknown>> } | null
      const columns = (Array.isArray(body?.data) ? body.data : [])
        .map(item => object(item.column))
        .filter(item => typeof item.id === 'string' || typeof item.id === 'number')
        .map(item => ({ id: String(item.id), title: typeof item.title === 'string' ? item.title : String(item.id), articlesCount: Number(item.articles_count || 0) }))
        .filter(item => item.title)
      return { state: await context.storageState(), columns }
    } catch (error) {
      if (error instanceof ApiError) throw error
      throw new ApiError(502, 'zhihu_columns_failed', '读取知乎专栏列表失败，请稍后重试')
    } finally { await this.releaseContext(context) }
  }

  private async checkOne(context: BrowserContext, accountId: string, urlToken: string, item: ZhihuCheckItem): Promise<ZhihuPublicationCheck> {
    const { title } = item
    const remoteId = item.remoteId && /^\d+$/.test(item.remoteId) ? item.remoteId : null
    const headers = { 'x-requested-with': 'fetch', Referer: remoteId ? `${COLUMN}p/${remoteId}/edit` : COLUMN }
    let articleExists = false, draftExists = false
    if (remoteId) {
      const publishedResponse = await context.request.get(`${COLUMN}api/articles/${remoteId}`, { headers, timeout: 15_000 })
      if (publishedResponse.status() !== 404) {
        const published = await zhihuResponse(publishedResponse, '重新核实知乎文章')
        articleExists = true
        if (String(published.id) === remoteId && zhihuTitlesMatch(title, String(published.title || '')) && String(object(published.author).id) === accountId && (published.state === 'published' || published.is_published === true)) {
          return { remoteId, status: 'published', url: `${COLUMN}p/${remoteId}`, message: '已重新核实：知乎确认该文章已发布' }
        }
      }
      const response = await context.request.get(`${COLUMN}api/articles/${remoteId}/draft`, { headers, timeout: 15_000 })
      if (response.status() !== 404) {
        const draft = await zhihuResponse(response, '重新核实知乎草稿')
        draftExists = true
        if (String(draft.id) === remoteId && zhihuTitlesMatch(title, String(draft.title || '')) && String(object(draft.author).id) === accountId) {
          if (draft.state === 'draft' && draft.has_publishing_draft === false) return { remoteId, status: 'draft', url: `${COLUMN}p/${remoteId}/edit`, message: '知乎仍有这份草稿。请确认未通过其他记录发布，再选择“已核实未发布，允许重试”' }
          if (draft.state === 'published' || draft.has_publishing_draft === true) return { remoteId, status: 'unknown', url: `${COLUMN}p/${remoteId}`, message: '知乎正在处理这篇草稿的发布，请稍后再次核实' }
        }
      }
    }
    // The draft/article id may have changed (or is missing on older records);
    // fall back to the author's article list before declaring a miss. Older
    // records can sit pages deep, and their article may predate the record by
    // minutes because the draft was created first.
    if (!articleExists) {
      const found = await this.findPublishedByTitle(context, urlToken, accountId, title, item.since, { pages: 10, slackSeconds: 30 * 86_400 })
      if (found) return { remoteId: found.id, status: 'published', url: `${COLUMN}p/${found.id}`, message: '已重新核实：在知乎文章列表中找到这篇文章' }
    }
    if (remoteId && !articleExists && !draftExists) return { remoteId, status: 'missing', url: null, message: '原知乎文章和草稿均不存在。请确认未发布；确认后再次提交将重新上传图片并创建草稿' }
    if (!remoteId) return { remoteId: null, status: 'unknown', url: null, message: '该记录没有知乎文章编号，且未能按标题找到已发布文章，请人工核实' }
    return { remoteId, status: 'unknown', url: null, message: '知乎暂未给出可确认的发布结果，请核对知乎后台后选择人工核实结果' }
  }

  async checkPublications(state: PublisherStorageState, items: ZhihuCheckItem[]) {
    if (!items.length) return { state, identity: { accountId: '', name: '' }, results: [] }
    const context = await this.context(state)
    try {
      const identity = await this.identity(context)
      const urlToken = identity.urlToken || ''
      const results: ZhihuPublicationCheck[] = []
      for (const item of items) {
        results.push(await this.checkOne(context, identity.accountId, urlToken, item))
        if (items.length > 1) await new Promise(resolve => setTimeout(resolve, 350))
      }
      return { state: await context.storageState(), identity, results }
    } catch (error) {
      if (error instanceof ApiError) throw error
      throw new ApiError(502, 'zhihu_check_failed', '重新核实知乎结果未完成，请稍后重试或人工核实')
    } finally { await this.releaseContext(context) }
  }

  async checkPublication(state: PublisherStorageState, remoteId: string, title: string) {
    if (!/^\d+$/.test(remoteId)) throw new ApiError(400, 'zhihu_draft_invalid', '远端编号无效，无法自动核实')
    const result = await this.checkPublications(state, [{ remoteId, title }])
    return { ...result.results[0], state: result.state }
  }

  private async findPublishedByTitle(context: BrowserContext, urlToken: string, accountId: string, title: string, since?: number, options: { pages?: number; slackSeconds?: number } = {}): Promise<{ id: string; url: string } | null> {
    try {
      if (!urlToken) return null
      const pages = Math.max(1, options.pages ?? 1), slack = options.slackSeconds ?? 300
      let oldest = 0
      for (let page = 0; page < pages; page++) {
        const response = await context.request.get(`${HOME}api/v4/members/${encodeURIComponent(urlToken)}/articles?limit=20&offset=${page * 20}`, {
          headers: { 'x-requested-with': 'fetch', Referer: `${HOME}people/${encodeURIComponent(urlToken)}/articles` },
          timeout: 20_000,
        })
        if (!response.ok()) return null
        const body = await response.json().catch(() => null) as { data?: Array<Record<string, unknown>> } | null
        const articles = Array.isArray(body?.data) ? body.data : []
        if (!articles.length) break
        const match = articles
          .filter(item => zhihuTitlesMatch(title, String(item.title || '')) && String(object(item.author).id) === accountId)
          .sort((left, right) => Number(right.updated || right.created || 0) - Number(left.updated || left.created || 0))[0]
        if (match) {
          const id = numericId(match.id)
          const time = Number(match.updated || match.created || 0)
          if (id && (since === undefined || !time || time >= since - slack)) return { id, url: `${COLUMN}p/${id}` }
        }
        oldest = Math.min(...articles.map(item => Number(item.created || item.updated || 0)).filter(Boolean))
        if (!oldest || (since !== undefined && oldest < since - slack)) break
      }
      return null
    } catch {
      return null
    }
  }

  async publishPin(state: PublisherStorageState, pin: ZhihuPin, mode: 'draft' | 'publish', progress: Parameters<ZhihuDriver['publishPin']>[3]) {
    if (mode !== 'publish') throw new ApiError(400, 'zhihu_pin_mode', '知乎想法目前只支持直接发布，不支持保存草稿')
    const context = await this.context(state)
    let submitted = false
    try {
      const identity = await this.identity(context)
      const page = await context.newPage()
      let publishedId = ''
      page.on('response', response => {
        if (response.request().method() !== 'POST' || !response.url().includes('/api/v4/content/publish')) return
        void response.json().then((body) => {
          const data = object(object(body).data)
          const candidate = data.id ?? data.pin_id ?? data.content_id ?? object(data.pin).id
          if (candidate !== undefined && /^\d+$/.test(String(candidate))) publishedId = String(candidate)
        }).catch(() => {})
      })
      await page.goto(HOME, { waitUntil: 'domcontentloaded', timeout: 30_000 })
      await page.waitForTimeout(3500)
      await page.getByText('发想法', { exact: true }).last().click({ timeout: 15_000 })
      await page.locator('textarea[placeholder="标题"]').first().waitFor({ timeout: 10_000 })
      if (pin.title) await page.locator('textarea[placeholder="标题"]').first().fill(pin.title)
      const editor = page.locator('.public-DraftEditor-content[contenteditable="true"]').first()
      await editor.click()
      await page.keyboard.insertText(pin.text)
      if (pin.images.size) {
        progress({ message: '正在上传知乎想法图片' })
        const files = [...pin.images.values()].map((image) => ({ name: image.name, mimeType: image.mimeType, buffer: image.buffer }))
        await page.locator('input[type="file"]').last().setInputFiles(files)
        await page.waitForTimeout(Math.min(12_000, 1500 * files.length + 2000))
      }
      progress({ message: '正在提交知乎想法' })
      submitted = true
      await page.getByRole('button', { name: '发布', exact: true }).last().click({ timeout: 15_000 })
      const deadline = Date.now() + 45_000
      while (Date.now() < deadline && !publishedId) await page.waitForTimeout(500)
      if (!publishedId) {
        const match = /\/pin\/(\d+)/.exec(page.url())
        if (match) publishedId = match[1]
      }
      if (!publishedId) throw new ApiError(502, 'zhihu_pin_unverified', '知乎想法发布结果未能确认，请打开知乎主页核对')
      return { state: await context.storageState(), status: 'published' as const, remoteId: publishedId, url: `${HOME}pin/${publishedId}`, message: '已发布知乎想法' }
    } catch (error) {
      if (submitted && !(error instanceof ApiError && ['zhihu_pin_unverified', 'zhihu_pin_mode'].includes(error.code))) {
        throw new ApiError(502, 'zhihu_result_uncertain', '知乎想法发布请求已提交，但结果未能确认，请到知乎主页核对')
      }
      if (error instanceof ApiError) throw error
      throw new ApiError(502, 'zhihu_pin_failed', '知乎想法发布未完成，请稍后重试')
    } finally { await this.releaseContext(context) }
  }

  async deleteDraft(state: PublisherStorageState, remoteId: string) {
    if (!/^\d+$/.test(remoteId)) throw new ApiError(400, 'zhihu_draft_invalid', '知乎草稿编号无效')
    const context = await this.context(state)
    try {
      await this.identity(context)
      const cookies = await context.cookies([HOME, COLUMN])
      const headers = {
        'x-requested-with': 'fetch',
        'x-xsrftoken': cookies.find(cookie => cookie.name === '_xsrf')?.value || '',
        Referer: `${COLUMN}p/${remoteId}/edit`,
        Origin: COLUMN.slice(0, -1),
      }
      const publishedResponse = await context.request.get(`${COLUMN}api/articles/${remoteId}`, { headers, timeout: 15_000 })
      if (publishedResponse.status() !== 404) {
        const published = await zhihuResponse(publishedResponse, '检查知乎文章')
        if (published.state === 'published' || published.is_published === true) {
          throw new ApiError(409, 'zhihu_delete_published', '该知乎文章已经发布，不能作为草稿删除；如需删除已发布文章，请到知乎后台操作')
        }
      }
      const response = await context.request.delete(`${COLUMN}api/articles/${remoteId}/draft`, { headers, timeout: 30_000 })
      if (response.status() === 404) return { state: await context.storageState(), message: '知乎草稿已不存在，已清理本地发布记录' }
      await zhihuResponse(response, '删除知乎草稿')
      const verify = await context.request.get(`${COLUMN}api/articles/${remoteId}/draft`, { headers, timeout: 15_000 })
      if (verify.status() !== 404) throw new ApiError(502, 'zhihu_draft_delete_unverified', '知乎未确认草稿已删除，请到知乎后台核对后重试')
      return { state: await context.storageState(), message: '已删除知乎草稿' }
    } catch (error) {
      if (error instanceof ApiError) throw error
      throw new ApiError(502, 'zhihu_draft_delete_failed', '删除知乎草稿未完成，请稍后重试或到知乎后台手动删除')
    } finally { await this.releaseContext(context) }
  }

  async publish(state: PublisherStorageState, article: ZhihuArticle, mode: 'draft' | 'publish', progress: Parameters<ZhihuDriver['publish']>[3], resumeDraftId?: string) {
    if (resumeDraftId && !/^\d+$/.test(resumeDraftId)) throw new ApiError(400, 'zhihu_draft_invalid', '知乎草稿编号无效')
    const context = await this.context(state)
    let remoteId = resumeDraftId || '', writeRequested = false, publishSubmitted = false
    try {
      const identity = await this.identity(context)
      const cookies = await context.cookies([HOME, COLUMN])
      const headers = { 'x-requested-with': 'fetch', 'x-xsrftoken': cookies.find(cookie => cookie.name === '_xsrf')?.value || '', Referer: `${COLUMN}write`, Origin: COLUMN.slice(0, -1) }
      const read = async (id: string, kind: 'draft' | 'published') => {
        const response = await context.request.get(`${COLUMN}api/articles/${id}${kind === 'draft' ? '/draft' : ''}`, { headers, timeout: 30_000 })
        if (kind === 'draft' && response.status() === 404) throw new ApiError(409, 'zhihu_draft_missing', '原知乎草稿已不存在，请核实发布结果；确认未发布后可重新创建草稿')
        return zhihuResponse(response, kind === 'draft' ? '核对知乎草稿' : '核对知乎文章')
      }
      const upload = async (image: PublisherImage): Promise<string> => {
        const data = await zhihuResponse(await context.request.post(`${COLUMN}api/uploaded_images`, { headers, multipart: { picture: image, source: 'article' }, timeout: 30_000 }), '上传知乎图片')
        const src = zhihuImageUrl(data.src)
        if (!src) throw new ApiError(502, 'zhihu_image_upload', '知乎图片上传未返回有效的知乎素材地址，已停止发布')
        return src
      }
      const $ = load(article.html, null, false)
      let cover: string | undefined
      if (resumeDraftId) {
        progress({ message: '正在恢复已有知乎草稿', remoteId, url: `${COLUMN}p/${remoteId}/edit` })
        const existing = await read(remoteId, 'draft')
        if (existing.state !== 'draft' || existing.title !== article.title || typeof existing.content !== 'string') throw new ApiError(409, 'zhihu_draft_changed', '已有知乎草稿状态或标题已变更，已停止重试，请到知乎核对')
        verifyZhihuContent(prepareZhihuContent(article.html), zhihuEditorContent(existing.content))
        const saved = load(existing.content, null, false), urls = saved('img').toArray().map(n => saved(n).attr('src') || saved(n).attr('data-original-src'))
        $('img').each((index, node) => { $(node).attr('src', urls[index]!) })
      } else {
        progress({ message: '正在上传知乎正文图片与封面' })
        for (const [src, image] of article.images) {
          const uploaded = await upload(image)
          $('img').filter((_, node) => $(node).attr('src') === src).attr('src', uploaded).removeAttr('srcset')
        }
        cover = article.cover ? await upload(article.cover) : undefined
      }
      const content = zhihuEditorContent($.html())
      const ready = load(content, null, false)
      if (ready('img').toArray().some(n => !zhihuImageUrl(ready(n).attr('src')))) throw new ApiError(400, 'zhihu_external_image', '正文仍含未上传到知乎的图片，已停止发布')
      if (!resumeDraftId) {
        progress({ message: '正在创建知乎草稿' })
        writeRequested = true
        const created = await zhihuResponse(await context.request.post(`${COLUMN}api/articles/drafts`, { headers, data: { title: article.title, content: '', delta_time: 0, can_reward: false }, timeout: 30_000 }), '创建知乎草稿')
        remoteId = String(created.id || '')
        if (!/^\d+$/.test(remoteId)) throw new ApiError(502, 'zhihu_draft_unverified', '知乎未返回有效草稿编号，请检查草稿箱，避免重复创建')
      }
      const url = `${COLUMN}p/${remoteId}/edit`
      progress({ message: '正在保存并核对知乎正文', remoteId, url })
      await zhihuResponse(await context.request.patch(`${COLUMN}api/articles/${remoteId}/draft`, { headers, data: { title: article.title, ...(cover ? { title_image: cover } : {}), delta_time: 0, can_reward: false }, timeout: 30_000 }), '保存知乎标题')
      await zhihuResponse(await context.request.patch(`${COLUMN}api/articles/${remoteId}/draft`, { headers, data: { content, table_of_contents: false, delta_time: 0, can_reward: false }, timeout: 30_000 }), '保存知乎正文')
      const stored = await read(remoteId, 'draft')
      if (stored.title !== article.title || typeof stored.content !== 'string') throw new ApiError(502, 'zhihu_content_mismatch', '知乎保存后的标题或正文无法核对，已停止发布')
      verifyZhihuContent(content, stored.content)
      if (mode === 'draft') return { state: await context.storageState(), status: 'draft' as const, remoteId, url, message: '已保存知乎草稿，并核对图片、列表、图注与链接' }
      progress({ message: '正文核对通过，正在提交知乎发布' })
      const page = await context.newPage()
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
      if (/signin/.test(page.url())) throw expired()
      let publishedId: string | null = null, rejected = false, rejectedMessage = '', responded = false
      page.on('response', response => {
        if (response.request().method() !== 'POST') return
        let path = ''
        try { path = new URL(response.url()).pathname } catch { return }
        if (!path.endsWith('/api/v4/content/publish')) return
        void response.json().then(data => {
          responded = true
          const outcome = parseZhihuPublishOutcome(data)
          if (outcome.id) publishedId = outcome.id
          if (outcome.rejected) { rejected = true; rejectedMessage = outcome.message }
        }, () => { responded = true })
      })
      if (article.columnTitle) {
        progress({ message: `正在选择知乎专栏：${article.columnTitle}` })
        const columnRadio = page.getByText('发布到专栏', { exact: true }).last()
        if (!await columnRadio.isVisible().catch(() => false)) throw new ApiError(502, 'zhihu_column_selector_missing', '未找到知乎专栏选择入口，已停止发布')
        await columnRadio.click()
        const combo = page.locator('.ColumnSetting-ColumnSelector [role="combobox"]').last()
        await combo.click({ timeout: 10_000 })
        const option = page.getByText(article.columnTitle, { exact: true }).last()
        if (!await option.isVisible().catch(() => false)) throw new ApiError(409, 'zhihu_column_missing', `知乎专栏「${article.columnTitle}」不存在或无权发布，请重新选择`)
        await option.click()
      }
      // Once any publish action may have been submitted, never replay it after a timeout.
      publishSubmitted = true
      const startedAt = Math.floor(Date.now() / 1000)
      await page.getByRole('button', { name: /^发布(?:文章)?$/ }).first().click({ timeout: 20_000 })
      const responseTimeout = Math.max(0, Number(process.env.ZHIHU_PUBLISH_RESPONSE_TIMEOUT_MS ?? 45_000))
      const responseDeadline = Date.now() + responseTimeout
      let confirmed = false
      while (Date.now() < responseDeadline && !publishedId && !rejected && !responded) {
        if (!confirmed) {
          const panel = page.locator('[role="dialog"], .PublishPanel').last()
          const button = panel.getByRole('button', { name: /^(?:确认发布|发布|确定)$/ }).last()
          if (await button.isVisible().catch(() => false)) { confirmed = true; await button.click() }
        }
        await page.waitForTimeout(500)
      }
      if (!publishedId && !rejected) {
        // Publishing a draft keeps the draft's article id on Zhihu, but the
        // publish response shape changes from time to time. Poll the article
        // itself as the primary evidence instead of depending on that response.
        const probe = async (id: string) => {
          const response = await context.request.get(`${COLUMN}api/articles/${id}`, { headers, timeout: 20_000 })
          if (response.status() === 404) return null
          if (response.status() === 401) throw expired()
          const data = await zhihuResponse(response, '核对知乎文章')
          return String(data.id) === id && zhihuTitlesMatch(article.title, String(data.title || '')) && String(object(data.author).id) === identity.accountId && (data.state === 'published' || data.is_published === true) ? data : null
        }
        const confirmTimeout = Math.max(0, Number(process.env.ZHIHU_CONFIRM_TIMEOUT_MS ?? 120_000))
        const confirmationDeadline = Date.now() + confirmTimeout
        let lastProbe = 0, lastSearch = 0
        while (Date.now() < confirmationDeadline && !publishedId) {
          const now = Date.now(), remaining = Math.max(0, Math.ceil((confirmationDeadline - now) / 1000))
          if (!confirmed) {
            const panel = page.locator('[role="dialog"], .PublishPanel').last()
            const button = panel.getByRole('button', { name: /^(?:确认发布|发布|确定)$/ }).last()
            if (await button.isVisible().catch(() => false)) { confirmed = true; await button.click().catch(() => {}) }
          }
          if (now - lastProbe >= 3000) {
            lastProbe = now
            progress({ message: `知乎已收到发布请求，正在自动确认文章是否公开（最多再等 ${remaining} 秒）` })
            for (const candidate of new Set([remoteId, ...(publishedId ? [publishedId] : [])])) {
              if (!candidate) continue
              if (await probe(candidate)) { publishedId = candidate; break }
            }
          }
          if (!publishedId && now - lastSearch >= 15_000) {
            lastSearch = now
            const found = await this.findPublishedByTitle(context, identity.urlToken || '', identity.accountId, article.title, startedAt)
            if (found) publishedId = found.id
          }
          if (!publishedId) await page.waitForTimeout(1200)
        }
      }
      if (rejected && !publishedId) throw new ApiError(502, 'zhihu_publish_rejected', rejectedMessage ? `知乎未确认发布成功（${rejectedMessage.slice(0, 80)}），请打开草稿检查账号权限及发布设置` : '知乎未确认发布成功，请打开草稿检查账号权限及发布设置')
      if (!publishedId) throw new ApiError(502, 'zhihu_publish_unverified', '知乎发布结果在等待约 2 分钟后仍未能确认，请核对知乎后台，避免重复发布')
      // Even when the publish response reported an id, Zhihu may still show
      // the article as processing for a few seconds. The response id and the
      // draft id can also differ; accept whichever one becomes public.
      let published: Data | null = null, confirmedId = ''
      const candidates = [...new Set([publishedId, remoteId].filter((value): value is string => !!value))]
      const publishedDeadline = Date.now() + 20_000
      while (Date.now() < publishedDeadline && !published) {
        for (const candidate of candidates) {
          const response = await context.request.get(`${COLUMN}api/articles/${candidate}`, { headers, timeout: 30_000 })
          if (response.status() === 404) continue
          const data = await zhihuResponse(response, '核对知乎文章')
          if (!(data.state === 'published' || data.is_published === true) || String(data.id) !== candidate || !zhihuTitlesMatch(article.title, String(data.title || '')) || String(object(data.author).id) !== identity.accountId) continue
          published = data
          publishedId = candidate
          confirmedId = candidate
          break
        }
        if (!published) await new Promise(resolve => setTimeout(resolve, 2000))
      }
      if (!published) throw new ApiError(502, 'zhihu_publish_unverified', '知乎尚未确认文章公开状态，请到知乎后台核实')
      verifyZhihuContent(content, String(published.content || ''))
      return { state: await context.storageState(), status: 'published' as const, remoteId: confirmedId, url: `${COLUMN}p/${confirmedId}`, message: '已发布到知乎，并核对文章内容与发布状态' }
    } catch (error) {
      const code = error instanceof ApiError ? error.code : ''
      if (publishSubmitted) {
        // A refused or unconfirmed publish must stay "uncertain": the request
        // was already sent, so the article may exist even though we could not
        // confirm it. Only these two codes carry a more precise message.
        if (error instanceof ApiError && ['zhihu_publish_rejected', 'zhihu_publish_unverified'].includes(code)) throw error
        throw new ApiError(502, 'zhihu_result_uncertain', '知乎请求已提交，但最终结果未能核实；请先查看知乎草稿和文章，避免重复发布')
      }
      if (writeRequested && !remoteId && !['zhihu_rejected', 'zhihu_session_expired', 'zhihu_security_check'].includes(code)) throw new ApiError(502, 'zhihu_result_uncertain', '知乎请求已提交，但最终结果未能核实；请先查看知乎草稿和文章，避免重复发布')
      if (error instanceof ApiError) throw error
      throw new ApiError(502, 'zhihu_preparation_failed', remoteId ? '知乎操作中断，已保留草稿，请在知乎后台检查' : '知乎准备步骤失败，尚未提交文章，请检查网络后重试')
    } finally { await this.releaseContext(context) }
  }

  async close(): Promise<void> {
    await this.contexts.close()
    const browser = this.browser
    this.browser = null
    if (browser) await browser.then(value => value.close()).catch(() => {})
  }
}
