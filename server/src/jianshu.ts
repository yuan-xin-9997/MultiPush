import { createHash, randomUUID } from 'node:crypto'
import { load } from 'cheerio'
import type { JianshuAccount, JianshuConnectInput, JianshuLogin, JianshuPublication, JianshuPublishInput, JianshuResolveInput, PublicationDeletion, PublicationReconcileResult } from '../../shared/types'
import type { AppConfig } from './config'
import type { Database } from './db'
import { ApiError, notFound } from './errors'
import { PlatformActionGuard } from './platform-actions'
import { decryptPublisherSession, encryptPublisherSession, loadPublisherKey, type PublisherStorageState } from './publisher-session'
import { downloadPublisherImage } from './publisher-image'
import type { JianshuArticle, JianshuDriver, JianshuIdentity, JianshuLoginAttempt } from './jianshu-browser'
import { PublicationVerifier, type PublicationCheck, type VerifiablePublication } from './publication-verification'

const now = () => new Date().toISOString()
const LOGIN_TTL = 5 * 60_000

interface LoginEntry {
  userId: string
  value: JianshuLogin
  timer: ReturnType<typeof setTimeout>
  attempt?: JianshuLoginAttempt
  preparing?: Promise<void>
  polling?: Promise<JianshuLogin>
}

function slugFromUrl(value: string | null): string | null {
  if (!value) return null
  try { return /\/p\/([^/?#]+)/.exec(new URL(value).pathname)?.[1] ?? null } catch { return null }
}

const MAX_IMAGES = 100

function prepareJianshuHtml(html: string, title: string): { html: string; images: string[] } {
  const $ = load(html, null, false)
  const firstHeading = $('h1, h2, h3, h4, h5, h6').first()
  if (firstHeading.length && firstHeading.text().trim() === title.trim()) firstHeading.remove()
  $('script,noscript,style,meta,link,iframe,object,embed,form,input,button,video,audio,svg,nav').remove()
  const images: string[] = []
  $('img').each((_, node) => {
    const src = $(node).attr('src') || ''
    if (src && !images.includes(src)) images.push(src)
  })
  return { html: $.html(), images }
}

export class JianshuService {
  private readonly key: Buffer
  private readonly active = new Set<string>()
  private readonly jobs = new Map<string, Promise<void>>()
  private readonly verifier: PublicationVerifier
  private readonly checks = new Map<string, Promise<JianshuAccount>>()
  private readonly logins = new Map<string, LoginEntry>()
  private readonly actions: PlatformActionGuard
  private closed = false

  constructor(private readonly database: Database, private readonly config: AppConfig, private readonly driver: JianshuDriver) {
    this.key = loadPublisherKey(config.dataDir, 'jianshu')
    this.actions = new PlatformActionGuard(database, 'jianshu')
    this.verifier = new PublicationVerifier({
      platform: 'jianshu',
      label: '简书',
      users: () => database.listUncertainPublicationUsers('jianshu'),
      hasAccount: userId => database.getJianshuAccount(userId)?.status === 'connected',
      busy: userId => this.active.has(userId),
      list: (userId, ids) => ids?.length
        ? ids.map(id => database.getUncertainPublication('jianshu', userId, id)).filter((item): item is VerifiablePublication => !!item)
        : database.listUncertainPublications('jianshu', userId, 10),
      check: (userId, records) => this.checkMany(userId, records),
      resolve: (userId, record, result, message) => !!database.resolveJianshuPublication(userId, record.id, 'check', {
        status: 'published', message, url: result.url || record.url, remoteId: result.remoteId || record.remoteId,
      }),
      note: (userId, record, message) => { database.updateJianshuPublication(userId, record.id, { message }) },
    })
  }

  private idle(userId: string): void {
    if (this.closed) throw new ApiError(503, 'jianshu_unavailable', '简书服务正在停止，请稍后重试')
    if (this.active.has(userId)) throw new ApiError(409, 'jianshu_busy', '简书操作正在进行，请等待完成')
  }

  private state(userId: string): PublisherStorageState {
    const account = this.database.getJianshuAccount(userId)
    if (!account || account.status === 'expired') throw new ApiError(409, 'jianshu_session_expired', '请先连接简书账号')
    try { return decryptPublisherSession(account.encryptedSession, this.key, userId) }
    catch {
      this.database.saveJianshuAccount(userId, { ...account, status: 'expired', checkedAt: now() })
      throw new ApiError(409, 'jianshu_session_expired', '简书登录状态无法恢复，请重新复制 Cookie 连接')
    }
  }

  private save(userId: string, state: PublisherStorageState, identity: JianshuIdentity): void {
    if (!this.closed) this.database.saveJianshuAccount(userId, { encryptedSession: encryptPublisherSession(state, this.key, userId), ...identity, status: 'connected', checkedAt: now() })
  }

  async account(userId: string, force = false): Promise<JianshuAccount> {
    const current = this.database.getJianshuAccount(userId)
    if (!current) return { status: 'disconnected', name: null, checkedAt: null }
    const view = { status: current.status, name: current.name, checkedAt: current.checkedAt }
    if (!force || current.status === 'expired' || this.active.has(userId)) return view
    if (!this.actions.allowSessionCheck(userId)) return view
    if (this.checks.has(userId)) return this.checks.get(userId)!
    const check = (async (): Promise<JianshuAccount> => {
      try {
        const result = await this.driver.checkSession(this.state(userId))
        const latest = this.database.getJianshuAccount(userId)
        if (!latest) return { status: 'disconnected', name: null, checkedAt: null }
        if (latest.encryptedSession !== current.encryptedSession) return { status: latest.status, name: latest.name, checkedAt: latest.checkedAt }
        this.save(userId, result.state, result.identity)
        return { status: 'connected', name: result.identity.name, checkedAt: now() }
      } catch (error) {
        if (error instanceof ApiError && error.code === 'jianshu_session_expired' && this.database.getJianshuAccount(userId)?.encryptedSession === current.encryptedSession) {
          this.database.saveJianshuAccount(userId, { ...current, status: 'expired', checkedAt: now() })
          return { status: 'expired', name: current.name, checkedAt: now() }
        }
        throw error
      }
    })().finally(() => this.checks.delete(userId))
    this.checks.set(userId, check)
    return check
  }

  async connect(userId: string, input: JianshuConnectInput): Promise<JianshuAccount> {
    this.idle(userId)
    this.active.add(userId)
    try {
      const result = await this.driver.connect(input.cookie)
      this.save(userId, result.state, result.identity)
      return { status: 'connected', name: result.identity.name, checkedAt: now() }
    } finally { this.active.delete(userId) }
  }

  /** Start the official 微信登录 QR flow; the session is saved once WeChat confirms. */
  async startLogin(userId: string): Promise<JianshuLogin> {
    this.idle(userId)
    const pending = [...this.logins.values()].find(entry => entry.userId === userId && entry.preparing && ['waiting', 'scanned'].includes(entry.value.status))
    if (pending) return pending.value
    this.actions.assertLogin(userId)
    for (const [id, entry] of this.logins) {
      if (entry.userId === userId) { clearTimeout(entry.timer); this.logins.delete(id); void entry.attempt?.close().catch(() => {}) }
    }
    if (this.logins.size >= 8) throw new ApiError(503, 'jianshu_busy', '当前简书登录请求较多，请稍后重试')
    const id = randomUUID()
    const value: JianshuLogin = { id, status: 'waiting', qrCode: null, message: '正在获取简书微信登录二维码，请稍候', expiresAt: new Date(Date.now() + LOGIN_TTL).toISOString() }
    const timer = setTimeout(() => { this.logins.delete(id); void entry.attempt?.close().catch(() => {}) }, LOGIN_TTL)
    timer.unref()
    const entry: LoginEntry = { userId, value, timer }
    this.logins.set(id, entry)
    entry.preparing = (async () => {
      try {
        const attempt = await this.driver.beginLogin()
        if (this.closed || this.logins.get(id) !== entry) { await attempt.close().catch(() => {}); return }
        entry.attempt = attempt
        await this.refreshLogin(userId, id, entry)
      } catch (error) {
        if (this.logins.get(id) === entry) entry.value = { ...entry.value, status: 'failed', qrCode: null, message: error instanceof ApiError ? error.message : '获取简书登录二维码失败，请重新连接' }
      }
    })().finally(() => { entry.preparing = undefined })
    return value
  }

  async pollLogin(userId: string, id: string): Promise<JianshuLogin> {
    const entry = this.logins.get(id)
    if (!entry || entry.userId !== userId) throw notFound('简书登录请求不存在或已过期，请重新连接')
    await this.refreshLogin(userId, id, entry)
    return entry.value
  }

  private async refreshLogin(userId: string, id: string, entry: LoginEntry): Promise<JianshuLogin> {
    if (this.closed || !entry.attempt || entry.polling || !['waiting', 'scanned'].includes(entry.value.status)) return entry.value
    const attempt = entry.attempt
    entry.polling = (async () => {
      try {
        const result = await attempt.poll()
        if (this.logins.get(id) !== entry) throw notFound('简书登录已取消')
        if (result.status === 'connected') {
          if (!result.state || !result.identity) throw new ApiError(502, 'jianshu_login_failed', '简书没有返回有效登录会话，请重试')
          this.save(userId, result.state, result.identity)
        }
        entry.value = { ...entry.value, status: result.status, qrCode: result.qrCode, message: result.message }
      } catch (error) {
        entry.value = { ...entry.value, status: 'failed', qrCode: null, message: error instanceof ApiError ? error.message : '读取简书登录状态失败，请重新连接' }
      }
      if (!['waiting', 'scanned'].includes(entry.value.status)) await attempt.close().catch(() => {})
      return entry.value
    })().finally(() => { entry.polling = undefined })
    return entry.polling
  }

  async disconnect(userId: string): Promise<void> {
    this.idle(userId)
    this.active.add(userId)
    try {
      for (const [id, entry] of this.logins) {
        if (entry.userId === userId) { clearTimeout(entry.timer); this.logins.delete(id); void entry.attempt?.close().catch(() => {}) }
      }
      this.database.deleteJianshuAccount(userId)
    } finally { this.active.delete(userId) }
  }

  private async article(userId: string, input: JianshuPublishInput): Promise<JianshuArticle> {
    const record = this.database.getRender(userId, input.renderId)
    const render = record?.results.find(result => result.platform === 'jianshu')
    if (!record || !render) throw notFound('简书排版记录不存在，请先生成简书排版')
    const content = this.database.getContentDetail(userId, record.contentId)
    if (!content || content.deletedAt) throw new ApiError(400, 'jianshu_content_deleted', '原文已删除，请先恢复内容')
    if (render.sourceUpdatedAt && render.sourceUpdatedAt !== content.updatedAt) throw new ApiError(409, 'jianshu_render_stale', '原文已修改，请重新生成简书排版后发布')
    const title = render.title.trim()
    if (Array.from(title).length < 1 || Array.from(title).length > 100) throw new ApiError(400, 'jianshu_title_invalid', '简书标题需要 1–100 个字')
    if (!render.html?.trim()) throw new ApiError(400, 'jianshu_body_empty', '请先填写文章正文')
    if (Buffer.byteLength(render.html) > 1024 * 1024) throw new ApiError(400, 'jianshu_body_size', '文章 HTML 不能超过 1 MB')
    if (render.videos.length) throw new ApiError(400, 'jianshu_media_unsupported', '简书暂不支持视频，请先移除视频')
    const prepared = prepareJianshuHtml(render.html, title)
    if (!prepared.html.trim()) throw new ApiError(400, 'jianshu_body_empty', '请先填写文章正文')
    if (prepared.images.length > MAX_IMAGES) throw new ApiError(400, 'jianshu_image_count', '简书日记最多支持 100 张图片')
    const images = new Map<string, import('./publisher-image').PublisherImage>()
    for (const src of prepared.images) {
      try {
        const image = await downloadPublisherImage(src, 'jianshu', {
          uploadsDir: this.config.uploadsDir,
          ownOrigins: [this.config.publicBaseUrl],
        })
        if (image.buffer.length > 5 * 1024 * 1024) throw new Error('图片超过简书 5 MB 上限')
        images.set(src, image)
      } catch (error) {
        throw new ApiError(502, 'jianshu_image_download', `简书正文图片读取失败（${src.slice(0, 120)}）：${error instanceof Error ? error.message : '下载失败'}`)
      }
    }
    return {
      title,
      html: prepared.html,
      markdown: render.markdown?.trim() ?? '',
      text: render.text ?? '',
      images,
      mode: input.mode === 'draft' ? 'draft' : 'publish',
      notebookId: typeof input.notebookId === 'string' && /^\d{5,30}$/.test(input.notebookId) ? input.notebookId : undefined,
    }
  }

  list(userId: string): JianshuPublication[] { return this.database.listJianshuPublications(userId) }
  get(userId: string, id: string): JianshuPublication {
    const value = this.database.getJianshuPublication(userId, id)
    if (!value) throw notFound('简书发布记录不存在')
    return value
  }

  async remove(userId: string, id: string): Promise<PublicationDeletion> {
    this.idle(userId)
    const current = this.get(userId, id)
    if (current.status === 'running') throw new ApiError(409, 'jianshu_delete_busy', '简书任务正在处理，请等待完成后再删除')
    if (current.status === 'uncertain') throw new ApiError(409, 'jianshu_delete_uncertain', '请先核实这条简书任务的结果，再删除发布记录')
    if (current.status === 'published') throw new ApiError(409, 'jianshu_delete_published', '已发布的简书文章不能删除；如需下架请到简书后台处理')
    this.active.add(userId)
    try {
      let remoteDeleted = false
      if (current.remoteId && current.mode === 'draft') {
        const account = this.database.getJianshuAccount(userId)
        try {
          const result = await this.driver.deleteDraft(this.state(userId), current.remoteId)
          if (account) this.save(userId, result.state, { accountId: account.accountId, name: account.name || account.accountId })
          remoteDeleted = result.remoteDeleted
        } catch (error) {
          this.expire(userId, error)
          if (current.status === 'draft') throw error
        }
      }
      if (!this.database.deleteJianshuPublication(userId, id)) throw notFound('简书发布记录不存在')
      return { ok: true, remoteDeleted }
    } finally { this.active.delete(userId) }
  }

  async resolve(userId: string, id: string, input: JianshuResolveInput): Promise<JianshuPublication> {
    this.idle(userId)
    const current = this.get(userId, id)
    if (current.status !== 'uncertain') throw new ApiError(409, 'jianshu_resolution_stale', '任务状态已变化，请刷新后再操作')
    this.active.add(userId)
    let handedOff = false
    try {
      if (input.action === 'check') {
        const state = this.state(userId)
        this.database.updateJianshuPublication(userId, id, { status: 'running', message: '正在重新核实简书发布结果' })
        const task = this.recheck(userId, id, state, current)
        this.jobs.set(id, task); handedOff = true
        void task.finally(() => { this.jobs.delete(id); this.active.delete(userId) }).catch(() => {})
        return this.get(userId, id)
      }
      let values: Pick<JianshuPublication, 'status' | 'message' | 'url' | 'remoteId'>
      if (input.action === 'not_published') {
        values = { status: 'failed', message: '用户已核实未发布，已解除限制；再次提交会重新发布', url: current.url, remoteId: current.remoteId }
      } else {
        const url = input.articleUrl || ''
        if (!/^https:\/\/www\.jianshu\.com\/p\/[A-Za-z0-9_-]+\/?$/.test(url)) throw new ApiError(400, 'jianshu_article_url', '请填写 https://www.jianshu.com/p/文章编号 格式的文章链接')
        values = { status: 'published', message: '用户已人工核实文章发布成功，并关联文章链接', remoteId: current.remoteId, url }
      }
      const result = this.database.resolveJianshuPublication(userId, id, input.action, values)
      if (!result) throw new ApiError(409, 'jianshu_resolution_stale', '任务状态已变化，请刷新后再操作')
      return result
    } finally { if (!handedOff) this.active.delete(userId) }
  }

  async reconcile(userId: string, options: { ids?: string[]; manual?: boolean } = {}): Promise<PublicationReconcileResult> {
    return this.verifier.reconcile(userId, options)
  }

  private async checkMany(userId: string, records: VerifiablePublication[]): Promise<PublicationCheck[]> {
    let state = this.state(userId)
    const account = this.database.getJianshuAccount(userId)
    const results: PublicationCheck[] = []
    for (const record of records) {
      const current = this.database.getJianshuPublication(userId, record.id)
      if (!current?.remoteId) {
        results.push({ status: 'unknown', url: null, message: '没有可核对的文章编号，请到简书后台核实后选择人工核实结果' })
        continue
      }
      try {
        const result = await this.driver.checkPublication(state, current.remoteId, current.title, slugFromUrl(current.url))
        state = result.state
        if (account) this.save(userId, result.state, { accountId: account.accountId, name: account.name || account.accountId })
        results.push({ status: result.status, url: result.url, message: result.message })
      } catch (error) {
        this.expire(userId, error)
        results.push({ status: 'unknown', url: null, message: error instanceof ApiError ? error.message : '自动核实未完成，请稍后重试或填写人工核实结果' })
      }
    }
    return results
  }

  private async recheck(userId: string, id: string, state: PublisherStorageState, current: JianshuPublication): Promise<void> {
    try {
      const slug = slugFromUrl(current.url)
      const result = current.remoteId
        ? await this.driver.checkPublication(state, current.remoteId, current.title, slug)
        : { status: 'unknown', url: null, message: '没有可核对的文章编号，请到简书后台核实后选择人工核实结果' }
      this.database.resolveJianshuPublication(userId, id, 'check', { status: result.status === 'published' ? 'published' : 'uncertain', message: result.message, url: result.url || current.url, remoteId: current.remoteId })
    } catch (error) {
      this.expire(userId, error)
      this.database.resolveJianshuPublication(userId, id, 'check', { status: 'uncertain', message: error instanceof ApiError ? error.message : '自动核实未完成，请稍后重试或填写人工核实结果', url: current.url, remoteId: current.remoteId })
    }
  }

  async publish(userId: string, input: JianshuPublishInput): Promise<JianshuPublication> {
    this.idle(userId)
    this.active.add(userId)
    let handedOff = false
    try {
      if (this.database.hasUncertainJianshuPublication(userId)) throw new ApiError(409, 'jianshu_result_uncertain', '请先核实所有结果待确认的简书任务，再提交新的发布')
      const state = this.state(userId)
      const account = this.database.getJianshuAccount(userId)
      if (!account) throw new ApiError(409, 'jianshu_session_expired', '请先在系统中扫码登录简书')
      const article = await this.article(userId, input)
      const hash = createHash('sha256').update(JSON.stringify({ account: account.accountId, contentId: this.database.getRender(userId, input.renderId)?.contentId, title: article.title, html: article.html, mode: article.mode, notebookId: article.notebookId }))
      const idempotencyKey = hash.digest('hex'), previous = this.database.findJianshuPublication(userId, idempotencyKey)
      if (previous && previous.status !== 'failed') return previous
      this.actions.assertPublish(userId)
      const publication = previous ?? this.database.createJianshuPublication(userId, { renderId: input.renderId, title: article.title, mode: article.mode, idempotencyKey })
      this.database.updateJianshuPublication(userId, publication.id, { status: 'running', message: '正在准备简书正文' })
      const task = this.run(userId, publication.id, state, article)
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
    const account = this.database.getJianshuAccount(userId)
    if (account && error instanceof ApiError && error.code === 'jianshu_session_expired') this.database.saveJianshuAccount(userId, { ...account, status: 'expired', checkedAt: now() })
  }

  private async run(userId: string, id: string, state: PublisherStorageState, article: JianshuArticle): Promise<void> {
    try {
      const result = await this.driver.publish(state, article, progress => { this.database.updateJianshuPublication(userId, id, progress) })
      const account = this.database.getJianshuAccount(userId)
      if (account) this.database.saveJianshuAccount(userId, { ...account, encryptedSession: encryptPublisherSession(result.state, this.key, userId), status: 'connected', checkedAt: now() })
      this.database.updateJianshuPublication(userId, id, { status: result.status, message: result.message, url: result.url, remoteId: result.remoteId })
    } catch (error) {
      this.expire(userId, error)
      const code = error instanceof ApiError ? error.code : ''
      const uncertain = !(error instanceof ApiError) || ['jianshu_result_uncertain'].includes(code)
      this.database.updateJianshuPublication(userId, id, { status: uncertain ? 'uncertain' : 'failed', message: error instanceof ApiError ? error.message : '简书操作中断，结果未确认，请先核对简书草稿箱和文章列表，避免重复发布' })
      if (uncertain) this.verifier.schedule(userId, id)
    }
  }

  async close(): Promise<void> {
    this.closed = true
    this.verifier.close()
    for (const [id, entry] of this.logins) {
      clearTimeout(entry.timer)
      this.logins.delete(id)
      await entry.attempt?.close().catch(() => {})
    }
    for (const check of this.checks.values()) await check.catch(() => {})
    await this.driver.close()
    await Promise.allSettled([...this.jobs.values(), ...this.checks.values()])
  }
}
