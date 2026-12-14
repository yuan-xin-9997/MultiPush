import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { ArrowRight, CheckCircle2, ExternalLink, FileText, LoaderCircle, LogOut, QrCode, RefreshCw, Send, ShieldCheck, Smartphone, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import type { MediaAsset, RenderListItem, RenderRecord, ZhihuAccount, ZhihuColumn, ZhihuLogin, ZhihuPublication, ZhihuResolveInput } from '@shared/types'
import { absoluteUrl, api, ApiError } from '@/lib/api'
import { getErrorMessage } from '@/lib/errors'
import { formatDateTime } from '@/lib/utils'
import Modal from '@/components/Modal'
import ConfirmDialog from '@/components/ConfirmDialog'
import SmsLoginModal from './SmsLoginModal'
import { useSmsLogin } from './useSmsLogin'

const labels: Record<ZhihuPublication['status'], string> = { running: '处理中', draft: '已保存草稿', published: '已发布', failed: '失败', uncertain: '结果待核实' }
const confirmingMessage = (message: string) => /正在自动确认|正在确认知乎发布|正在自动核实知乎/.test(message)
const statusLabel = (item: ZhihuPublication) => item.status === 'running' && confirmingMessage(item.message) ? '自动确认中' : labels[item.status]
const safeUrl = (value: string | null) => !!value && /^https:\/\/zhuanlan\.zhihu\.com\/p\/\d+(?:\/edit)?$/.test(value)

export default function ZhihuPublishPage() {
  const navigate = useNavigate(), [params, setParams] = useSearchParams(), selectedId = params.get('renderId') || ''
  const mounted = useRef(true)
  const [account, setAccount] = useState<ZhihuAccount | null>(null)
  const [renders, setRenders] = useState<RenderListItem[]>([])
  const [record, setRecord] = useState<RenderRecord | null>(null)
  const [recordLoading, setRecordLoading] = useState(false)
  const [cover, setCover] = useState<MediaAsset | null>(null)
  const [publications, setPublications] = useState<ZhihuPublication[]>([])
  const [columns, setColumns] = useState<ZhihuColumn[]>([])
  const [columnTitle, setColumnTitle] = useState('')
  const [columnsLoading, setColumnsLoading] = useState(false)
  const [login, setLogin] = useState<ZhihuLogin | null>(null)
  const [loginOpen, setLoginOpen] = useState(false)
  const [loginBusy, setLoginBusy] = useState(false)
  const [loginError, setLoginError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [refreshing, setRefreshing] = useState(true)
  const [verifying, setVerifying] = useState(false)
  const [error, setError] = useState('')
  const [confirmation, setConfirmation] = useState<'publish' | 'disconnect' | null>(null)
  const [resolveItem, setResolveItem] = useState<ZhihuPublication | null>(null)
  const [resolveChoice, setResolveChoice] = useState<'not_published' | 'published' | null>(null)
  const [resolveUrl, setResolveUrl] = useState('')
  const [resolveBusy, setResolveBusy] = useState(false)
  const [resolveError, setResolveError] = useState('')
  const smsLogin = useSmsLogin({
    platform: 'zhihu',
    onConnected: (login) => {
      setAccount({ status: 'connected', name: login.name || '知乎账号', checkedAt: new Date().toISOString() })
      setLogin(null)
      setLoginError('')
      setLoginBusy(false)
      setLoginOpen(false)
      toast.success('知乎已连接，登录状态已保存')
    },
  })
  const [deleteTarget, setDeleteTarget] = useState<ZhihuPublication | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const article = record?.results.find(result => result.platform === 'zhihu')
  const pin = article?.previewMode === 'pin'
  const processing = publications.some(item => item.status === 'running')
  const busy = submitting || uploading || processing || resolveBusy || verifying
  const confirmingItems = publications.filter(item => item.status === 'running' && confirmingMessage(item.message))
  const confirming = confirmingItems[0] ?? null
  const uncertainTotal = publications.filter(item => item.status === 'uncertain').length
  const uncertainItems = publications.filter(item => item.renderId === selectedId && item.status === 'uncertain')
  const uncertain = uncertainItems.length > 0
  const ready = account?.status === 'connected' && !!article && !busy && !recordLoading && !uncertain
  const verifyingRef = useRef(false)
  const autoChecked = useRef(false)
  const pendingUncertain = useRef(0)

  const refresh = useCallback(async (force = false) => {
    setRefreshing(true)
    const results = await Promise.allSettled([api.zhihu.account(force ? { refresh: true } : undefined), api.renders.list(), api.zhihu.listPublications()])
    if (!mounted.current) return
    const [a, r, p] = results
    if (a.status === 'fulfilled') setAccount(a.value.account)
    if (r.status === 'fulfilled') setRenders(r.value.renders.filter(item => item.platforms.includes('zhihu')))
    if (p.status === 'fulfilled') setPublications(p.value.publications)
    const failure = results.find(result => result.status === 'rejected')
    if (failure?.status === 'rejected') setError(getErrorMessage(failure.reason))
    setRefreshing(false)
  }, [])
  useEffect(() => { mounted.current = true; void refresh(); return () => { mounted.current = false } }, [refresh])
  useEffect(() => {
    if (!selectedId && renders.length) setParams({ platform: 'zhihu', renderId: renders[0].id }, { replace: true })
  }, [selectedId, renders, setParams])
  useEffect(() => {
    if (account?.status !== 'connected') { setColumns([]); setColumnTitle(''); return }
    let cancelled = false
    setColumnsLoading(true)
    api.zhihu.columns()
      .then(result => { if (!cancelled) setColumns(result.columns) })
      .catch(cause => { if (!cancelled) setError(getErrorMessage(cause, '读取知乎专栏失败')) })
      .finally(() => { if (!cancelled) setColumnsLoading(false) })
    return () => { cancelled = true }
  }, [account?.status])
  useEffect(() => {
    let cancelled = false
    setRecord(null); setCover(null)
    if (!selectedId) return
    setRecordLoading(true)
    void (async () => {
      try {
        const { render } = await api.renders.get(selectedId)
        if (!render.results.some(result => result.platform === 'zhihu')) throw new Error('这份记录没有知乎排版，请先在渲染工作台生成。')
        const [{ content }, { media }] = await Promise.all([api.contents.get(render.contentId), api.media.list()])
        if (cancelled) return
        setRecord(render)
        setCover(media.find(item => item.kind === 'image' && content.coverImage && absoluteUrl(item.url) === absoluteUrl(content.coverImage)) || null)
      } catch (cause) { if (!cancelled) setError(getErrorMessage(cause)) }
      finally { if (!cancelled) setRecordLoading(false) }
    })()
    return () => { cancelled = true }
  }, [selectedId])
  useEffect(() => {
    if (!login || !['waiting', 'scanned'].includes(login.status)) return
    let cancelled = false, timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const { login: next } = await api.zhihu.loginStatus(login.id)
        if (cancelled) return
        setLoginError('')
        if (next.status === 'connected') {
          const result = await api.zhihu.account()
          if (cancelled) return
          setLogin(next); setAccount(result.account); setLoginOpen(false); toast.success('知乎已连接，登录状态已保存')
        } else setLogin(next)
      } catch (cause) {
        if (!cancelled) {
          setLoginError(getErrorMessage(cause))
          if (cause instanceof ApiError && cause.status === 404) setLogin(current => current ? { ...current, status: 'expired', qrCode: null } : null)
        }
      }
      if (!cancelled) timer = setTimeout(poll, 2500)
    }
    timer = setTimeout(poll, 1500)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [login?.id, login?.status])
  useEffect(() => {
    if (!processing) return
    let cancelled = false, timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try { const result = await api.zhihu.listPublications(); if (!cancelled) setPublications(result.publications) }
      catch (cause) { if (!cancelled) setError(getErrorMessage(cause)) }
      if (!cancelled) timer = setTimeout(poll, 2500)
    }
    timer = setTimeout(poll, 2000)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [processing])
  const reconcile = useCallback(async (silent = false) => {
    if (verifyingRef.current) return
    verifyingRef.current = true
    setVerifying(true)
    try {
      const { result } = await api.zhihu.reconcile()
      if (!mounted.current) return
      if (result.published > 0) { toast.success(result.message); await refresh() }
      else if (!silent && !result.skipped) toast.info(result.message)
    } catch (cause) {
      if (mounted.current && !silent) setError(getErrorMessage(cause, '自动核实知乎发布结果失败'))
    } finally {
      verifyingRef.current = false
      if (mounted.current) setVerifying(false)
    }
  }, [refresh])
  // Heal records left "结果待核实" by an earlier publish as soon as the page opens.
  useEffect(() => {
    if (refreshing || autoChecked.current || account?.status !== 'connected' || processing) return
    if (!publications.some(item => item.status === 'uncertain')) return
    autoChecked.current = true
    void reconcile(true)
  }, [refreshing, publications, account?.status, processing, reconcile])
  // A re-check scheduled by the server after a publish may finish while the page
  // is open; poll quietly while any record is still uncertain.
  useEffect(() => {
    if (!uncertainTotal || processing || verifying) return
    pendingUncertain.current = uncertainTotal
    let cancelled = false, timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const { publications: next } = await api.zhihu.listPublications()
        if (cancelled) return
        const remaining = next.filter(item => item.status === 'uncertain').length
        if (remaining < pendingUncertain.current) toast.success(`已自动核实 ${pendingUncertain.current - remaining} 条知乎发布记录`)
        pendingUncertain.current = remaining
        setPublications(next)
      } catch { /* best-effort polling */ }
      if (!cancelled) timer = setTimeout(poll, 30_000)
    }
    timer = setTimeout(poll, 30_000)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [uncertainTotal, processing, verifying])

  async function startLogin() {
    setLoginOpen(true); setLoginBusy(true); setLoginError(''); setLogin(null)
    try { const result = await api.zhihu.startLogin(); if (mounted.current) setLogin(result.login) }
    catch (cause) { if (mounted.current) setLoginError(getErrorMessage(cause)) }
    finally { if (mounted.current) setLoginBusy(false) }
  }
  async function uploadCover(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(file.type) || file.size > 10 * 1024 * 1024) { setError('封面请使用 10 MB 以内的 JPG、PNG、GIF 或 WebP。'); return }
    setUploading(true)
    try { const result = await api.media.upload(file); if (mounted.current) setCover(result.media) }
    catch (cause) { if (mounted.current) setError(getErrorMessage(cause)) }
    finally { if (mounted.current) setUploading(false) }
  }
  async function publish(mode: 'draft' | 'publish') {
    if (!record || !ready) return
    setSubmitting(true); setError('')
    try {
      const result = await api.zhihu.publish({
        renderId: record.id,
        mode,
        ...(cover ? { coverMediaId: cover.id } : {}),
        ...(columnTitle ? { columnTitle } : {}),
      })
      if (!mounted.current) return
      setPublications(current => [result.publication, ...current.filter(item => item.id !== result.publication.id)])
      setConfirmation(null)
      toast.success(result.publication.status === 'running' ? '已提交知乎任务，请在下方查看进度' : result.publication.message)
    } catch (cause) { if (mounted.current) setError(getErrorMessage(cause)) }
    finally { if (mounted.current) setSubmitting(false) }
  }
  async function disconnect() {
    setSubmitting(true)
    try { await api.zhihu.disconnect(); if (mounted.current) { setAccount({ status: 'disconnected', name: null, checkedAt: null }); setLogin(null); setConfirmation(null) } }
    catch (cause) { if (mounted.current) setError(getErrorMessage(cause)) }
    finally { if (mounted.current) setSubmitting(false) }
  }

  async function deletePublication() {
    if (!deleteTarget) return
    setDeleteBusy(true); setError('')
    try {
      const result = await api.zhihu.deletePublication(deleteTarget.id)
      if (!mounted.current) return
      setPublications(current => current.filter(item => item.id !== deleteTarget.id))
      setDeleteTarget(null)
      toast.success(result.remoteDeleted ? '已删除知乎草稿和本地发布记录' : '已删除本地发布记录')
    } catch (cause) {
      if (mounted.current) { setError(getErrorMessage(cause)); setDeleteTarget(null) }
    } finally { if (mounted.current) setDeleteBusy(false) }
  }

  function openResolution(item: ZhihuPublication) {
    setResolveItem(item); setResolveChoice(null); setResolveUrl(''); setResolveError('')
  }
  async function resolveResult(action: ZhihuResolveInput['action']) {
    if (!resolveItem || resolveBusy) return
    setResolveBusy(true); setResolveError('')
    try {
      const result = await api.zhihu.resolve(resolveItem.id, action === 'published' ? { action, articleUrl: resolveUrl.trim() } : { action })
      if (!mounted.current) return
      setPublications(current => current.map(item => item.id === result.publication.id ? result.publication : item))
      setResolveItem(null)
      toast.success(action === 'check' ? '正在重新核实，请查看任务进度' : result.publication.message)
    } catch (cause) { if (mounted.current) setResolveError(getErrorMessage(cause)) }
    finally { if (mounted.current) setResolveBusy(false) }
  }

  return <div className="publish-page zhihu-publish-page">
    <header className="publish-heading"><div><span className="publish-eyebrow"><Send size={14} />发布中心 · 知乎</span><h1>把内容发布到知乎</h1><p>连接知乎账号，选择排版，一键保存草稿或正式发布文章。</p></div><button type="button" className="btn" disabled={refreshing || busy} onClick={() => void refresh(true)}><RefreshCw size={15} className={refreshing ? 'spin' : undefined} />刷新状态</button></header>
    {error ? <div className="publish-error" role="alert">{error}<button type="button" className="btn btn-sm" onClick={() => setError('')}>关闭提示</button></div> : null}
    <section className="publish-account" aria-label="知乎账号">
      <span className="publish-account-icon">知</span><div className="publish-account-copy"><h2>{account?.name || '知乎账号'}</h2><p>{account?.status === 'connected' ? '登录状态已加密保存，下次访问和服务重启后自动复用；失效时重新扫码或使用手机验证码。' : account?.status === 'expired' ? '登录状态已失效，请重新扫码或使用手机验证码连接。' : '使用知乎 App 扫码登录，或使用手机验证码连接。'}</p>{account?.checkedAt ? <small>最近检查：{formatDateTime(account.checkedAt)}</small> : null}</div>
      <span className={`publish-status ${account?.status === 'connected' ? 'is-success' : ''}`}>{account?.status === 'connected' ? <><CheckCircle2 size={13} />已连接</> : account?.status === 'expired' ? '已过期' : '未连接'}</span>
      <div className="publish-account-actions"> {account?.status === 'connected' ? <button type="button" className="btn btn-sm" disabled={busy || loginBusy} onClick={() => setConfirmation('disconnect')}><LogOut size={14} />断开连接</button> : <><button type="button" className="btn btn-primary" disabled={busy || loginBusy || refreshing} onClick={() => void startLogin()}><QrCode size={16} />扫码连接知乎</button><button type="button" className="btn" disabled={busy || loginBusy || refreshing || smsLogin.busy || loginOpen} onClick={smsLogin.openModal}><Smartphone size={15} />手机验证码登录</button></>}{login && ['waiting', 'scanned'].includes(login.status) ? <button type="button" className="btn btn-sm" onClick={() => setLoginOpen(true)}>查看登录二维码</button> : null}</div>
    </section>
    <div className="publish-compose-grid"><section className="publish-panel">
      <div className="publish-section-head"><div><h2>准备发布</h2><p>使用渲染工作台中已保存的知乎排版，支持知乎专栏文章。</p></div></div>
      {!renders.length && !selectedId && !refreshing ? <div className="publish-empty"><p>先生成一篇知乎排版</p><button type="button" className="btn btn-primary" onClick={() => navigate('/render')}>去渲染内容<ArrowRight size={14} /></button></div> : <label className="publish-field">选择内容<select className="input" value={selectedId} disabled={busy} onChange={event => { setError(''); setParams({ platform: 'zhihu', renderId: event.target.value }) }}><option value="" disabled>选择知乎排版</option>{selectedId && !renders.some(item => item.id === selectedId) ? <option value={selectedId}>指定的排版记录</option> : null}{renders.map(item => <option key={item.id} value={item.id}>{item.contentTitle} · {formatDateTime(item.createdAt)}</option>)}</select></label>}
      {recordLoading ? <p className="publish-muted"><LoaderCircle size={15} className="spin" />正在读取排版…</p> : article ? <>
        <div className="publish-article-title"><FileText size={16} /><strong>{article.title}</strong><button type="button" className="btn btn-sm" onClick={() => navigate(`/render?renderId=${encodeURIComponent(selectedId)}`)}>检查排版<ArrowRight size={13} /></button></div>
        <div className="publish-cover-field"><label className="publish-field">封面图片（选填）<span className="publish-muted">使用内容封面，或上传 10 MB 以内的图片。</span><input type="file" accept="image/png,image/jpeg,image/gif,image/webp" disabled={busy} onChange={event => void uploadCover(event)} /></label>{cover ? <><img className="publish-cover-preview" src={absoluteUrl(cover.url)} alt="待发布的知乎封面" /><button type="button" className="btn btn-sm" disabled={busy} onClick={() => setCover(null)}>移除封面</button></> : null}</div>
        {pin ? <p className="publish-warning">这是一条知乎想法，将按短图文发布，不使用专栏和草稿。</p> : <label className="publish-field">
          发布到专栏
          <select
            className="input"
            value={columnTitle}
            disabled={busy || columnsLoading}
            onChange={event => setColumnTitle(event.target.value)}
          >
            <option value="">不选择专栏，发布到个人主页「文章」</option>
            {columns.map(column => (
              <option key={column.id} value={column.title}>
                {column.title}（{column.articlesCount} 篇）
              </option>
            ))}
          </select>
          <span className="publish-muted">
            {columnsLoading ? '正在读取知乎专栏…' : columns.length ? '选择后文章会收录到对应专栏。' : '当前账号没有可用的知乎专栏，将发布到个人主页「文章」。'}
          </span>
        </label>}
        <p className="publish-warning">正文图片会自动上传到知乎。系统会核对知乎保存的图片、列表、图注、链接和代码；内容不一致时停止发布，并保留草稿供检查。</p>
        {confirming ? <div className="publish-warning"><p><LoaderCircle size={14} className="spin" />{confirming.message}</p><small>系统会在等待期间自动查询知乎文章；确认到文章后会自动标记为已发布，不需要手动核实。</small></div> : null}
        {uncertain ? <div className="publish-warning"><p>这篇内容有 {uncertainItems.length} 个结果待核实的任务。系统会自动核实，通常几分钟内会把已发布的文章标记为成功；若长时间未确认，可打开知乎核对后手动选择结果。</p><button type="button" className="btn btn-sm" disabled={busy} onClick={() => openResolution(uncertainItems[0])}>核实并继续</button></div> : null}
        <div className="publish-submit-actions">{!pin ? <button type="button" className="btn" disabled={!ready} onClick={() => void publish('draft')}><FileText size={16} />保存到知乎草稿</button> : null}<button type="button" className="btn btn-primary" disabled={!ready} onClick={() => setConfirmation('publish')}>{busy ? <LoaderCircle size={16} className="spin" /> : <Send size={16} />}{pin ? '发布知乎想法' : '正式发布到知乎'}</button></div>
        <p className="publish-form-hint" role="status">{account?.status !== 'connected' ? '请先扫码连接知乎。' : verifying ? '正在自动核实知乎发布结果，请稍候。' : busy ? '任务正在处理，请在下方查看进度。' : '发布后文章可能公开显示在你的知乎主页。'}</p>
      </> : null}
    </section><aside className="publish-panel publish-preview-panel"><div className="publish-section-head"><div><h2>知乎文章预览</h2><p>以知乎实际排版和审核结果为准。</p></div></div>{article ? <><h3>{article.title}</h3><iframe title="待发布的知乎正文" sandbox="" srcDoc={`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>body{padding:18px;font-family:sans-serif;overflow-wrap:anywhere}img{max-width:100%;height:auto}</style><body>${article.html}</body></html>`} /></> : <div className="publish-empty"><p>选择内容后预览知乎排版</p></div>}</aside></div>
    <section className="publish-panel publish-history"><div className="publish-section-head"><div><h2>知乎发布记录</h2><p>草稿和正式发布分别记录，处理中的任务和发布后的结果会自动确认。</p></div>{uncertainTotal ? <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void reconcile()}><RefreshCw size={14} className={verifying ? 'spin' : undefined} />{verifying ? '正在核实…' : `自动核实（${uncertainTotal}）`}</button> : null}</div>{!publications.length ? <div className="publish-empty"><p>还没有知乎发布记录</p></div> : <div className="publish-history-list">{publications.map(item => <article key={item.id} className="publish-history-item"><div className="publish-history-title"><strong>{item.title}</strong><span className={`publish-status ${item.status === 'published' || item.status === 'draft' ? 'is-success' : item.status === 'failed' ? 'is-error' : ''}`}>{statusLabel(item)}</span></div><small>{item.mode === 'draft' ? '保存草稿' : '正式发布'} · {formatDateTime(item.createdAt)}</small><p>{item.message}</p>{safeUrl(item.url) ? <a className="btn btn-sm" href={item.url!} target="_blank" rel="noreferrer">{item.status === 'published' ? '查看知乎文章' : '打开知乎草稿'}<ExternalLink size={13} /></a> : null}{item.status === 'uncertain' ? <button type="button" className="btn btn-sm" disabled={busy} onClick={() => openResolution(item)}>核实结果</button> : null}{item.status === 'draft' || item.status === 'failed' ? <button type="button" className="btn btn-sm publish-delete-button" disabled={busy || deleteBusy} onClick={() => setDeleteTarget(item)}><Trash2 size={13} />{item.status === 'failed' ? '删除记录' : '删除草稿'}</button> : null}{item.resolutions?.length ? <details className="publish-resolution-history"><summary>核实记录（{item.resolutions.length}）</summary>{item.resolutions.map(entry => <p key={entry.id}><small>{formatDateTime(entry.createdAt)}</small> · {entry.message}</p>)}</details> : null}</article>)}</div>}</section>
    <p className="publish-bottom-note"><ShieldCheck size={14} />使用知乎官方二维码或手机验证码登录，无需提供知乎密码。知乎要求额外安全验证时，会显示原因并保留草稿。</p>
    <SmsLoginModal
      open={smsLogin.open}
      onClose={smsLogin.close}
      platformName="知乎"
      platformLoginUrl="https://www.zhihu.com/signin"
      login={smsLogin.login}
      busy={smsLogin.busy}
      error={smsLogin.error}
      onStart={smsLogin.start}
      onVerify={smsLogin.verify}
      onReset={smsLogin.reset}
    />
    <Modal open={loginOpen} onClose={() => setLoginOpen(false)} title="连接知乎" subtitle="使用知乎 App 扫码，并在手机上确认登录" size="compact"><div className="publish-login" aria-live="polite">{loginBusy || login?.status === 'waiting' && !login.qrCode ? <><LoaderCircle size={30} className="spin" /><p>正在获取知乎官方登录二维码…</p></> : login ? <>{login.qrCode && ['waiting', 'scanned'].includes(login.status) ? <img className="publish-login-qr" src={login.qrCode} alt="知乎官方登录二维码" /> : <QrCode size={32} />}<p>{login.message}</p><small>有效期至 {formatDateTime(login.expiresAt)}</small>{!['waiting', 'scanned'].includes(login.status) ? <button type="button" className="btn" onClick={() => void startLogin()}>重新获取二维码</button> : null}</> : null}{loginError ? <p className="publish-failure-message" role="alert">{loginError}</p> : null}{!loginBusy && !login ? <button type="button" className="btn btn-primary" onClick={() => void startLogin()}>重新连接</button> : null}</div></Modal>
    <Modal open={!!resolveItem} onClose={() => { if (!resolveBusy) setResolveItem(null) }} title="核实知乎发布结果" subtitle={resolveItem?.title} size="compact" closeOnBackdrop={!resolveBusy}>
      <div className="publish-resolution-actions">
        {safeUrl(resolveItem?.url || null) ? <a className="btn" href={resolveItem!.url!} target="_blank" rel="noreferrer">打开知乎核对<ExternalLink size={14} /></a> : null}
        <button type="button" className="btn" disabled={resolveBusy} onClick={() => void resolveResult('check')}><RefreshCw size={14} />重新自动核实</button>
        <button type="button" className={`btn ${resolveChoice === 'not_published' ? 'btn-primary' : ''}`} disabled={resolveBusy} onClick={() => { setResolveChoice('not_published'); setResolveError('') }}>我已核实，未发布</button>
        <button type="button" className={`btn ${resolveChoice === 'published' ? 'btn-primary' : ''}`} disabled={resolveBusy} onClick={() => { setResolveChoice('published'); setResolveError('') }}>我已核实，已发布</button>
      </div>
      {resolveChoice === 'not_published' ? <><p className="publish-warning">请确认知乎后台尚未发布这篇文章。确认后将解除限制，允许你再次提交，并优先复用原草稿；此操作不会立即发布文章。若核实有误，再次提交可能重复发布。</p><button type="button" className="btn btn-primary" disabled={resolveBusy} onClick={() => void resolveResult('not_published')}>确认未发布，解除限制</button></> : null}
      {resolveChoice === 'published' ? <><label className="publish-field">已发布文章链接<input className="input" type="url" value={resolveUrl} maxLength={2048} disabled={resolveBusy} placeholder="https://zhuanlan.zhihu.com/p/…" onChange={event => setResolveUrl(event.target.value)} /></label><p className="publish-muted">将按你的核实结果标记已发布并关联链接，不会再次发布这篇文章。</p><button type="button" className="btn btn-primary" disabled={resolveBusy || !resolveUrl.trim()} onClick={() => void resolveResult('published')}>确认已发布并关联</button></> : null}
      {resolveBusy ? <p className="publish-muted"><LoaderCircle size={15} className="spin" />正在保存核实结果…</p> : null}
      {resolveError ? <p className="publish-failure-message" role="alert">{resolveError}</p> : null}
    </Modal>
    <ConfirmDialog open={confirmation === 'publish'} title={pin ? '发布知乎想法？' : '正式发布到知乎？'} description={<><strong>{article?.title}</strong><p>将发布至「{account?.name || '已连接知乎账号'}」，文章可能对外公开。</p></>} confirmLabel={pin ? '确认发布想法' : '确认发布到知乎'} tone="primary" loading={submitting} onConfirm={() => publish('publish')} onClose={() => setConfirmation(null)} />
    <ConfirmDialog open={confirmation === 'disconnect'} title="断开知乎连接？" description="删除系统保存的知乎登录状态，下次发布需要重新扫码。知乎上的草稿和文章保持不变。" confirmLabel="断开连接" loading={submitting} onConfirm={disconnect} onClose={() => setConfirmation(null)} />
    <ConfirmDialog open={!!deleteTarget} title={deleteTarget?.status === 'failed' ? '删除知乎发布记录？' : '删除知乎草稿？'} description={<><strong>{deleteTarget?.title}</strong><p>{deleteTarget?.status === 'failed' ? '将清理本系统的失败记录，不会删除知乎上已发布的内容。' : '将同时删除知乎后台的这份草稿和本系统的发布记录，删除后无法恢复。'}</p></>} confirmLabel={deleteTarget?.status === 'failed' ? '删除记录' : '删除草稿'} loading={deleteBusy} onConfirm={deletePublication} onClose={() => setDeleteTarget(null)} />
  </div>
}
