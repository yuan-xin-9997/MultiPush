import { useState, type FormEvent } from 'react'
import { Check, CircleAlert, Copy, Fingerprint, KeyRound, LoaderCircle, ShieldCheck } from 'lucide-react'
import { toast } from 'sonner'
import type { LicenseStatus } from '@shared/types'
import { api } from '@/lib/api'
import { getErrorMessage } from '@/lib/errors'
import AuthLayout from '../auth/AuthLayout'

function formatDate(value: string | null | undefined): string {
  if (!value) return ''
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleDateString('zh-CN')
}

export default function ActivationPage({
  status,
  onActivated,
}: {
  status: LicenseStatus
  onActivated: () => void
}) {
  const [key, setKey] = useState('')
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [copied, setCopied] = useState(false)

  async function copyMachineCode() {
    if (!status.machineCode) return
    try {
      await navigator.clipboard.writeText(status.machineCode)
      setCopied(true)
      toast.success('机器码已复制')
      setTimeout(() => setCopied(false), 2000)
    } catch {
      toast.error('复制失败，请手动选择机器码')
    }
  }

  async function activate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting) return
    const trimmed = key.trim()
    if (!trimmed) {
      setError('请输入许可证密钥')
      return
    }
    setSubmitting(true)
    setError('')
    try {
      await api.license.activate(trimmed)
      toast.success('激活成功，正在进入 MultiPush…')
      onActivated()
    } catch (cause) {
      setError(getErrorMessage(cause, '激活失败，请稍后重试'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <AuthLayout>
      <div className="auth-form-head">
        <span className="auth-form-eyebrow">桌面版激活</span>
        <h1>激活 MultiPush</h1>
        <p>许可证与这台电脑绑定。激活时需要联网一次，之后完全离线可用。</p>
      </div>

      {status.message && status.message !== '尚未激活' && !status.licensed ? (
        <div className="auth-error-banner" role="status">
          <CircleAlert size={15} />
          <span>{status.message}</span>
        </div>
      ) : null}

      {error ? (
        <div className="auth-error-banner" role="alert">
          <CircleAlert size={15} />
          <span>{error}</span>
        </div>
      ) : null}

      <div className="field">
        <span className="label">本机机器码</span>
        <div className="auth-input-wrap has-action">
          <Fingerprint size={16} />
          <input
            className="input"
            type="text"
            readOnly
            value={status.machineCode || '无法识别本机硬件标识'}
            onFocus={(event) => event.currentTarget.select()}
            aria-label="本机机器码"
          />
          <button
            type="button"
            className="password-toggle"
            onClick={() => void copyMachineCode()}
            title="复制机器码"
            aria-label="复制机器码"
            disabled={!status.machineCode}
          >
            {copied ? <Check size={16} /> : <Copy size={16} />}
          </button>
        </div>
        <p className="hint">
          购买或补发许可证时，请把这串机器码发给作者。老用户可免费补发永久许可证。
        </p>
      </div>

      <form className="auth-form" onSubmit={activate} noValidate>
        <div className="field">
          <label className="label" htmlFor="license-key">
            许可证密钥
          </label>
          <div className="auth-input-wrap">
            <KeyRound size={16} />
            <input
              id="license-key"
              className="input"
              type="text"
              name="license"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              placeholder="XXXX-XXXX-XXXX-XXXX-XXXX"
              value={key}
              onChange={(event) => setKey(event.target.value)}
              disabled={submitting}
            />
          </div>
        </div>

        <button type="submit" className="btn btn-primary btn-block auth-submit" disabled={submitting}>
          {submitting ? <LoaderCircle size={17} className="spin" /> : <ShieldCheck size={16} />}
          {submitting ? '正在激活…' : '激活并使用'}
        </button>
      </form>

      <p className="hint auth-footnote">
        一个许可证只能用于一台电脑。更换电脑请联系作者重置绑定。
        {status.expiresAt ? ` 当前许可证有效期至 ${formatDate(status.expiresAt)}。` : ''}
      </p>
    </AuthLayout>
  )
}
