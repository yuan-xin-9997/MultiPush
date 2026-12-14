import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { load } from 'cheerio'
import type { PublicationDeletion, ZhihuAccount, ZhihuColumn, ZhihuLogin, ZhihuPublishInput, ZhihuPublication, ZhihuReconcileResult, ZhihuResolveInput } from '../../shared/types'
import type { AppConfig } from './config'
import type { Database } from './db'
import { ApiError, notFound } from './errors'
import { PlatformActionGuard } from './platform-actions'
import { UPLOAD_FILENAME_PATTERN } from './upload'
import { decryptPublisherSession, encryptPublisherSession, loadPublisherKey, type PublisherStorageState } from './publisher-session'
import { downloadPublisherImage, publisherImage, type PublisherImage } from './publisher-image'
import { prepareZhihuContent, zhihuImageUrl } from './zhihu-content'
import type { ZhihuArticle, ZhihuDriver, ZhihuIdentity, ZhihuLoginAttempt, ZhihuPin } from './zhihu-browser'

const TTL = 5 * 60_000
const RECONCILE_LIMIT = 30
const RECONCILE_COOLDOWN = 10 * 60_000
const RECONCILE_INTERVAL = 20 * 60_000
const VERIFY_DELAY = 90_000
const now = () => new Date().toISOString()
type LoginEntry = { userId: string; value: ZhihuLogin; attempt?: ZhihuLoginAttempt; timer: ReturnType<typeof setTimeout>; preparing?: Promise<void>; polling?: Promise<ZhihuLogin> }

export class ZhihuService {
  private readonly key: Buffer
  private readonly logins = new Map<string, LoginEntry>()
  private readonly active = new Set<string>()
  private readonly jobs = new Map<string, Promise<void>>()
  private readonly checks = new Map<string, Promise<ZhihuAccount>>()
  private readonly reconciles = new Map<string, Promise<ZhihuReconcileResult>>()
  private readonly reconciledAt = new Map<string, number>()
  private readonly verifyTimers = new Set<ReturnType<typeof setTimeout>>()
  private readonly actions: PlatformActionGuard
  private readonly sweeper: ReturnType<typeof setInterval>
  private closed = false

  constructor(private readonly database: Database, private readonly config: AppConfig, private readonly driver: ZhihuDriver) {
    this.key = loadPublisherKey(config.dataDir, 'zhihu')
    this.actions = new PlatformActionGuard(database, 'zhihu')
    this.sweeper = setInterval(() => this.sweep(), RECONCILE_INTERVAL)
    this.sweeper.unref()
    // After a restart, finish the verification left over from an interrupted
    // deployment without waiting for the user to open the publishing page.
    const initial = setTimeout(() => { this.verifyTimers.delete(initial); this.sweep() }, VERIFY_DELAY)
    initial.unref()
    this.verifyTimers.add(initial)
  }

  private idle(userId: string): void {
    if (this.closed) throw new ApiError(503, 'zhihu_unavailable', '知乎服务正在停止，请稍后重试')
    if (this.active.has(userId)) throw new ApiError(409, 'zhihu_busy', '知乎操作正在进行，请等待完成')
  }

  private state(userId: string): PublisherStorageState {
    const account = this.database.getZhihuAccount(userId)
    if (!account || account.status === 'expired') throw new ApiError(409, 'zhihu_session_expired', '请先在系统中扫码登录知乎')
    try { return decryptPublisherSession(account.encryptedSession, this.key, userId) }
    catch {
      this.database.saveZhihuAccount(userId, { ...account, status: 'expired', checkedAt: now() })
      throw new ApiError(409, 'zhihu_session_expired', '知乎登录状态无法恢复，请重新扫码连接')
    }
  }

  private save(userId: string, state: PublisherStorageState, identity: ZhihuIdentity): void {
    if (!this.closed) this.database.saveZhihuAccount(userId, { encryptedSession: encryptPublisherSession(state, this.key, userId), ...identity, status: 'connected', checkedAt: now() })
  }

  async account(userId: string, force = false): Promise<ZhihuAccount> {
    const current = this.database.getZhihuAccount(userId)
    if (!current) return { status: 'disconnected', name: null, checkedAt: null }
    const view = { status: current.status, name: current.name, checkedAt: current.checkedAt }
    if (!force || current.status === 'expired' || this.active.has(userId)) return view
    if (!this.actions.allowSessionCheck(userId)) return view
    if (this.checks.has(userId)) return this.checks.get(userId)!
    const check = (async (): Promise<ZhihuAccount> => {
      try {
        const result = await this.driver.checkSession(this.state(userId))
        const latest = this.database.getZhihuAccount(userId)
        if (!latest) return { status: 'disconnected', name: null, checkedAt: null }
        if (latest.encryptedSession !== current.encryptedSession) return { status: latest.status, name: latest.name, checkedAt: latest.checkedAt }
        this.save(userId, result.state, result.identity)
        return { status: 'connected', name: result.identity.name, checkedAt: now() }
      } catch (error) {
        if (error instanceof ApiError && error.code === 'zhihu_session_expired' && this.database.getZhihuAccount(userId)?.encryptedSession === current.encryptedSession) {
          this.database.saveZhihuAccount(userId, { ...current, status: 'expired', checkedAt: now() })
          return { status: 'expired', name: current.name, checkedAt: now() }
        }
        throw error
      }
    })().finally(() => this.checks.delete(userId))
    this.checks.set(userId, check)
    return check
  }

  /** Persist a verified session created by the shared SMS-login manager. */
  async importPublisherSession(userId: string, state: PublisherStorageState): Promise<{ name: string }> {
    this.idle(userId)
    const result = await this.driver.checkSession(state)
    this.save(userId, result.state, result.identity)
    return { name: result.identity.name }
  }

  async startLogin(userId: string): Promise<ZhihuLogin> {
    this.idle(userId)
    const pending = [...this.logins.values()].find(entry => entry.userId === userId && entry.preparing)
    if (pending) return pending.value
    this.actions.assertLogin(userId)
    for (const [id, entry] of this.logins) {
      if (entry.userId === userId) { clearTimeout(entry.timer); this.logins.delete(id); void entry.attempt?.close().catch(() => {}) }
    }
    if (this.logins.size >= 8) throw new ApiError(503, 'zhihu_busy', '当前登录请求较多，请稍后重试')
    const id = randomUUID()
    const value: ZhihuLogin = { id, status: 'waiting', qrCode: null, message: '正在准备知乎官方登录二维码，请稍候', expiresAt: new Date(Date.now() + TTL).toISOString() }
    const timer = setTimeout(() => { this.logins.delete(id); void entry.attempt?.close().catch(() => {}) }, TTL)
    timer.unref()
    const entry: LoginEntry = { userId, value, timer }
    this.logins.set(id, entry)
    // Browser startup and Zhihu page loading must never hold a public HTTP request open.
    entry.preparing = (async () => {
      try {
        const attempt = await this.driver.beginLogin()
        if (this.closed || this.logins.get(id) !== entry) { await attempt.close().catch(() => {}); return }
        entry.attempt = attempt
        this.refreshLogin(userId, id, entry)
      } catch (error) {
        if (this.logins.get(id) === entry) entry.value = { ...entry.value, status: 'failed', qrCode: null, message: error instanceof ApiError ? error.message : '获取知乎登录二维码失败，请重新连接' }
      }
    })().finally(() => { entry.preparing = undefined })
    return value
  }

  async pollLogin(userId: string, id: string): Promise<ZhihuLogin> {
    const entry = this.logins.get(id)
    if (!entry || entry.userId !== userId) throw notFound('知乎登录请求不存在或已过期，请重新连接')
    this.refreshLogin(userId, id, entry)
    return entry.value
  }

  private refreshLogin(userId: string, id: string, entry: LoginEntry): void {
    if (this.closed || !entry.attempt || entry.polling || !['waiting', 'scanned'].includes(entry.value.status)) return
    const attempt = entry.attempt
    entry.polling = (async () => {
      try {
        const result = await attempt.poll()
        if (this.logins.get(id) !== entry) throw notFound('知乎登录已取消')
        if (result.status === 'connected') {
          if (!result.state || !result.identity) throw new ApiError(502, 'zhihu_login_failed', '知乎没有返回有效登录会话，请重试')
          this.save(userId, result.state, result.identity)
        }
        entry.value = { ...entry.value, status: result.status, qrCode: result.qrCode, message: result.message }
      } catch (error) {
        entry.value = { ...entry.value, status: 'failed', qrCode: null, message: error instanceof ApiError ? error.message : '读取知乎登录状态失败，请重新连接' }
      }
      if (!['waiting', 'scanned'].includes(entry.value.status)) await attempt.close().catch(() => {})
      return entry.value
    })().finally(() => { entry.polling = undefined })
  }

  async disconnect(userId: string): Promise<void> {
    this.idle(userId)
    this.active.add(userId)
    try {
      for (const [id, entry] of this.logins) {
        if (entry.userId === userId) { this.logins.delete(id); clearTimeout(entry.timer); await entry.attempt?.close().catch(() => {}) }
      }
      this.database.deleteZhihuAccount(userId)
    } finally { this.active.delete(userId) }
  }

  private async image(userId: string, mediaId: string): Promise<PublisherImage> {
    const media = this.database.getMedia(userId, mediaId)
    if (!media || !UPLOAD_FILENAME_PATTERN.test(media.filename)) throw notFound('图片不存在或无权访问，请重新上传')
    if (media.kind !== 'image' || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(media.mimeType) || media.size > 10 * 1024 * 1024) throw new ApiError(400, 'zhihu_image_invalid', '知乎图片请使用 10 MB 以内的 JPG、PNG、GIF 或 WebP')
    try { return { ...publisherImage(await readFile(path.join(this.config.uploadsDir, media.filename)), true), name: media.filename } }
    catch { throw new ApiError(400, 'zhihu_image_invalid', '图片文件丢失、格式无效或超过 10 MB，请重新上传') }
  }

  private async article(userId: string, input: ZhihuPublishInput, baseUrl?: string): Promise<ZhihuArticle & { external: string[] }> {
    const record = this.database.getRender(userId, input.renderId), render = record?.results.find(result => result.platform === 'zhihu')
    if (!record || !render) throw notFound('知乎排版记录不存在，请先生成知乎排版')
    const content = this.database.getContentDetail(userId, record.contentId)
    if (!content || content.deletedAt) throw new ApiError(400, 'zhihu_content_deleted', '原文已删除，请先恢复内容')
    if (render.sourceUpdatedAt && render.sourceUpdatedAt !== content.updatedAt) throw new ApiError(409, 'zhihu_render_stale', '原文已修改，请重新生成知乎排版后发布')
    const title = render.title.trim(), raw = load(render.html, null, false)
    if (!title || Array.from(title).length > 100) throw new ApiError(400, 'zhihu_title_invalid', '知乎标题需要 1–100 个字')
    if (!raw.text().trim()) throw new ApiError(400, 'zhihu_body_empty', '请先填写文章正文')
    if (Buffer.byteLength(render.html) > 1024 * 1024) throw new ApiError(400, 'zhihu_body_size', '正文 HTML 不能超过 1 MB')
    if (raw('video,audio,iframe,svg').length || render.videos.length) throw new ApiError(400, 'zhihu_media_unsupported', '当前知乎发布支持图文，请先移除视频、音频、嵌入内容或 SVG')
    if (raw('img').length > 100) throw new ApiError(400, 'zhihu_image_count', '知乎正文最多支持 100 张图片')
    const html = prepareZhihuContent(render.html), $ = load(html, null, false), images = new Map<string, PublisherImage>(), external: string[] = []
    for (const node of $('img').toArray()) {
      const src = $(node).attr('src') || ''
      if (images.has(src) || external.includes(src) || zhihuImageUrl(src)) continue
      let url: URL
      try { url = new URL(src, 'https://multipush.invalid') } catch { throw new ApiError(400, 'zhihu_image_invalid', '正文包含无效图片地址') }
      const origin = this.config.publicBaseUrl || baseUrl
      const owned = url.origin === 'https://multipush.invalid' || !!origin && url.origin === new URL(origin).origin
      if (owned && url.pathname.startsWith('/uploads/')) {
        const filename = url.pathname.slice('/uploads/'.length)
        if (!UPLOAD_FILENAME_PATTERN.test(filename)) throw notFound('图片路径无效')
        const media = this.database.getMediaByFilename(userId, filename)
        if (!media) throw notFound('正文图片不存在或无权访问，请重新上传')
        images.set(src, await this.image(userId, media.id))
      } else if (url.protocol === 'data:' || !owned && ['http:', 'https:'].includes(url.protocol)) external.push(src)
      else throw new ApiError(400, 'zhihu_image_invalid', '正文包含无效图片地址，请重新上传')
    }
    return { title, html, images, external, ...(input.columnTitle?.trim() ? { columnTitle: input.columnTitle.trim() } : {}), ...(input.coverMediaId ? { cover: await this.image(userId, input.coverMediaId) } : {}) }
  }

  async columns(userId: string): Promise<ZhihuColumn[]> {
    this.idle(userId)
    const state = this.state(userId)
    const result = await this.driver.listColumns(state)
    this.saveColumnsState(userId, result.state)
    return result.columns
  }

  private saveColumnsState(userId: string, state: PublisherStorageState): void {
    const account = this.database.getZhihuAccount(userId)
    if (account) this.database.saveZhihuAccount(userId, { ...account, encryptedSession: encryptPublisherSession(state, this.key, userId), status: 'connected', checkedAt: now() })
  }

  private async pinArticle(userId: string, input: ZhihuPublishInput, baseUrl?: string): Promise<ZhihuPin> {
    const record = this.database.getRender(userId, input.renderId), render = record?.results.find(result => result.platform === 'zhihu')
    if (!record || !render || render.previewMode !== 'pin') throw notFound('知乎想法排版记录不存在，请先生成想法排版')
    const title = render.title.trim()
    if (!title || Array.from(title).length > 100) throw new ApiError(400, 'zhihu_title_invalid', '知乎想法标题需要 1–100 个字')
    const text = (render.captionBody || render.text || '').trim()
    if (!text) throw new ApiError(400, 'zhihu_pin_body_empty', '知乎想法正文不能为空')
    if (Array.from(text).length > 1000) throw new ApiError(400, 'zhihu_pin_body_too_long', '知乎想法正文最多 1000 字')
    const sources = render.assets.filter(asset => asset.kind === 'image').map(asset => asset.url).slice(0, 9)
    const images = new Map<string, PublisherImage>()
    for (const src of sources) {
      const url = new URL(src, this.config.publicBaseUrl || baseUrl || 'https://multipush.invalid')
      const origin = this.config.publicBaseUrl || baseUrl
      const owned = url.origin === 'https://multipush.invalid' || (!!origin && url.origin === new URL(origin).origin)
      if (owned && url.pathname.startsWith('/uploads/')) {
        const media = this.database.getMediaByFilename(userId, url.pathname.slice('/uploads/'.length))
        if (!media) throw notFound('知乎想法图片不存在或无权访问')
        images.set(src, await this.image(userId, media.id))
      } else if (['http:', 'https:'].includes(url.protocol)) {
        images.set(src, await downloadPublisherImage(src, 'zhihu'))
      } else throw new ApiError(400, 'zhihu_image_invalid', '知乎想法包含无效图片地址')
    }
    return { title, text, images }
  }

  list(userId: string): ZhihuPublication[] { return this.database.listZhihuPublications(userId) }
  get(userId: string, id: string): ZhihuPublication {
    const value = this.database.getZhihuPublication(userId, id)
    if (!value) throw notFound('知乎发布记录不存在')
    return value
  }

  /**
   * Re-check uncertain publications in one browser session. Only records that
   * Zhihu confirms as published are updated; everything else stays uncertain so
   * a failed write can never be replayed automatically.
   */
  async reconcile(userId: string, options: { ids?: string[]; manual?: boolean } = {}): Promise<ZhihuReconcileResult> {
    if (this.closed) throw new ApiError(503, 'zhihu_unavailable', '知乎服务正在停止，请稍后重试')
    const running = this.reconciles.get(userId)
    if (running) {
      // A per-record retry must not be dropped just because another batch is
      // already running; run it after the current batch settles.
      if (!options.ids?.length) return running
      return running.catch(() => undefined).then(() => this.reconcile(userId, options))
    }
    if (options.manual) this.idle(userId)
    else if (this.active.has(userId)) return { checked: 0, published: 0, remaining: 0, skipped: true, message: '知乎操作正在进行，完成后会自动核实' }
    const account = this.database.getZhihuAccount(userId)
    if (!account || account.status === 'expired') throw new ApiError(409, 'zhihu_session_expired', '请先在系统中扫码登录知乎')
    const candidates = options.ids?.length
      ? options.ids.map(id => this.database.getZhihuPublication(userId, id)).filter((item): item is ZhihuPublication => !!item && item.status === 'uncertain')
      : this.database.listUncertainZhihuPublications(userId, RECONCILE_LIMIT)
    if (!candidates.length) return { checked: 0, published: 0, remaining: 0, skipped: false, message: '没有待核实的知乎发布记录' }
    if (!options.manual && !options.ids?.length && Date.now() - (this.reconciledAt.get(userId) ?? 0) < RECONCILE_COOLDOWN) {
      return { checked: 0, published: 0, remaining: candidates.length, skipped: true, message: '刚刚自动核实过，稍后会继续检查' }
    }
    const task = this.runReconcile(userId, candidates).finally(() => {
      this.reconciledAt.set(userId, Date.now())
      this.reconciles.delete(userId)
    })
    this.reconciles.set(userId, task)
    return task
  }

  private async runReconcile(userId: string, candidates: ZhihuPublication[]): Promise<ZhihuReconcileResult> {
    this.active.add(userId)
    try {
      const { state, identity, results } = await this.driver.checkPublications(this.state(userId), candidates.map(item => ({
        remoteId: item.remoteId,
        title: item.title,
        since: Number.isFinite(Date.parse(item.createdAt)) ? Math.floor(Date.parse(item.createdAt) / 1000) : undefined,
      })))
      this.save(userId, state, identity)
      let published = 0
      for (const [index, publication] of candidates.entries()) {
        const result = results[index]
        if (!result) continue
        if (result.status === 'published') {
          const message = /^已(?:重新)?核实/.test(result.message) ? result.message : `已自动核实：${result.message}`
          if (this.database.resolveZhihuPublication(userId, publication.id, 'check', { status: 'published', message, url: result.url, remoteId: result.remoteId || publication.remoteId })) published += 1
        } else if (result.message) {
          this.database.updateZhihuPublication(userId, publication.id, { message: result.message })
        }
      }
      const remaining = candidates.length - published
      return {
        checked: candidates.length,
        published,
        remaining,
        skipped: false,
        message: published ? `已自动核实 ${published} 条知乎发布记录，确认文章已发布` : remaining ? '已自动核实，暂未确认新的文章；稍后会继续检查' : '没有待核实的知乎发布记录',
      }
    } catch (error) {
      this.expire(userId, error)
      throw error
    } finally { this.active.delete(userId) }
  }

  /** Background trigger: silently skip when busy or nothing is pending. */
  private autoReconcile(userId: string): void {
    if (this.closed || this.active.has(userId)) return
    const account = this.database.getZhihuAccount(userId)
    if (!account || account.status !== 'connected') return
    if (!this.database.listUncertainZhihuPublications(userId, 1).length) return
    void this.reconcile(userId).catch(() => {})
  }

  private sweep(): void {
    if (this.closed) return
    for (const account of this.database.listZhihuAccounts()) if (account.status === 'connected') this.autoReconcile(account.userId)
  }

  private scheduleReconcile(userId: string, id: string): void {
    if (this.closed) return
    const timer = setTimeout(() => {
      this.verifyTimers.delete(timer)
      void this.reconcile(userId, { ids: [id] }).catch(() => {})
    }, VERIFY_DELAY)
    timer.unref()
    this.verifyTimers.add(timer)
  }

  async remove(userId: string, id: string): Promise<PublicationDeletion> {
    this.idle(userId)
    const current = this.get(userId, id)
    if (current.status === 'running') throw new ApiError(409, 'zhihu_delete_busy', '知乎任务正在处理，请等待完成后再删除')
    if (current.status === 'published') throw new ApiError(409, 'zhihu_delete_published', '已发布文章记录不能删除；如需删除文章请到知乎后台操作')
    if (current.status === 'uncertain') throw new ApiError(409, 'zhihu_delete_uncertain', '请先核实这条知乎任务的结果，再删除发布记录')
    this.active.add(userId)
    try {
      let remoteDeleted = false
      if (current.mode === 'draft' && current.remoteId) {
        const account = this.database.getZhihuAccount(userId)
        try {
          const result = await this.driver.deleteDraft(this.state(userId), current.remoteId)
          if (account) this.save(userId, result.state, { accountId: account.accountId, name: account.name || account.accountId })
          remoteDeleted = true
        } catch (error) {
          this.expire(userId, error)
          if (current.status === 'draft') throw error
        }
      }
      if (!this.database.deleteZhihuPublication(userId, id)) throw notFound('知乎发布记录不存在')
      return { ok: true, remoteDeleted }
    } finally { this.active.delete(userId) }
  }

  async resolve(userId: string, id: string, input: ZhihuResolveInput): Promise<ZhihuPublication> {
    this.idle(userId)
    const current = this.get(userId, id)
    if (current.status !== 'uncertain') throw new ApiError(409, 'zhihu_resolution_stale', '任务状态已变化，请刷新后再操作')
    this.active.add(userId)
    let handedOff = false
    try {
      if (input.action === 'check') {
        const state = this.state(userId)
        this.database.updateZhihuPublication(userId, id, { status: 'running', message: '正在重新核实知乎发布结果' })
        const task = this.recheck(userId, id, state, current)
        this.jobs.set(id, task); handedOff = true
        void task.finally(() => { this.jobs.delete(id); this.active.delete(userId) }).catch(() => {})
        return this.get(userId, id)
      }
      let values: Pick<ZhihuPublication, 'status' | 'message' | 'url' | 'remoteId'>
      if (input.action === 'not_published') {
        values = { status: 'failed', message: '用户已核实未发布，已解除限制；再次提交会优先复用原草稿', url: current.url, remoteId: current.remoteId }
      } else {
        let url: URL
        try { url = new URL(input.articleUrl || '') } catch { throw new ApiError(400, 'zhihu_article_url', '请填写已发布的知乎文章链接') }
        const match = url.pathname.match(/^\/p\/(\d+)\/?$/)
        if (url.protocol !== 'https:' || url.hostname !== 'zhuanlan.zhihu.com' || url.port || url.username || url.password || !match) throw new ApiError(400, 'zhihu_article_url', '请填写 https://zhuanlan.zhihu.com/p/文章编号 格式的文章链接')
        values = { status: 'published', message: '用户已人工核实文章发布成功，并关联文章链接', remoteId: match[1], url: `https://zhuanlan.zhihu.com/p/${match[1]}` }
      }
      const result = this.database.resolveZhihuPublication(userId, id, input.action, values)
      if (!result) throw new ApiError(409, 'zhihu_resolution_stale', '任务状态已变化，请刷新后再操作')
      return result
    } finally { if (!handedOff) this.active.delete(userId) }
  }

  private async recheck(userId: string, id: string, state: PublisherStorageState, current: ZhihuPublication): Promise<void> {
    try {
      const result = current.remoteId ? await this.driver.checkPublication(state, current.remoteId, current.title) : { status: 'unknown', url: null, message: '没有可核对的远端编号，请在知乎后台核实后选择人工核实结果' }
      this.database.resolveZhihuPublication(userId, id, 'check', { status: result.status === 'published' ? 'published' : 'uncertain', message: result.message, url: result.url || current.url, remoteId: 'remoteId' in result ? result.remoteId || current.remoteId : current.remoteId })
    } catch (error) {
      this.expire(userId, error)
      this.database.resolveZhihuPublication(userId, id, 'check', { status: 'uncertain', message: error instanceof ApiError ? error.message : '自动核实未完成，请稍后重试或填写人工核实结果', url: current.url, remoteId: current.remoteId })
    }
  }

  async publish(userId: string, input: ZhihuPublishInput, baseUrl?: string): Promise<ZhihuPublication> {
    this.idle(userId)
    if ([...this.logins.values()].some(entry => entry.userId === userId && ['waiting', 'scanned'].includes(entry.value.status))) throw new ApiError(409, 'zhihu_busy', '请先完成知乎扫码登录')
    this.active.add(userId)
    let handedOff = false
    try {
      const state = this.state(userId)
      const account = this.database.getZhihuAccount(userId)
      if (!account) throw new ApiError(409, 'zhihu_session_expired', '请先在系统中扫码登录知乎')
      const render = this.database.getRender(userId, input.renderId)
      const isPin = render?.results.find(result => result.platform === 'zhihu')?.previewMode === 'pin'
      const article = isPin ? undefined : await this.article(userId, input, baseUrl)
      const pin = isPin ? await this.pinArticle(userId, input, baseUrl) : undefined
      const title = article?.title ?? pin!.title
      const hash = createHash('sha256').update(JSON.stringify({ account: account.accountId, contentId: this.database.getRender(userId, input.renderId)?.contentId, title, html: article?.html ?? null, pinText: pin?.text ?? null, mode: input.mode, columnTitle: article?.columnTitle ?? null }))
      if (article?.cover) hash.update(article.cover.buffer)
      for (const [src, image] of article?.images ?? pin?.images ?? []) hash.update(src).update(image.buffer)
      const idempotencyKey = hash.digest('hex'), previous = this.database.findZhihuPublication(userId, idempotencyKey)
      if (previous && previous.status !== 'failed') return previous
      this.actions.assertPublish(userId)
      const checked: Awaited<ReturnType<ZhihuDriver['checkSession']>> = { state, identity: { accountId: account.accountId, name: account.name || '知乎用户' } }
      const publication = previous ?? this.database.createZhihuPublication(userId, { renderId: input.renderId, title, mode: input.mode, idempotencyKey })
      this.database.updateZhihuPublication(userId, publication.id, { status: 'running', message: isPin ? '正在准备知乎想法' : '正在准备知乎正文及图片' })
      const task = this.run(userId, publication.id, checked, article, input.mode, previous?.remoteId || undefined, previous?.resolutions?.some(entry => entry.action === 'not_published') || false, pin)
      this.jobs.set(publication.id, task)
      handedOff = true
      void task.finally(() => { this.jobs.delete(publication.id); this.active.delete(userId) }).catch(() => {})
      return this.get(userId, publication.id)
    } catch (error) {
      this.expire(userId, error)
      throw error
    } finally { if (!handedOff) this.active.delete(userId) }
  }

  private expire(userId: string, error: unknown): void {
    const account = this.database.getZhihuAccount(userId)
    if (account && error instanceof ApiError && error.code === 'zhihu_session_expired') this.database.saveZhihuAccount(userId, { ...account, status: 'expired', checkedAt: now() })
  }

  private async run(userId: string, id: string, checked: Awaited<ReturnType<ZhihuDriver['checkSession']>>, article: ZhihuArticle & { external: string[] } | undefined, mode: 'draft' | 'publish', resumeDraftId?: string, confirmedUnpublished = false, pin?: ZhihuPin): Promise<void> {
    try {
      if (pin) {
        const result = await this.driver.publishPin(checked.state, pin, mode, progress => { this.database.updateZhihuPublication(userId, id, progress) })
        this.save(userId, result.state, checked.identity)
        this.database.updateZhihuPublication(userId, id, result)
        return
      }
      if (!article) throw new ApiError(400, 'zhihu_render_invalid', '知乎排版记录缺少正文')
      if (resumeDraftId) {
        const result = await this.driver.checkPublication(checked.state, resumeDraftId, article.title)
        this.save(userId, result.state, checked.identity)
        checked.state = result.state
        if (result.status === 'published') {
          this.database.updateZhihuPublication(userId, id, { status: 'published', message: result.message, url: result.url })
          return
        }
        if (result.status === 'missing') {
          if (!confirmedUnpublished) throw new ApiError(409, 'zhihu_result_uncertain', result.message)
          resumeDraftId = undefined
          this.database.updateZhihuPublication(userId, id, { remoteId: null, url: null, message: '已确认未发布，原草稿失效，正在重新上传图片并创建草稿' })
        }
      }
      for (const [index, src] of (resumeDraftId ? [] : article.external).entries()) {
        this.database.updateZhihuPublication(userId, id, { message: `正在读取正文图片 ${index + 1}/${article.external.length}，随后上传到知乎` })
        article.images.set(src, await downloadPublisherImage(src, 'zhihu'))
      }
      const result = await this.driver.publish(checked.state, article, mode, progress => { this.database.updateZhihuPublication(userId, id, progress) }, resumeDraftId)
      this.save(userId, result.state, checked.identity)
      this.database.updateZhihuPublication(userId, id, result)
    } catch (error) {
      this.expire(userId, error)
      const uncertain = !(error instanceof ApiError) || ['zhihu_result_uncertain', 'zhihu_draft_missing', 'zhihu_publish_unverified', 'zhihu_publish_rejected'].includes(error.code)
      this.database.updateZhihuPublication(userId, id, { status: uncertain ? 'uncertain' : 'failed', message: error instanceof ApiError ? error.message : '知乎操作中断，结果未确认，请先核对知乎后台，避免重复提交' })
      if (uncertain) this.scheduleReconcile(userId, id)
    }
  }

  async close(): Promise<void> {
    this.closed = true
    clearInterval(this.sweeper)
    for (const timer of this.verifyTimers) clearTimeout(timer)
    this.verifyTimers.clear()
    const pending = [...this.logins.values()].flatMap(entry => [entry.preparing, entry.polling].filter(value => value !== undefined))
    for (const entry of this.logins.values()) { clearTimeout(entry.timer); await entry.attempt?.close().catch(() => {}) }
    this.logins.clear()
    await this.driver.close()
    await Promise.allSettled([...pending, ...this.jobs.values(), ...this.checks.values(), ...this.reconciles.values()])
  }
}
