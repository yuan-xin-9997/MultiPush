import { randomInt } from 'node:crypto'
import { Router, type RequestHandler } from 'express'
import { z } from 'zod'
import type { LicenseActivationRecord, LicenseRecord, Database } from '../db'
import { ApiError, asyncHandler } from '../errors'
import { currentUser } from '../auth'
import {
  createInviteCodeSchema,
  createLicenseSchema,
  parseInput,
  updateInviteCodeSchema,
  updateLicenseRevokedSchema,
} from '../validation'
import { generateLicenseKey, licenseKeyHash, licenseKeyHint, normalizeLicenseKey } from '../license/key'
import type { LicenseSummary } from '../../../shared/types'

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const usageQuerySchema = z.object({ days: z.coerce.number().int().min(1).max(90).optional() }).strict()

function generateCode(): string {
  let code = ''
  for (let index = 0; index < 10; index += 1) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]
  return code
}

export function createAdminRouter(database: Database, requireAuth: RequestHandler): Router {
  const router = Router()
  router.use(requireAuth)
  router.use((req, _res, next) => {
    if (!currentUser(req).isAdmin) {
      next(new ApiError(403, 'admin_required', '只有管理员可以访问该接口'))
      return
    }
    next()
  })

  router.get('/ai-usage', asyncHandler((req, res) => {
    const { days = 7 } = parseInput(usageQuerySchema, req.query)
    const until = new Date()
    const since = new Date(until.getTime() - days * 24 * 60 * 60 * 1000)
    const users = database.listAiUsageByUser(since.toISOString())
    const totals = users.reduce((sum, user) => ({
      requests: sum.requests + user.requests,
      success: sum.success + user.success,
      failed: sum.failed + user.failed,
      tokensIn: sum.tokensIn + user.tokensIn,
      tokensOut: sum.tokensOut + user.tokensOut,
      poolTokens: sum.poolTokens + user.poolTokensIn + user.poolTokensOut,
    }), { requests: 0, success: 0, failed: 0, tokensIn: 0, tokensOut: 0, poolTokens: 0 })
    res.json({ report: { days, since: since.toISOString(), until: until.toISOString(), totals, users } })
  }))

  router.get('/invite-codes', asyncHandler((_req, res) => {
    res.json({ invites: database.listInviteCodes() })
  }))

  router.post('/invite-codes', asyncHandler((req, res) => {
    const input = parseInput(createInviteCodeSchema, req.body)
    const user = currentUser(req)
    let invite = null
    for (let attempt = 0; attempt < 5 && !invite; attempt += 1) {
      try {
        invite = database.createInviteCode({
          code: generateCode(),
          createdBy: user.id,
          maxUses: input.maxUses,
          expiresAt: input.expiresAt ? new Date(input.expiresAt).toISOString() : null,
        })
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes('invite_codes.code')) throw error
      }
    }
    if (!invite) throw new ApiError(500, 'invite_code_create_failed', '邀请码生成失败，请重试')
    res.status(201).json({ invite })
  }))

  router.patch('/invite-codes/:id', asyncHandler((req, res) => {
    const input = parseInput(updateInviteCodeSchema, req.body)
    const invite = database.setInviteCodeActive(req.params.id, input.active)
    if (!invite) throw new ApiError(404, 'invite_code_missing', '邀请码不存在')
    res.json({ invite })
  }))

  router.get('/licenses', asyncHandler((_req, res) => {
    res.json({ licenses: database.listLicenses().map(toLicenseSummary) })
  }))

  router.post('/licenses', asyncHandler((req, res) => {
    const input = parseInput(createLicenseSchema, req.body)
    const key = generateLicenseKey()
    const normalized = normalizeLicenseKey(key)
    const license = database.createLicense({
      keyHash: licenseKeyHash(normalized),
      keyHint: licenseKeyHint(normalized),
      note: input.note ?? '',
      kind: input.kind ?? 'standard',
      edition: 'desktop',
      maxActivations: input.maxActivations ?? 1,
      expiresAt: input.expiresAt ? new Date(input.expiresAt).toISOString() : null,
      createdBy: currentUser(req).id,
    })
    res.status(201).json({ license: toLicenseSummary({ ...license, activations: [] }), key })
  }))

  router.post('/licenses/:id/revoke', asyncHandler((req, res) => {
    const input = parseInput(updateLicenseRevokedSchema, req.body)
    const license = database.setLicenseRevoked(req.params.id, input.revoked)
    if (!license) throw new ApiError(404, 'license_missing', '许可证不存在')
    res.json({ license: toLicenseSummary({ ...license, activations: database.listLicenseActivations(license.id) }) })
  }))

  router.post('/licenses/:id/reset', asyncHandler((req, res) => {
    const license = database.findLicenseById(req.params.id)
    if (!license) throw new ApiError(404, 'license_missing', '许可证不存在')
    const removed = database.clearLicenseActivations(license.id)
    res.json({ ok: true, removed })
  }))

  return router
}

function toLicenseSummary(record: LicenseRecord & { activations: LicenseActivationRecord[] }): LicenseSummary {
  return {
    id: record.id,
    keyHint: record.keyHint,
    note: record.note,
    edition: record.edition,
    kind: record.kind,
    maxActivations: record.maxActivations,
    usedActivations: record.activations.length,
    expiresAt: record.expiresAt,
    revokedAt: record.revokedAt,
    createdAt: record.createdAt,
    lastUsedAt: record.lastUsedAt,
    activations: record.activations.map((activation) => ({
      id: activation.id,
      machineCode: activation.machineCode,
      appVersion: activation.appVersion,
      platform: activation.platform,
      activatedAt: activation.activatedAt,
      lastSeenAt: activation.lastSeenAt,
    })),
  }
}
