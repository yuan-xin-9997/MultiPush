import { Router } from 'express'
import type { LicenseActivationResponse, LicenseKind } from '../../../shared/types'
import type { AppConfig } from '../config'
import { LicenseActivationError, type Database } from '../db'
import { ApiError, asyncHandler } from '../errors'
import { LICENSE_LIMITER } from '../login-guard'
import { clientIp } from '../request-ip'
import { activateLicenseSchema, desktopActivateLicenseSchema, parseInput } from '../validation'
import { licenseKeyHash, normalizeLicenseKey } from '../license/key'
import { LocalLicenseError, type LocalLicenseManager } from '../license/local'
import { signLicenseToken } from '../license/token'

function licenseFailure(reason: LicenseActivationError['reason']): ApiError {
  switch (reason) {
    case 'invalid':
      return new ApiError(400, 'license_key_invalid', '许可证密钥无效，请检查后重试')
    case 'revoked':
      return new ApiError(403, 'license_revoked', '该许可证已被停用，请联系作者')
    case 'expired':
      return new ApiError(410, 'license_expired', '该许可证已过期')
    case 'seat_limit':
      return new ApiError(409, 'license_seat_limit', '该许可证已绑定其他电脑，如需换机请联系作者重置')
  }
}

/**
 * `/api/license`
 *
 * Hosted service: public activation endpoint that binds one machine to a key
 * and returns a signed offline token.
 *
 * Desktop: status for the activation screen plus a proxy that forwards the
 * key to the hosted service and stores the resulting token.
 */
export function createLicenseRouter(
  database: Database,
  config: AppConfig,
  local: LocalLicenseManager,
): Router {
  const router = Router()

  router.get('/status', (_req, res) => {
    if (!config.desktopMode) {
      res.json({ required: false, licensed: true, machineCode: '' })
      return
    }
    res.json(local.status())
  })

  router.post('/activate', asyncHandler(async (req, res) => {
    if (config.desktopMode) {
      const input = parseInput(desktopActivateLicenseSchema, req.body)
      try {
        res.json(await local.activate(input.key))
      } catch (error) {
        if (error instanceof LocalLicenseError) throw new ApiError(400, error.code, error.message)
        throw error
      }
      return
    }

    if (!config.licensePrivateKey) {
      throw new ApiError(503, 'license_service_unavailable', '激活服务尚未配置签名密钥')
    }
    const input = parseInput(activateLicenseSchema, req.body)
    const ip = clientIp(req)
    const decision = LICENSE_LIMITER.check(ip)
    if (!decision.allowed) {
      res.setHeader('Retry-After', String(decision.retryAfterSeconds))
      throw new ApiError(429, 'too_many_attempts', '尝试次数过多，请稍后再试', undefined, decision.retryAfterSeconds)
    }

    const machineCode = input.machineCode.toUpperCase()
    try {
      const { license } = database.activateLicense({
        keyHash: licenseKeyHash(normalizeLicenseKey(input.key)),
        machineCode,
        appVersion: input.appVersion ?? '',
        platform: input.platform ?? '',
      })
      LICENSE_LIMITER.reset(ip)
      let token: string
      try {
        token = signLicenseToken(
          {
            v: 1,
            lid: license.id,
            machine: machineCode,
            edition: license.edition,
            kind: license.kind as LicenseKind,
            iat: new Date().toISOString(),
            exp: license.expiresAt,
          },
          config.licensePrivateKey,
        )
      } catch {
        throw new ApiError(503, 'license_service_unavailable', '激活服务签名密钥无效，请联系作者')
      }
      const response: LicenseActivationResponse = {
        token,
        license: {
          id: license.id,
          edition: license.edition,
          kind: license.kind as LicenseKind,
          expiresAt: license.expiresAt,
        },
      }
      res.json(response)
    } catch (error) {
      if (error instanceof LicenseActivationError) {
        if (error.reason === 'invalid') LICENSE_LIMITER.fail(ip)
        throw licenseFailure(error.reason)
      }
      throw error
    }
  }))

  return router
}
