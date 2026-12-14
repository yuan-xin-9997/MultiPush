import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { DouyinAccount, DouyinLogin, DouyinPublishInput, DouyinPublication, DouyinResolveInput, PublicationDeletion, PublicationReconcileResult } from '../../shared/types'
import { PublicationVerifier, type PublicationCheck, type VerifiablePublication } from './publication-verification'
import type { AppConfig } from './config'
import type { Database } from './db'
import { ApiError, notFound } from './errors'
import { PlatformActionGuard } from './platform-actions'
import { UPLOAD_FILENAME_PATTERN } from './upload'
import { decryptPublisherSession, encryptPublisherSession, loadPublisherKey, type PublisherStorageState } from './publisher-session'
import { publisherImage, type PublisherImage } from './publisher-image'
import type { DouyinArticle, DouyinDriver, DouyinIdentity, DouyinLoginAttempt } from './douyin-browser'

const TTL = 5 * 60_000
const now = () => new Date().toISOString()
type LoginEntry = { userId: string; value: DouyinLogin; attempt?: DouyinLoginAttempt; timer: ReturnType<typeof setTimeout>; preparing?: Promise<void>; polling?: Promise<DouyinLogin> }

export class DouyinService {
  private readonly key: Buffer
  private readonly logins = new Map<string, LoginEntry>()
  private readonly active = new Set<string>()
  private readonly jobs = new Map<string, Promise<void>>()
  private readonly checks = new Map<string, Promise<DouyinAccount>>()
  private readonly actions: PlatformActionGuard
  private readonly verifier: PublicationVerifier
  private closed = false

  constructor(private readonly database: Database, private readonly config: AppConfig, private readonly driver: DouyinDriver) {
    this.key = loadPublisherKey(config.dataDir, 'douyin')
    this.actions = new PlatformActionGuard(database, 'douyin')
    this.verifier = new PublicationVerifier({
      platform: 'douyin',
      label: '抖音',
      users: () => database.listUncertainPublicationUsers('douyin'),
      hasAccount: userId => database.getDouyinAccount(userId)?.status === 'connected',
      busy: userId => this.active.has(userId),
      list: (userId, ids) => ids?.length
        ? ids.map(id => database.getUncertainPublication('douyin', userId, id)).filter((item): item is VerifiablePublication => !!item)
        : database.listUncertainPublications('douyin', userId, 10),
      check: (userId, records) => this.checkMany(userId, records),
      resolve: (userId, record, result, message) => !!database.resolveDouyinPublication(userId, record.id, 'check', {
        status: 'published', message, url: result.url || record.url, remoteId: result.remoteId || record.remoteId,
      }),
      note: (userId, record, message) => { database.updateDouyinPublication(userId, record.id, { message }) },
    })
  }

  async reconcile(userId: string, options: { ids?: string[]; manual?: boolean } = {}): Promise<PublicationReconcileResult> {
    return this.verifier.reconcile(userId, options)
  }

  private async checkMany(userId: string, records: VerifiablePublication[]): Promise<PublicationCheck[]> {
    const state = this.state(userId)
    const results: PublicationCheck[] = []
    for (const record of records) {
      const current = this.database.getDouyinPublication(userId, record.id)
      if (!current) continue
      try {
        const result = await this.driver.checkPublication(state, current.remoteId, current.title)
        results.push({ status: result.status, url: result.url, remoteId: current.remoteId, message: result.message })
      } catch (error) {
        this.expire(userId, error)
        results.push({ status: 'unknown', url: null, message: error instanceof ApiError ? error.message : '自动核实未完成，请稍后重试' })
      }
    }
    return results
  }

  private idle(userId: string): void {
    if (this.closed) throw new ApiError(503, 'douyin_unavailable', '抖音服务正在停止，请稍后重试')
    if (this.active.has(userId)) throw new ApiError(409, 'douyin_busy', '抖音操作正在进行，请等待完成')
  }

  private state(userId: string): PublisherStorageState {
    const account = this.database.getDouyinAccount(userId)
    if (!account || account.status === 'expired') throw new ApiError(409, 'douyin_session_expired', '请先在系统中扫码登录抖音')
    try { return decryptPublisherSession(account.encryptedSession, this.key, userId) }
    catch {
      this.database.saveDouyinAccount(userId, { ...account, status: 'expired', checkedAt: now() })
      throw new ApiError(409, 'douyin_session_expired', '抖音登录状态无法恢复，请重新扫码连接')
    }
  }

  private save(userId: string, state: PublisherStorageState, identity: DouyinIdentity): void {
    if (!this.closed) this.database.saveDouyinAccount(userId, { encryptedSession: encryptPublisherSession(state, this.key, userId), ...identity, status: 'connected', checkedAt: now() })
  }

  async account(userId: string, force = false): Promise<DouyinAccount> {
    const current = this.database.getDouyinAccount(userId)
    if (!current) return { status: 'disconnected', name: null, checkedAt: null }
    const view = { status: current.status, name: current.name, checkedAt: current.checkedAt }
    if (!force || current.status === 'expired' || this.active.has(userId)) return view
    if (!this.actions.allowSessionCheck(userId)) return view
    if (this.checks.has(userId)) return this.checks.get(userId)!
    const check = (async (): Promise<DouyinAccount> => {
      try {
        const result = await this.driver.checkSession(this.state(userId))
        const latest = this.database.getDouyinAccount(userId)
        if (!latest) return { status: 'disconnected', name: null, checkedAt: null }
        if (latest.encryptedSession !== current.encryptedSession) return { status: latest.status, name: latest.name, checkedAt: latest.checkedAt }
        this.save(userId, result.state, result.identity)
        return { status: 'connected', name: result.identity.name, checkedAt: now() }
      } catch (error) {
        if (error instanceof ApiError && error.code === 'douyin_session_expired' && this.database.getDouyinAccount(userId)?.encryptedSession === current.encryptedSession) {
          this.database.saveDouyinAccount(userId, { ...current, status: 'expired', checkedAt: now() })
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

  async startLogin(userId: string): Promise<DouyinLogin> {
    this.idle(userId)
    const pending = [...this.logins.values()].find(entry => entry.userId === userId && entry.preparing)
    if (pending) return pending.value
    this.actions.assertLogin(userId)
    for (const [id, entry] of this.logins) {
      if (entry.userId === userId) { clearTimeout(entry.timer); this.logins.delete(id); void entry.attempt?.close().catch(() => {}) }
    }
    if (this.logins.size >= 8) throw new ApiError(503, 'douyin_busy', '当前登录请求较多，请稍后重试')
    const id = randomUUID()
    const value: DouyinLogin = { id, status: 'waiting', qrCode: null, message: '正在准备抖音官方登录二维码，请稍候', expiresAt: new Date(Date.now() + TTL).toISOString() }
    const timer = setTimeout(() => { this.logins.delete(id); void entry.attempt?.close().catch(() => {}) }, TTL)
    timer.unref()
    const entry: LoginEntry = { userId, value, timer }
    this.logins.set(id, entry)
    // Browser startup and Douyin page loading must never hold a public HTTP request open.
    entry.preparing = (async () => {
      try {
        const attempt = await this.driver.beginLogin()
        if (this.closed || this.logins.get(id) !== entry) { await attempt.close().catch(() => {}); return }
        entry.attempt = attempt
        this.refreshLogin(userId, id, entry)
      } catch (error) {
        if (this.logins.get(id) === entry) entry.value = { ...entry.value, status: 'failed', qrCode: null, message: error instanceof ApiError ? error.message : '获取抖音登录二维码失败，请重新连接' }
      }
    })().finally(() => { entry.preparing = undefined })
    return value
  }

  async pollLogin(userId: string, id: string): Promise<DouyinLogin> {
    const entry = this.logins.get(id)
    if (!entry || entry.userId !== userId) throw notFound('抖音登录请求不存在或已过期，请重新连接')
    this.refreshLogin(userId, id, entry)
    return entry.value
  }

  private refreshLogin(userId: string, id: string, entry: LoginEntry): void {
    if (this.closed || !entry.attempt || entry.polling || !['waiting', 'scanned'].includes(entry.value.status)) return
    const attempt = entry.attempt
    entry.polling = (async () => {
      try {
        const result = await attempt.poll()
        if (this.logins.get(id) !== entry) throw notFound('抖音登录已取消')
        if (result.status === 'connected') {
          if (!result.state || !result.identity) throw new ApiError(502, 'douyin_login_failed', '抖音没有返回有效登录会话，请重试')
          this.save(userId, result.state, result.identity)
        }
        entry.value = { ...entry.value, status: result.status, qrCode: result.qrCode, message: result.message }
      } catch (error) {
        entry.value = { ...entry.value, status: 'failed', qrCode: null, message: error instanceof ApiError ? error.message : '读取抖音登录状态失败，请重新连接' }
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
      this.database.deleteDouyinAccount(userId)
    } finally { this.active.delete(userId) }
  }

  private async image(userId: string, mediaId: string): Promise<PublisherImage> {
    const media = this.database.getMedia(userId, mediaId)
    if (!media || !UPLOAD_FILENAME_PATTERN.test(media.filename)) throw notFound('图片不存在或无权访问，请重新上传')
    if (media.kind !== 'image' || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(media.mimeType) || media.size > 10 * 1024 * 1024) throw new ApiError(400, 'douyin_image_invalid', '抖音图片请使用 10 MB 以内的 JPG、PNG、GIF 或 WebP')
    try { return { ...publisherImage(await readFile(path.join(this.config.uploadsDir, media.filename)), true), name: media.filename } }
    catch { throw new ApiError(400, 'douyin_image_invalid', '图片文件丢失、格式无效或超过 10 MB，请重新上传') }
  }

  private async article(userId: string, input: DouyinPublishInput, _baseUrl?: string): Promise<DouyinArticle> {
    const record = this.database.getRender(userId, input.renderId), render = record?.results.find(result => result.platform === 'douyin')
    if (!record || !render) throw notFound('抖音排版不存在，请先生成排版')
    const content = this.database.getContentDetail(userId, record.contentId)
    if (!content || content.deletedAt) throw new ApiError(400, 'douyin_content_deleted', '原文已删除，请先恢复')
    if (render.sourceUpdatedAt && render.sourceUpdatedAt !== content.updatedAt) throw new ApiError(409, 'douyin_render_stale', '原文已修改，请重新生成排版')
    const title = render.title.trim(), body = (render.text || '').trim()
    if (!title || Array.from(title).length > 30) throw new ApiError(400, 'douyin_title_invalid', '抖音标题需要 1–30 个字')
    if (!body.trim() || Array.from(body).length > 1000) throw new ApiError(400, 'douyin_body_invalid', '正文和话题合计需要 1–1000 个字')
    const images = new Map<string, PublisherImage>()
    if (input.videoMediaId) {
      if (input.imageMediaIds?.length) throw new ApiError(400, 'douyin_media_invalid', '视频和图片不能同时发布')
      const media = this.database.getMedia(userId, input.videoMediaId)
      if (!media || media.kind !== 'video' || media.mimeType !== 'video/mp4' || !UPLOAD_FILENAME_PATTERN.test(media.filename) || media.size > 200 * 1024 * 1024) throw new ApiError(400, 'douyin_video_invalid', '请选择自己上传的 200 MB 以内 MP4 视频')
      let buffer: Buffer
      try { buffer = await readFile(path.join(this.config.uploadsDir, media.filename)) }
      catch { throw new ApiError(400, 'douyin_video_invalid', '视频文件丢失，请重新上传') }
      if (buffer.length > 200 * 1024 * 1024 || buffer.subarray(4, 8).toString() !== 'ftyp') throw new ApiError(400, 'douyin_video_invalid', '无效的 MP4 视频')
      return { title, body, mode: input.mode === 'draft' ? 'draft' : 'publish', images, video: { name: media.filename, mimeType: media.mimeType, buffer } }
    }
    if (!input.imageMediaIds?.length || input.imageMediaIds.length > 35) throw new ApiError(400, 'douyin_images_invalid', '请选择 1–35 张图片或一个视频')
    for (const [index, id] of input.imageMediaIds.entries()) images.set(String(index), await this.image(userId, id))
    return { title, body, mode: input.mode === 'draft' ? 'draft' : 'publish', images }
  }

  list(userId: string): DouyinPublication[] { return this.database.listDouyinPublications(userId) }
  get(userId: string, id: string): DouyinPublication {
    const value = this.database.getDouyinPublication(userId, id)
    if (!value) throw notFound('抖音发布记录不存在')
    return value
  }

  async remove(userId: string, id: string): Promise<PublicationDeletion> {
    this.idle(userId)
    const current = this.get(userId, id)
    if (current.status === 'running') throw new ApiError(409, 'douyin_delete_busy', '抖音任务正在处理，请等待完成后再删除')
    if (current.status === 'uncertain') throw new ApiError(409, 'douyin_delete_uncertain', '请先核实这条抖音任务的结果，再删除发布记录')
    if (current.status === 'published') throw new ApiError(409, 'douyin_delete_published', '抖音当前只支持直接发布，没有草稿；已发布作品请到抖音创作者中心处理')
    if (!this.database.deleteDouyinPublication(userId, id)) throw notFound('抖音发布记录不存在')
    return { ok: true, remoteDeleted: false }
  }

  async resolve(userId: string, id: string, input: DouyinResolveInput): Promise<DouyinPublication> {
    this.idle(userId)
    const current = this.get(userId, id)
    if (current.status !== 'uncertain') throw new ApiError(409, 'douyin_resolution_stale', '任务状态已变化，请刷新后再操作')
    this.active.add(userId)
    let handedOff = false
    try {
      if (input.action === 'check') {
        const state = this.state(userId)
        this.database.updateDouyinPublication(userId, id, { status: 'running', message: '正在重新核实抖音发布结果' })
        const task = this.recheck(userId, id, state, current)
        this.jobs.set(id, task); handedOff = true
        void task.finally(() => { this.jobs.delete(id); this.active.delete(userId) }).catch(() => {})
        return this.get(userId, id)
      }
      let values: Pick<DouyinPublication, 'status' | 'message' | 'url' | 'remoteId'>
      if (input.action === 'not_published') {
        values = { status: 'failed', message: '用户已核实未发布，已解除限制；再次提交将创建新的笔记', url: current.url, remoteId: current.remoteId }
      } else {
        let url: URL
        try { url = new URL(input.articleUrl || '') } catch { throw new ApiError(400, 'douyin_article_url', '请填写已发布的抖音笔记链接') }
        const match = url.pathname.match(/^\/video\/(\d{10,30})\/?$/)
        if (url.protocol !== 'https:' || url.hostname !== 'www.douyin.com' || url.port || url.username || url.password || !match) throw new ApiError(400, 'douyin_article_url', '请填写 https://www.douyin.com/video/作品编号 格式的笔记链接')
        values = { status: 'published', message: '用户已人工核实笔记发布成功，并关联笔记链接', remoteId: match[1], url: `https://www.douyin.com/video/${match[1]}` }
      }
      const result = this.database.resolveDouyinPublication(userId, id, input.action, values)
      if (!result) throw new ApiError(409, 'douyin_resolution_stale', '任务状态已变化，请刷新后再操作')
      return result
    } finally { if (!handedOff) this.active.delete(userId) }
  }

  private async recheck(userId: string, id: string, state: PublisherStorageState, current: DouyinPublication): Promise<void> {
    try {
      const result = current.remoteId ? await this.driver.checkPublication(state, current.remoteId, current.title) : { status: 'unknown', url: null, message: '没有可核对的远端编号，请在抖音后台核实后选择人工核实结果' }
      this.database.resolveDouyinPublication(userId, id, 'check', { status: result.status === 'published' ? 'published' : 'uncertain', message: result.message, url: result.url || current.url, remoteId: current.remoteId })
    } catch (error) {
      this.expire(userId, error)
      this.database.resolveDouyinPublication(userId, id, 'check', { status: 'uncertain', message: error instanceof ApiError ? error.message : '自动核实未完成，请稍后重试或填写人工核实结果', url: current.url, remoteId: current.remoteId })
    }
  }

  async publish(userId: string, input: DouyinPublishInput, baseUrl?: string): Promise<DouyinPublication> {
    this.idle(userId)
    if ([...this.logins.values()].some(entry => entry.userId === userId && ['waiting', 'scanned'].includes(entry.value.status))) throw new ApiError(409, 'douyin_busy', '请先完成抖音扫码登录')
    this.active.add(userId)
    let handedOff = false
    try {
      if (this.database.hasUncertainDouyinPublication(userId)) throw new ApiError(409, 'douyin_result_uncertain', '请先核实所有结果待确认的任务，再提交新的发布')
      const state = this.state(userId)
      const account = this.database.getDouyinAccount(userId)
      if (!account) throw new ApiError(409, 'douyin_session_expired', '请先在系统中扫码登录抖音')
      const checked: Awaited<ReturnType<DouyinDriver['checkSession']>> = { state, identity: { accountId: account.accountId, name: account.name || '抖音用户' } }
      const article = await this.article(userId, input, baseUrl)
      const hash = createHash('sha256').update(JSON.stringify({ account: account.accountId, contentId: this.database.getRender(userId, input.renderId)?.contentId, title: article.title, body: article.body, mode: input.mode }))
      for (const [src, image] of article.images) hash.update(src).update(image.buffer)
      if (article.video) hash.update(article.video.buffer)
      const idempotencyKey = hash.digest('hex'), previous = this.database.findDouyinPublication(userId, idempotencyKey)
      if (previous && previous.status !== 'failed') return previous
      this.actions.assertPublish(userId)
      const publication = previous ?? this.database.createDouyinPublication(userId, { renderId: input.renderId, title: article.title, mode: input.mode, idempotencyKey })
      this.database.updateDouyinPublication(userId, publication.id, { status: 'running', message: '正在准备抖音正文及图片' })
      const task = this.run(userId, publication.id, checked, article)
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
    const account = this.database.getDouyinAccount(userId)
    if (account && error instanceof ApiError && error.code === 'douyin_session_expired') this.database.saveDouyinAccount(userId, { ...account, status: 'expired', checkedAt: now() })
  }

  private async run(userId: string, id: string, checked: Awaited<ReturnType<DouyinDriver['checkSession']>>, article: DouyinArticle): Promise<void> {
    try {
      const result = await this.driver.publish(checked.state, article, progress => { this.database.updateDouyinPublication(userId, id, progress) })
      this.save(userId, result.state, checked.identity)
      this.database.updateDouyinPublication(userId, id, result)
    } catch (error) {
      this.expire(userId, error)
      const uncertain = !(error instanceof ApiError) || error.code === 'douyin_result_uncertain'
      this.database.updateDouyinPublication(userId, id, { status: uncertain ? 'uncertain' : 'failed', message: error instanceof ApiError ? error.message : '操作中断，请先核对抖音后台，避免重复发布' })
      if (uncertain) this.verifier.schedule(userId, id)
    }
  }

  async close(): Promise<void> {
    this.closed = true
    this.verifier.close()
    const pending = [...this.logins.values()].flatMap(entry => [entry.preparing, entry.polling].filter(value => value !== undefined))
    for (const entry of this.logins.values()) { clearTimeout(entry.timer); await entry.attempt?.close().catch(() => {}) }
    this.logins.clear()
    await this.driver.close()
    await Promise.allSettled([...pending, ...this.jobs.values(), ...this.checks.values()])
  }
}
