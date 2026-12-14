import type { PublicationReconcileResult } from '../../shared/types'

/** A published record is only ever verified from the platform's own view. */
export type VerifiablePublication = {
  id: string
  title: string
  remoteId: string | null
  url: string | null
  createdAt: string
}

export type PublicationCheck = {
  status: 'published' | 'draft' | 'missing' | 'unknown'
  url: string | null
  remoteId?: string | null
  message: string
}

export type VerificationPlatform =
  | 'wechat' | 'wechatpic' | 'zhihu' | 'weibo' | 'toutiao' | 'baijiahao'
  | 'douban' | 'juejin' | 'csdn' | 'jianshu' | 'v2ex' | 'bilibili'
  | 'douyin' | 'xiaohongshu' | 'sspai' | 'blog'

const TABLES: Record<VerificationPlatform, string> = {
  wechat: 'wechat_publications',
  wechatpic: 'wechatpic_publications',
  zhihu: 'zhihu_publications',
  weibo: 'weibo_publications',
  toutiao: 'toutiao_publications',
  baijiahao: 'baijiahao_publications',
  douban: 'douban_publications',
  juejin: 'juejin_publications',
  csdn: 'csdn_publications',
  jianshu: 'jianshu_publications',
  v2ex: 'v2ex_publications',
  bilibili: 'bilibili_publications',
  douyin: 'douyin_publications',
  xiaohongshu: 'xiaohongshu_publications',
  sspai: 'sspai_publications',
  blog: 'blog_publications',
}

/** Only table names from this closed map are ever interpolated into SQL. */
export function publicationTable(platform: VerificationPlatform): string {
  return TABLES[platform]
}

const RECONCILE_INTERVAL = 20 * 60_000
const RECONCILE_DELAY = 90_000
const RECONCILE_COOLDOWN = 60_000
const RECONCILE_LIMIT = 10

type Options = {
  platform: VerificationPlatform
  label: string
  users: () => string[]
  hasAccount: (userId: string) => boolean
  busy: (userId: string) => boolean
  list: (userId: string, ids: string[] | undefined) => VerifiablePublication[]
  check: (userId: string, records: VerifiablePublication[]) => Promise<PublicationCheck[]>
  resolve: (userId: string, record: VerifiablePublication, result: PublicationCheck, message: string) => boolean
  /** Optional: platforms that stop at a draft (公众号贴图) verify that state instead. */
  resolveDraft?: (userId: string, record: VerifiablePublication, result: PublicationCheck, message: string) => boolean
  note: (userId: string, record: VerifiablePublication, message: string) => void
  onError?: (error: unknown) => void
  limit?: number
  intervalMs?: number
  delayMs?: number
  cooldownMs?: number
}

/**
 * Periodically re-checks "结果待核实" publications against the platform.
 *
 * Verification is deliberately read-only: a confirmed record is marked
 * published, everything else stays uncertain with the newest message. Nothing
 * in this class can resubmit a publication.
 */
export class PublicationVerifier {
  private readonly running = new Map<string, Promise<PublicationReconcileResult>>()
  private readonly verifiedAt = new Map<string, number>()
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()
  private readonly sweeper: ReturnType<typeof setInterval>
  private closed = false

  constructor(private readonly options: Options) {
    this.sweeper = setInterval(() => this.sweep(), options.intervalMs ?? RECONCILE_INTERVAL)
    this.sweeper.unref()
    // After a restart, finish verification left over from an interrupted
    // deployment without waiting for the user to open the publishing page.
    const initial = setTimeout(() => {
      this.timers.delete(initial)
      this.sweep()
    }, options.delayMs ?? RECONCILE_DELAY)
    initial.unref()
    this.timers.add(initial)
  }

  reconcile(userId: string, options: { ids?: string[]; manual?: boolean } = {}): Promise<PublicationReconcileResult> {
    if (this.closed) return Promise.resolve(this.outcome(0, 0, 0, true, `${this.options.label}服务正在停止，请稍后重试`))
    const running = this.running.get(userId)
    if (running) {
      // A per-record retry must not be dropped just because another batch is
      // already running; run it after the current batch settles.
      if (!options.ids?.length) return running
      return running.catch(() => undefined).then(() => this.reconcile(userId, options))
    }
    if (this.options.busy(userId)) {
      return Promise.resolve(this.outcome(0, 0, 0, true, `${this.options.label}操作正在进行，完成后会自动核实`))
    }
    if (!this.options.hasAccount(userId)) {
      return Promise.resolve(this.outcome(0, 0, 0, true, `请先连接${this.options.label}账号，再核实发布结果`))
    }
    const candidates = this.options.list(userId, options.ids?.length ? options.ids : undefined)
    if (!candidates.length) return Promise.resolve(this.outcome(0, 0, 0, false, `没有待核实的${this.options.label}发布记录`))
    if (!options.manual && !options.ids?.length && Date.now() - (this.verifiedAt.get(userId) ?? 0) < (this.options.cooldownMs ?? RECONCILE_COOLDOWN)) {
      return Promise.resolve(this.outcome(0, 0, candidates.length, true, '刚刚自动核实过，稍后会继续检查'))
    }
    const task = this.run(userId, candidates).finally(() => {
      this.verifiedAt.set(userId, Date.now())
      this.running.delete(userId)
    })
    this.running.set(userId, task)
    return task
  }

  /** Schedule one record for verification shortly after a publish. */
  schedule(userId: string, id?: string): void {
    if (this.closed) return
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      void this.reconcile(userId, id ? { ids: [id] } : {}).catch((error) => this.options.onError?.(error))
    }, this.options.delayMs ?? RECONCILE_DELAY)
    timer.unref()
    this.timers.add(timer)
  }

  close(): void {
    this.closed = true
    clearInterval(this.sweeper)
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
  }

  private async run(userId: string, candidates: VerifiablePublication[]): Promise<PublicationReconcileResult> {
    try {
      const results = await this.options.check(userId, candidates)
      let published = 0
      for (const [index, record] of candidates.entries()) {
        const result = results[index]
        if (!result) continue
        if (result.status === 'published') {
          const message = /^已(?:重新)?核实|^已自动核实/.test(result.message) ? result.message : `已自动核实：${result.message}`
          if (this.options.resolve(userId, record, result, message)) published += 1
        } else if (result.status === 'draft' && this.options.resolveDraft) {
          const message = /^已(?:重新)?核实|^已自动核实/.test(result.message) ? result.message : `已自动核实：${result.message}`
          if (this.options.resolveDraft(userId, record, result, message)) published += 1
        } else if (result.message) {
          this.options.note(userId, record, result.message)
        }
      }
      const remaining = candidates.length - published
      return this.outcome(candidates.length, published, remaining, false, published
        ? `已自动核实 ${published} 条${this.options.label}发布记录`
        : `已检查 ${candidates.length} 条${this.options.label}发布记录，暂未确认新的结果`)
    } catch (error) {
      this.options.onError?.(error)
      const message = error instanceof Error && error.message ? error.message : '自动核实未完成，请稍后重试或填写人工核实结果'
      return this.outcome(0, 0, candidates.length, false, message)
    }
  }

  private sweep(): void {
    if (this.closed) return
    for (const userId of this.options.users()) {
      if (!this.options.hasAccount(userId) || this.options.busy(userId)) continue
      void this.reconcile(userId).catch((error) => this.options.onError?.(error))
    }
  }

  private outcome(checked: number, published: number, remaining: number, skipped: boolean, message: string): PublicationReconcileResult {
    return { checked, published, remaining, skipped, message }
  }
}
