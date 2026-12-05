import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Ban, CheckCircle2, Copy, KeyRound, LoaderCircle, Plus, RotateCcw } from 'lucide-react'
import { toast } from 'sonner'
import type { LicenseKind, LicenseSummary } from '@shared/types'
import { api } from '@/lib/api'
import { getErrorMessage } from '@/lib/errors'
import { formatDateTime } from '@/lib/utils'

const KIND_LABELS: Record<LicenseKind, string> = {
  standard: '标准',
  legacy: '老用户补发',
  trial: '试用',
}

function licenseStatus(license: LicenseSummary): { label: string; tone: 'ok' | 'warn' | 'muted' } {
  if (license.revokedAt) return { label: '已停用', tone: 'muted' }
  if (license.expiresAt && Date.parse(license.expiresAt) <= Date.now()) return { label: '已过期', tone: 'warn' }
  if (license.usedActivations >= license.maxActivations) return { label: '已绑定', tone: 'ok' }
  return { label: '可用', tone: 'ok' }
}

export default function LicenseSettings() {
  const [licenses, setLicenses] = useState<LicenseSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  const [kind, setKind] = useState<LicenseKind>('standard')
  const [maxActivations, setMaxActivations] = useState('1')
  const [expiresAt, setExpiresAt] = useState('')
  const [creating, setCreating] = useState(false)
  const [createdKey, setCreatedKey] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const result = await api.admin.licenses.list()
      setLicenses(result.licenses)
    } catch (cause) {
      setError(getErrorMessage(cause, '加载许可证失败'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (creating) return
    const seats = Number(maxActivations)
    if (!Number.isInteger(seats) || seats < 1 || seats > 100) {
      setError('可用机器数必须是 1–100 的整数')
      return
    }
    if (expiresAt && new Date(expiresAt).getTime() <= Date.now()) {
      setError('有效期必须晚于当前时间')
      return
    }
    setCreating(true)
    setError('')
    try {
      const result = await api.admin.licenses.create({
        note: note.trim() || undefined,
        kind,
        maxActivations: seats,
        expiresAt: kind === 'legacy' || !expiresAt ? null : new Date(expiresAt).toISOString(),
      })
      setLicenses((current) => [result.license, ...current])
      setCreatedKey(result.key)
      setNote('')
      setMaxActivations('1')
      setExpiresAt('')
      toast.success('许可证已生成')
    } catch (cause) {
      setError(getErrorMessage(cause, '生成许可证失败'))
    } finally {
      setCreating(false)
    }
  }

  async function copy(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value)
      toast.success(`${label}已复制`)
    } catch {
      toast.error(`复制失败，请手动选择${label}`)
    }
  }

  async function toggle(license: LicenseSummary) {
    if (busyId) return
    setBusyId(license.id)
    setError('')
    try {
      const result = await api.admin.licenses.revoke(license.id, !license.revokedAt)
      setLicenses((current) => current.map((item) => item.id === result.license.id ? result.license : item))
    } catch (cause) {
      setError(getErrorMessage(cause, '更新许可证失败'))
    } finally {
      setBusyId(null)
    }
  }

  async function reset(license: LicenseSummary) {
    if (busyId) return
    if (!window.confirm('重置后已激活的电脑将失效，需要重新激活。确定重置绑定吗？')) return
    setBusyId(license.id)
    setError('')
    try {
      await api.admin.licenses.reset(license.id)
      await load()
      toast.success('绑定已重置')
    } catch (cause) {
      setError(getErrorMessage(cause, '重置绑定失败'))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="settings-sections">
      <section className="settings-card">
        <div className="settings-card-head">
          <div>
            <h2><KeyRound size={16} /> 桌面版许可证</h2>
            <p>桌面版首次激活需要联网一次，之后离线可用。每个许可证绑定一台电脑，换机需先重置绑定。</p>
          </div>
        </div>

        <form className="settings-form settings-form-grid invite-create-form" onSubmit={create}>
          <label className="field">
            <span className="label">备注 <span className="optional">可选</span></span>
            <input
              className="input"
              type="text"
              value={note}
              maxLength={200}
              placeholder="例如买家昵称或订单号"
              onChange={(event) => setNote(event.target.value)}
              disabled={creating}
            />
          </label>
          <label className="field">
            <span className="label">类型</span>
            <select className="input" value={kind} onChange={(event) => setKind(event.target.value as LicenseKind)} disabled={creating}>
              <option value="standard">标准</option>
              <option value="legacy">老用户免费补发</option>
              <option value="trial">试用</option>
            </select>
            <span className="hint">老用户补发默认永久有效</span>
          </label>
          <label className="field">
            <span className="label">可用机器数</span>
            <input
              className="input"
              type="number"
              min={1}
              max={100}
              step={1}
              value={maxActivations}
              onChange={(event) => setMaxActivations(event.target.value)}
              disabled={creating}
            />
          </label>
          <label className="field">
            <span className="label">有效期 <span className="optional">可选</span></span>
            <input
              className="input"
              type="datetime-local"
              value={expiresAt}
              onChange={(event) => setExpiresAt(event.target.value)}
              disabled={creating || kind === 'legacy'}
            />
            <span className="hint">{kind === 'legacy' ? '老用户补发为永久许可证' : '留空表示永久有效'}</span>
          </label>
          <div className="settings-actions invite-create-actions">
            <button type="submit" className="btn btn-primary" disabled={creating}>
              {creating ? <LoaderCircle size={15} className="spin" /> : <Plus size={15} />}
              生成许可证
            </button>
          </div>
        </form>

        {createdKey ? (
          <div className="license-key-banner">
            <div>
              <strong>许可证密钥（只显示这一次）</strong>
              <code>{createdKey}</code>
            </div>
            <button type="button" className="btn btn-sm" onClick={() => void copy(createdKey, '许可证密钥')}>
              <Copy size={13} /> 复制
            </button>
          </div>
        ) : null}

        {error ? <p className="settings-error" role="alert">{error}</p> : null}
      </section>

      <section className="settings-card">
        <div className="settings-card-head">
          <div>
            <h2>已生成的许可证</h2>
            <p>停用后再次激活会被拒绝；已经离线激活的副本在下次联网激活前不受影响。</p>
          </div>
          <span className="settings-count">{licenses.length} 个</span>
        </div>
        {loading ? (
          <p className="settings-loading"><LoaderCircle size={16} className="spin" />正在加载许可证…</p>
        ) : licenses.length === 0 ? (
          <div className="invite-empty">还没有许可证，先在上方生成一个。</div>
        ) : (
          <div className="invite-list">
            {licenses.map((license) => {
              const status = licenseStatus(license)
              return (
                <article className="invite-row" key={license.id}>
                  <div className="invite-code">
                    <code>••••-{license.keyHint}</code>
                  </div>
                  <div className="invite-meta">
                    <span>{KIND_LABELS[license.kind] ?? license.kind}{license.note ? ` · ${license.note}` : ''}</span>
                    <span>已绑定 {license.usedActivations}/{license.maxActivations} 台</span>
                    <span>{license.expiresAt ? `有效期至 ${formatDateTime(license.expiresAt)}` : '永久有效'}</span>
                    <span>创建于 {formatDateTime(license.createdAt)}</span>
                    <span className={`invite-status is-${status.tone}`}>
                      {status.tone === 'ok' ? <CheckCircle2 size={12} /> : <Ban size={12} />}
                      {status.label}
                    </span>
                  </div>
                  {license.activations.length > 0 ? (
                    <details className="license-machines">
                      <summary>{license.usedActivations} 台已绑定</summary>
                      {license.activations.map((activation) => (
                        <div className="license-machine" key={activation.id}>
                          <code>{activation.machineCode}</code>
                          <span>{activation.platform} · {activation.appVersion || '未知版本'} · {formatDateTime(activation.activatedAt)}</span>
                        </div>
                      ))}
                    </details>
                  ) : null}
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busyId === license.id || license.usedActivations === 0}
                    onClick={() => void reset(license)}
                    title="清除已绑定的电脑"
                  >
                    <RotateCcw size={13} /> 重置绑定
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busyId === license.id}
                    onClick={() => void toggle(license)}
                  >
                    {busyId === license.id ? <LoaderCircle size={13} className="spin" /> : null}
                    {license.revokedAt ? '重新启用' : '停用'}
                  </button>
                </article>
              )
            })}
          </div>
        )}
      </section>
    </div>
  )
}
