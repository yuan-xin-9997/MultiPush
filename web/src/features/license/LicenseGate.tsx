import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { LoaderCircle } from 'lucide-react'
import type { LicenseStatus } from '@shared/types'
import { api } from '@/lib/api'
import ActivationPage from './ActivationPage'

/**
 * Blocks the web app until the desktop copy is activated. The local server
 * enforces the same rule for API calls, so this screen is UX, not security.
 */
export default function LicenseGate({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<LicenseStatus | null>(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    try {
      setStatus(await api.license.status())
    } catch {
      // Fail open on transport errors: hosted instances do not expose licensing
      // and the server-side gate still protects desktop API routes.
      setStatus(null)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  if (loading) {
    return (
      <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', color: 'var(--muted)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <LoaderCircle size={18} className="spin" />
          正在检查许可证…
        </div>
      </div>
    )
  }

  if (status?.required && !status.licensed) {
    return <ActivationPage status={status} onActivated={() => window.location.reload()} />
  }

  return <>{children}</>
}
