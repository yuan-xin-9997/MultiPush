import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import type { PublicationReconcileResult } from '@shared/types'
import { getErrorMessage } from '@/lib/errors'

type Options = {
  label: string
  enabled: boolean
  uncertain: number
  processing: boolean
  reconcile: () => Promise<{ result: PublicationReconcileResult }>
  refresh: () => Promise<void>
  onError?: (message: string) => void
}

/**
 * Shared behaviour for platforms whose publish result may need a second look:
 * reconcile once when the page opens with pending records, then poll quietly
 * while the server-side scheduler finishes its checks.
 */
export function useAutoVerify(options: Options) {
  const [verifying, setVerifying] = useState(false)
  const running = useRef(false)
  const autoChecked = useRef(false)
  const lastUncertain = useRef(options.uncertain)
  // Keep the newest callbacks without making every effect depend on inline
  // arrow functions recreated by the publishing page each render.
  const callbacks = useRef(options)
  callbacks.current = options

  const run = useCallback(async (silent = false) => {
    if (running.current) return
    running.current = true
    setVerifying(true)
    const { label, reconcile, refresh, onError } = callbacks.current
    try {
      const { result } = await reconcile()
      if (result.published > 0) {
        toast.success(result.message)
        await refresh()
      } else if (!silent && !result.skipped) {
        toast.info(result.message)
      }
    } catch (cause) {
      if (!silent) onError?.(getErrorMessage(cause, `${label}自动核实失败`))
    } finally {
      running.current = false
      setVerifying(false)
    }
  }, [])

  // Heal records left "结果待核实" by an earlier publish as soon as the page opens.
  useEffect(() => {
    if (!options.enabled || options.processing || autoChecked.current || !options.uncertain) return
    autoChecked.current = true
    void run(true)
  }, [options.enabled, options.processing, options.uncertain, run])

  // A re-check scheduled by the server after a publish may finish while the
  // page is open; poll quietly while any record is still uncertain.
  useEffect(() => {
    if (!options.uncertain || options.processing || verifying) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try { await callbacks.current.refresh() } catch { /* best-effort polling */ }
      if (!cancelled) timer = setTimeout(poll, 30_000)
    }
    timer = setTimeout(poll, 30_000)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [options.uncertain, options.processing, verifying])

  useEffect(() => {
    if (options.uncertain < lastUncertain.current) {
      toast.success(`已自动核实 ${lastUncertain.current - options.uncertain} 条${options.label}发布记录`)
    }
    lastUncertain.current = options.uncertain
  }, [options.uncertain, options.label])

  return { verifying, run }
}
