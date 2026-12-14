import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { load } from 'cheerio'
import type { PublicationDeletion, PublicationReconcileResult, WechatAccount, WechatLogin, WechatPublication, WechatPublishInput } from '../../shared/types'
import type { AppConfig } from './config'
import type { Database } from './db'
import { ApiError, notFound } from './errors'
import { PlatformActionGuard } from './platform-actions'
import { UPLOAD_FILENAME_PATTERN } from './upload'
import { downloadWechatImage } from './wechat-image'
import { normalizeWechatCaptions, normalizeWechatLists } from './renderers/wechat'
import { normalizeFigureCaptions } from './renderers/figure-captions'
import type { WechatBrowserDriver, WechatLoginAttempt, WechatStorageState } from './wechat-browser'
import { PublicationVerifier, type PublicationCheck, type VerifiablePublication } from './publication-verification'
import { loadPublisherKey, encryptPublisherSession, decryptPublisherSession } from './publisher-session'

const LOGIN_TTL = 5 * 60_000
const LOGIN_POLL_INTERVAL = 2_500
const now = () => new Date().toISOString()

// A separate key preserves platform sessions when the application's JWT secret rotates.
export function loadWechatKey(dataDir: string): Buffer {
  return loadPublisherKey(dataDir, 'wechat')
}

export function encryptWechatSession(state: WechatStorageState, key: Buffer, userId: string): string {
  return encryptPublisherSession(state, key, userId)
}

export function decryptWechatSession(value: string, key: Buffer, userId: string): WechatStorageState {
  return decryptPublisherSession(value, key, userId)
}

type LoginEntry = { userId: string; value: WechatLogin; attempt: WechatLoginAttempt; timer: ReturnType<typeof setTimeout>; ticker?: ReturnType<typeof setInterval>; polling?: Promise<WechatLogin> }
type Article = Parameters<WechatBrowserDriver['publish']>[1]
type PreparedArticle = Article & { externalImages: string[] }

export class WechatService {
  private readonly key: Buffer
  private readonly logins = new Map<string, LoginEntry>()
  private readonly jobs = new Map<string, Promise<void>>()
  private readonly activeUsers = new Set<string>()
  private readonly startingLogins = new Set<string>()
  private readonly checks = new Map<string, Promise<WechatAccount>>()
  private readonly actions: PlatformActionGuard
  private readonly qrCodes = new Map<string, string>()
  private readonly verifier: PublicationVerifier
  private closed = false

  constructor(private readonly database: Database, private readonly config: AppConfig, private readonly driver: WechatBrowserDriver) {
    this.key = loadWechatKey(config.dataDir)
    this.actions = new PlatformActionGuard(database, 'wechat')
    this.verifier = new PublicationVerifier({
      platform: 'wechat',
      label: '微信公众号',
      users: () => database.listUncertainPublicationUsers('wechat'),
      hasAccount: userId => database.getWechatAccount(userId)?.status === 'connected',
      busy: userId => this.activeUsers.has(userId) || this.startingLogins.has(userId),
      list: (userId, ids) => (ids?.length
        ? ids.map(id => database.getUncertainPublication('wechat', userId, id))
        : database.listUncertainPublications('wechat', userId, 10)
      ).filter((item): item is VerifiablePublication => !!item && item.remoteId !== null),
      check: (userId, records) => this.checkMany(userId, records),
      resolve: (userId, record, result, message) => {
        if (!database.getWechatPublication(userId, record.id)) return false
        database.updateWechatPublication(userId, record.id, { status: 'published', message, url: result.url || record.url, remoteId: result.remoteId || record.remoteId })
        return true
      },
      note: (userId, record, message) => { database.updateWechatPublication(userId, record.id, { message }) },
    })
  }

  async reconcile(userId: string, options: { ids?: string[]; manual?: boolean } = {}): Promise<PublicationReconcileResult> {
    return this.verifier.reconcile(userId, options)
  }

  private async checkMany(userId: string, records: VerifiablePublication[]): Promise<PublicationCheck[]> {
    const state = this.readState(userId)
    const results: PublicationCheck[] = []
    for (const record of records) {
      const current = this.database.getWechatPublication(userId, record.id)
      if (!current?.remoteId || current.mode !== 'publish') {
        results.push({ status: 'unknown', url: null, message: '这条记录没有可核对的发表编号，请到公众号后台确认后手动处理' })
        continue
      }
      try {
        const result = await this.driver.checkPublication(state, current.remoteId)
        this.saveState(userId, result.state)
        results.push({ status: result.status, url: result.url, message: result.message })
      } catch (error) {
        if (error instanceof ApiError && error.code === 'wechat_session_expired') {
          const account = this.database.getWechatAccount(userId)
          if (account) this.database.saveWechatAccount(userId, { ...account, status: 'expired', checkedAt: now() })
        }
        results.push({ status: 'unknown', url: null, message: error instanceof ApiError ? error.message : '自动核实未完成，请稍后重试' })
      }
    }
    return results
  }

  private assertIdle(userId: string): void {
    if (this.closed) throw new ApiError(503, 'wechat_unavailable', '公众号服务正在停止，请稍后重试')
    if (this.activeUsers.has(userId) || this.startingLogins.has(userId)) throw new ApiError(409, 'wechat_busy', '公众号操作正在进行，请等待完成')
  }

  private readState(userId: string): WechatStorageState {
    const account = this.database.getWechatAccount(userId)
    if (!account || account.status === 'expired') throw new ApiError(409, 'wechat_session_expired', '请先扫码登录微信公众号')
    try { return decryptWechatSession(account.encryptedSession, this.key, userId) }
    catch {
      this.database.saveWechatAccount(userId, { ...account, status: 'expired', checkedAt: now() })
      throw new ApiError(409, 'wechat_session_expired', '公众号会话无法恢复，请重新扫码登录')
    }
  }

  private saveState(userId: string, state: WechatStorageState, name?: string): void {
    if (this.closed) return
    this.database.saveWechatAccount(userId, {
      encryptedSession: encryptWechatSession(state, this.key, userId),
      name: name ?? this.database.getWechatAccount(userId)?.name ?? null,
      status: 'connected', checkedAt: now(),
    })
  }

  async account(userId: string, force = false): Promise<WechatAccount> {
    const current = this.database.getWechatAccount(userId)
    if (!current) return { status: 'disconnected', name: null, checkedAt: null }
    if (!force || current.status === 'expired' || this.activeUsers.has(userId) || this.startingLogins.has(userId)) {
      return { status: current.status, name: current.name, checkedAt: current.checkedAt }
    }
    if (!this.actions.allowSessionCheck(userId)) return { status: current.status, name: current.name, checkedAt: current.checkedAt }
    const pending = this.checks.get(userId)
    if (pending) return pending
    const check = (async (): Promise<WechatAccount> => {
      try {
        const checked = await this.driver.checkSession(this.readState(userId))
        // A disconnect during a read-only status check must not restore deleted credentials.
        const latest = this.database.getWechatAccount(userId)
        if (!latest) return { status: 'disconnected', name: null, checkedAt: null }
        if (latest.encryptedSession !== current.encryptedSession) return { status: latest.status, name: latest.name, checkedAt: latest.checkedAt }
        this.saveState(userId, checked.state, checked.name)
        return { status: 'connected', name: checked.name, checkedAt: now() }
      } catch (error) {
        if (error instanceof ApiError && error.code === 'wechat_session_expired' && this.database.getWechatAccount(userId)?.encryptedSession === current.encryptedSession) {
          this.database.saveWechatAccount(userId, { ...current, status: 'expired', checkedAt: now() })
          return { status: 'expired', name: current.name, checkedAt: now() }
        }
        throw error
      }
    })().finally(() => this.checks.delete(userId))
    this.checks.set(userId, check)
    return check
  }

  async startLogin(userId: string): Promise<WechatLogin> {
    this.assertIdle(userId)
    this.actions.assertLogin(userId)
    this.startingLogins.add(userId)
    try {
      for (const [id, entry] of this.logins) {
        if (entry.userId !== userId) continue
        this.logins.delete(id)
        clearTimeout(entry.timer)
        this.stopTicker(entry)
        await entry.attempt.close().catch(() => {})
      }
      const pendingLogins = [...this.logins.values()].filter((entry) => ['waiting', 'scanned'].includes(entry.value.status)).length
      if (pendingLogins + this.startingLogins.size > 8) throw new ApiError(503, 'wechat_busy', '当前扫码登录较多，请稍后重试')
      const attempt = await this.driver.beginLogin()
      const id = randomUUID()
      const value: WechatLogin = { id, status: 'waiting', qrCode: null, message: '请用管理员微信扫码，并在手机上选择公众号', expiresAt: new Date(Date.now() + LOGIN_TTL).toISOString() }
      let entry: LoginEntry
      const timer = setTimeout(() => {
        if (this.logins.get(id) !== entry) return
        this.stopTicker(entry)
        entry.value = { ...entry.value, status: 'expired', qrCode: null, message: '二维码已过期，请重新登录' }
        void attempt.close().catch(() => {})
        this.logins.delete(id)
      }, LOGIN_TTL)
      timer.unref?.()
      entry = { userId, value, attempt, timer }
      this.logins.set(id, entry)
      // Every login must finish server-side: the browser tab can be refreshed,
      // closed or navigated away while the administrator is still confirming the
      // account on the phone, and a confirmation that arrives later must still be
      // stored instead of silently dropped.
      entry.ticker = setInterval(() => { void this.followLogin(entry) }, LOGIN_POLL_INTERVAL)
      entry.ticker.unref?.()
      return await this.pollLogin(userId, id)
    } finally { this.startingLogins.delete(userId) }
  }

  async pollLogin(userId: string, id: string): Promise<WechatLogin> {
    const entry = this.logins.get(id)
    if (!entry || entry.userId !== userId) throw notFound('登录请求不存在或已过期，请重新扫码')
    if (!['waiting', 'scanned'].includes(entry.value.status)) return entry.value
    if (entry.polling) return entry.polling
    entry.polling = (async () => {
      try {
        const result = await entry.attempt.poll()
        if (this.logins.get(id) !== entry) throw notFound('登录已取消，请重新扫码')
        entry.value = { ...entry.value, status: result.status, qrCode: result.qrCode, message: result.message }
        if (result.status === 'connected') {
          if (!result.state) throw new ApiError(502, 'wechat_login_failed', '微信没有返回有效会话，请重新扫码')
          this.saveState(userId, result.state, result.name)
        }
        if (!['waiting', 'scanned'].includes(result.status)) {
          this.stopTicker(entry)
          await entry.attempt.close()
        }
      } catch (error) {
        entry.value = { ...entry.value, status: 'failed', qrCode: null, message: error instanceof ApiError ? error.message : '读取登录状态失败，请刷新二维码重试' }
        this.stopTicker(entry)
        await entry.attempt.close().catch(() => {})
      }
      return entry.value
    })().finally(() => { entry.polling = undefined })
    return entry.polling
  }

  /** The newest attempt still waiting for the phone, so a reloaded page can resume it. */
  pendingLogin(userId: string): WechatLogin | null {
    let latest: WechatLogin | null = null
    for (const entry of this.logins.values()) {
      if (entry.userId === userId && ['waiting', 'scanned'].includes(entry.value.status)) latest = entry.value
    }
    return latest
  }

  private stopTicker(entry: LoginEntry): void {
    if (!entry.ticker) return
    clearInterval(entry.ticker)
    entry.ticker = undefined
  }

  /** Completes a scan without a browser tab; the phone may confirm long after the page was left. */
  private async followLogin(entry: LoginEntry): Promise<void> {
    if (this.logins.get(entry.value.id) !== entry || !['waiting', 'scanned'].includes(entry.value.status)) {
      this.stopTicker(entry)
      return
    }
    try { await this.pollLogin(entry.userId, entry.value.id) } catch { this.stopTicker(entry) }
  }

  async disconnect(userId: string): Promise<void> {
    this.assertIdle(userId)
    for (const [id, entry] of this.logins) {
      if (entry.userId !== userId) continue
      this.logins.delete(id)
      clearTimeout(entry.timer)
      this.stopTicker(entry)
      await entry.attempt.close().catch(() => {})
    }
    this.database.deleteWechatAccount(userId)
  }

  private async mediaFile(userId: string, mediaId: string): Promise<Article['cover']> {
    const media = this.database.getMedia(userId, mediaId)
    if (!media) throw notFound('图片不存在或无权访问，请重新上传')
    if (media.kind !== 'image' || !['image/jpeg', 'image/png', 'image/gif'].includes(media.mimeType)) {
      throw new ApiError(400, 'wechat_image_type', '公众号图片请使用 JPG、PNG 或 GIF 格式')
    }
    if (media.size > 10 * 1024 * 1024) throw new ApiError(400, 'wechat_image_size', '公众号图片不能超过 10 MB')
    if (!UPLOAD_FILENAME_PATTERN.test(media.filename)) throw notFound('图片路径无效')
    try {
      const buffer = await readFile(path.join(this.config.uploadsDir, media.filename))
      if (buffer.length > 10 * 1024 * 1024) throw new ApiError(400, 'wechat_image_size', '公众号图片不能超过 10 MB')
      return { name: media.filename, mimeType: media.mimeType, buffer }
    } catch (error) {
      if (error instanceof ApiError) throw error
      throw new ApiError(400, 'wechat_image_missing', '图片文件已丢失，请重新上传')
    }
  }

  private async article(userId: string, input: WechatPublishInput, baseUrl?: string): Promise<PreparedArticle> {
    const record = this.database.getRender(userId, input.renderId)
    const render = record?.results.find((item) => item.platform === 'wechat')
    if (!record || !render) throw notFound('公众号渲染记录不存在')
    const content = this.database.getContentDetail(userId, record.contentId)
    if (!content || content.deletedAt) throw new ApiError(400, 'wechat_content_deleted', '原文已删除，请先恢复内容')
    if (render.sourceUpdatedAt && render.sourceUpdatedAt !== content.updatedAt) throw new ApiError(409, 'wechat_render_stale', '原文已修改，请重新生成公众号排版后发布')
    const title = render.title.trim()
    const $ = load(render.html, {}, false)
    normalizeWechatLists($)
    normalizeFigureCaptions($)
    normalizeWechatCaptions($)
    if (!title || Array.from(title).length > 64) throw new ApiError(400, 'wechat_title_invalid', '公众号标题需要 1–64 个字')
    if (!$('*').text().trim()) throw new ApiError(400, 'wechat_body_empty', '请先填写公众号正文')
    if (Buffer.byteLength(render.html) > 1024 * 1024) throw new ApiError(400, 'wechat_body_size', '公众号正文 HTML 不能超过 1 MB')
    if ($('video,audio,iframe').length || render.videos.length) throw new ApiError(400, 'wechat_video_unsupported', '请先移除视频或音频；当前自动发布支持图文文章')
    if ($('img').length > 100) throw new ApiError(400, 'wechat_image_count', '公众号正文最多支持 100 张图片')
    const cover = await this.mediaFile(userId, input.coverMediaId)
    const images: Article['images'] = new Map()
    const externalImages: string[] = []
    for (const element of $('img').toArray()) {
      const src = $(element).attr('src') || ''
      $(element).removeAttr('srcset')
      if (images.has(src) || externalImages.includes(src)) continue
      let url: URL
      try { url = new URL(src, 'https://multipush.invalid') } catch { throw new ApiError(400, 'wechat_image_invalid', '正文包含无效图片地址，请重新上传图片') }
      if (url.protocol === 'https:' && ['mmbiz.qpic.cn', 'mmbiz.qlogo.cn', 'mmecoa.com'].some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))) continue
      const allowedOrigin = this.config.publicBaseUrl || baseUrl
      const ownedOrigin = url.origin === 'https://multipush.invalid' || (allowedOrigin && url.origin === new URL(allowedOrigin).origin)
      const filename = ownedOrigin && url.pathname.startsWith('/uploads/') ? url.pathname.slice('/uploads/'.length) : ''
      if (!filename && (url.protocol === 'data:' || url.origin !== 'https://multipush.invalid' && !ownedOrigin)) {
        externalImages.push(src)
        continue
      }
      if (!UPLOAD_FILENAME_PATTERN.test(filename)) throw new ApiError(400, 'wechat_image_invalid', '正文包含无效图片地址，请重新上传图片')
      const media = this.database.getMediaByFilename(userId, filename)
      if (!media) throw notFound('正文图片不存在或无权访问，请在编辑器重新上传')
      images.set(src, await this.mediaFile(userId, media.id))
    }
    return { title, html: $.html(), author: input.author ?? Array.from(render.authorName ?? '').slice(0, 8).join(''), digest: input.digest ?? Array.from(render.meta.summary ?? '').slice(0, 120).join(''), sourceUrl: input.sourceUrl || '', cover, images, externalImages }
  }

  private withQr(publication: WechatPublication): WechatPublication {
    return { ...publication, qrCode: this.qrCodes.get(publication.id) ?? null }
  }

  list(userId: string): WechatPublication[] { return this.database.listWechatPublications(userId).map((item) => this.withQr(item)) }

  get(userId: string, id: string): WechatPublication {
    const publication = this.database.getWechatPublication(userId, id)
    if (!publication) throw notFound('发布记录不存在')
    return this.withQr(publication)
  }

  async remove(userId: string, id: string): Promise<PublicationDeletion> {
    this.assertIdle(userId)
    const publication = this.get(userId, id)
    if (['running', 'awaiting_confirmation'].includes(publication.status)) throw new ApiError(409, 'wechat_delete_busy', '公众号任务正在处理，请等待完成后再删除')
    if (publication.status === 'published') throw new ApiError(409, 'wechat_delete_published', '已发表的文章记录不能删除；如需删除文章请到公众号后台操作')
    if (publication.status === 'uncertain') throw new ApiError(409, 'wechat_delete_uncertain', '请先核实这条公众号任务的结果，再删除发布记录')
    this.activeUsers.add(userId)
    try {
      let remoteDeleted = false
      if (publication.mode === 'draft' && publication.remoteId) {
        try {
          const result = await this.driver.deleteDraft(this.readState(userId), publication.remoteId)
          this.saveState(userId, result.state)
          remoteDeleted = true
        } catch (error) {
          if (error instanceof ApiError && error.code === 'wechat_session_expired') {
            const account = this.database.getWechatAccount(userId)
            if (account) this.database.saveWechatAccount(userId, { ...account, status: 'expired', checkedAt: now() })
          }
          if (publication.status === 'draft') throw error
        }
      }
      if (!this.database.deleteWechatPublication(userId, id)) throw notFound('发布记录不存在')
      return { ok: true, remoteDeleted }
    } finally { this.activeUsers.delete(userId) }
  }

  async publish(userId: string, input: WechatPublishInput, baseUrl?: string): Promise<WechatPublication> {
    this.assertIdle(userId)
    if ([...this.logins.values()].some((entry) => entry.userId === userId && ['waiting', 'scanned'].includes(entry.value.status))) {
      throw new ApiError(409, 'wechat_busy', '请先完成公众号登录')
    }
    this.activeUsers.add(userId)
    let handedOff = false
    try {
      const state = this.readState(userId)
      const account = this.database.getWechatAccount(userId)
      if (!account) throw new ApiError(409, 'wechat_session_expired', '请先扫码登录微信公众号')
      const checked = { state, name: account.name || '微信公众号' }
      const article = await this.article(userId, input, baseUrl)
      const identity = checked.state.cookies.filter((cookie) => ['bizuin', 'data_bizuin', 'slave_user'].includes(cookie.name)).map((cookie) => `${cookie.name}=${cookie.value}`).sort()
      const idempotencyKey = createHash('sha256').update(JSON.stringify({ identity: identity.length ? identity : checked.name, contentId: this.database.getRender(userId, input.renderId)?.contentId, mode: input.mode, author: article.author, digest: article.digest, title: article.title, html: article.html, ...(article.sourceUrl ? { sourceUrl: article.sourceUrl } : {}) })).update(article.cover.buffer).digest('hex')
      const previous = this.database.findWechatPublication(userId, idempotencyKey)
      if (previous && previous.status !== 'failed') return this.withQr(previous)
      this.actions.assertPublish(userId)
      const publication = previous ?? this.database.createWechatPublication(userId, { renderId: input.renderId, title: article.title, mode: input.mode, idempotencyKey })
      if (previous?.remoteId) return this.withQr(previous)
      this.database.updateWechatPublication(userId, publication.id, { status: 'running', message: '正在上传图片并创建公众号草稿' })
      const task = this.runPublication(userId, publication.id, checked.state, article, input.mode)
      this.jobs.set(publication.id, task)
      handedOff = true
      void task.finally(() => { this.jobs.delete(publication.id); this.activeUsers.delete(userId); this.qrCodes.delete(publication.id) }).catch(() => {})
      return this.get(userId, publication.id)
    } catch (error) {
      if (error instanceof ApiError && error.code === 'wechat_session_expired') {
        const account = this.database.getWechatAccount(userId)
        if (account) this.database.saveWechatAccount(userId, { ...account, status: 'expired', checkedAt: now() })
      }
      throw error
    } finally { if (!handedOff) this.activeUsers.delete(userId) }
  }

  private async runPublication(userId: string, id: string, state: WechatStorageState, article: PreparedArticle, mode: WechatPublishInput['mode']): Promise<void> {
    try {
      for (const [index, src] of article.externalImages.entries()) {
        this.database.updateWechatPublication(userId, id, { status: 'running', message: `正在读取正文图片 ${index + 1}/${article.externalImages.length}，随后上传到微信` })
        const url = new URL(src, 'https://multipush.invalid')
        article.images.set(src, await downloadWechatImage(url.href))
      }
      const result = await this.driver.publish(state, article, mode, (update) => {
        const { qrCode, ...values } = update
        if (qrCode) this.qrCodes.set(id, qrCode)
        else if (qrCode === null) this.qrCodes.delete(id)
        this.database.updateWechatPublication(userId, id, values)
      })
      this.saveState(userId, result.state)
      this.database.updateWechatPublication(userId, id, { status: result.status, message: result.message, url: result.url, remoteId: result.remoteId })
      if (result.status === 'uncertain') this.verifier.schedule(userId, id)
    } catch (error) {
      const account = this.database.getWechatAccount(userId)
      if (error instanceof ApiError && error.code === 'wechat_session_expired' && account) this.database.saveWechatAccount(userId, { ...account, status: 'expired', checkedAt: now() })
      const knownRejection = error instanceof ApiError && ['wechat_session_expired', 'wechat_rejected', 'wechat_preparation_failed', 'wechat_browser_unavailable', 'wechat_publish_not_submitted', 'wechat_notification_unverified', 'wechat_image_download'].includes(error.code)
      this.database.updateWechatPublication(userId, id, {
        status: knownRejection ? 'failed' : 'uncertain',
        message: error instanceof ApiError ? error.message : '公众号操作中断，结果未确认。请到微信后台核实草稿与发表记录，避免重复发表。',
      })
      if (!knownRejection) this.verifier.schedule(userId, id)
    }
  }

  async close(): Promise<void> {
    this.closed = true
    this.verifier.close()
    for (const entry of this.logins.values()) { clearTimeout(entry.timer); this.stopTicker(entry); await entry.attempt.close().catch(() => {}) }
    this.logins.clear()
    await this.driver.close()
    await Promise.allSettled([...this.jobs.values(), ...this.checks.values()])
  }
}
