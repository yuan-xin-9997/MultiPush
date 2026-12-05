import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import type { LicenseKind } from '../../../shared/types'

/**
 * Offline licence token.
 *
 * The hosted service signs a small JSON claim set with Ed25519; the desktop
 * client stores the token and verifies it locally on every start. Verification
 * never needs the network, so an activated copy keeps working offline.
 */
const TOKEN_PREFIX = 'MP1'
const KINDS: readonly LicenseKind[] = ['standard', 'legacy', 'trial']

export interface LicenseClaims {
  /** Token format version. */
  v: 1
  /** Licence id (database primary key). */
  lid: string
  /** Machine code this licence was activated on. */
  machine: string
  edition: string
  kind: LicenseKind
  /** Issued at, ISO-8601. */
  iat: string
  /** Expiry, ISO-8601, or null for perpetual licences. */
  exp: string | null
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function isLicenseClaims(value: unknown): value is LicenseClaims {
  if (!value || typeof value !== 'object') return false
  const claims = value as Record<string, unknown>
  return (
    claims.v === 1 &&
    isNonEmptyString(claims.lid) &&
    isNonEmptyString(claims.machine) &&
    isNonEmptyString(claims.edition) &&
    typeof claims.kind === 'string' &&
    KINDS.includes(claims.kind as LicenseKind) &&
    isNonEmptyString(claims.iat) &&
    Number.isFinite(Date.parse(claims.iat)) &&
    (claims.exp === null || (isNonEmptyString(claims.exp) && Number.isFinite(Date.parse(claims.exp))))
  )
}

/**
 * Fixed key order: the signed payload and the re-serialised parsed payload must
 * match byte for byte, which rejects tokens carrying duplicate or extra fields.
 */
export function serializeLicenseClaims(claims: LicenseClaims): string {
  return JSON.stringify({
    v: claims.v,
    lid: claims.lid,
    machine: claims.machine,
    edition: claims.edition,
    kind: claims.kind,
    iat: claims.iat,
    exp: claims.exp,
  })
}

export function signLicenseToken(claims: LicenseClaims, privateKeyBase64: string): string {
  const privateKey = createPrivateKey({
    key: Buffer.from(privateKeyBase64, 'base64'),
    format: 'der',
    type: 'pkcs8',
  })
  const payload = Buffer.from(serializeLicenseClaims(claims), 'utf8')
  const signature = sign(null, payload, privateKey)
  return `${TOKEN_PREFIX}.${payload.toString('base64url')}.${signature.toString('base64url')}`
}

export function verifyLicenseToken(token: string, publicKeyBase64: string): LicenseClaims | null {
  if (!publicKeyBase64 || !token) return null
  try {
    const parts = token.trim().split('.')
    if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) return null
    const payload = Buffer.from(parts[1], 'base64url')
    const signature = Buffer.from(parts[2], 'base64url')
    if (payload.length === 0 || signature.length === 0) return null
    const publicKey = createPublicKey({
      key: Buffer.from(publicKeyBase64, 'base64'),
      format: 'der',
      type: 'spki',
    })
    if (!verify(null, payload, publicKey, signature)) return null
    const raw = payload.toString('utf8')
    const parsed: unknown = JSON.parse(raw)
    if (!isLicenseClaims(parsed)) return null
    if (serializeLicenseClaims(parsed) !== raw) return null
    return parsed
  } catch {
    return null
  }
}

export function isLicenseExpired(claims: LicenseClaims, now = Date.now()): boolean {
  return claims.exp !== null && Date.parse(claims.exp) <= now
}
