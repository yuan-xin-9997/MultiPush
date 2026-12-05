import type { RequestHandler } from 'express'
import type { LocalLicenseManager } from './local'

/**
 * Desktop gate: while the copy is unlicensed only the licence endpoints and the
 * health probe are reachable. The web UI renders the activation screen, so a
 * user cannot slip past by opening the local URL in a browser directly.
 */
export function createLicenseGate(local: LocalLicenseManager): RequestHandler {
  return (req, res, next) => {
    const path = req.path
    if (path === '/health' || path === '/license' || path.startsWith('/license/')) {
      next()
      return
    }
    if (local.isLicensed()) {
      next()
      return
    }
    res.status(402).json({
      error: 'license_required',
      message: '请先激活 MultiPush 桌面版',
    })
  }
}
