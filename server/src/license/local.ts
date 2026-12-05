import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { LicenseStatus } from '../../../shared/types'
import type { AppConfig } from '../config'
import { computeMachineCode, normalizeMachineCode } from './machine'
import { isLicenseExpired, verifyLicenseToken, type LicenseClaims } from './token'

interface StoredLicense {
  token: string
  savedAt: string
}

export class LocalLicenseError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'LocalLicenseError'
  }
}

/**
 * Desktop-side licence state: reads the signed token from the data directory,
 * verifies it offline, and performs the one-time online activation.
 */
export class LocalLicenseManager {
  private machineCodeCache: string | null = null
  private fileCache: { mtimeMs: number; claims: LicenseClaims | null; message?: string } | null = null

  constructor(private readonly config: AppConfig) {}

  get filePath(): string {
    return path.join(this.config.dataDir, 'license.json')
  }

  machineCode(): string {
    if (!this.machineCodeCache) this.machineCodeCache = computeMachineCode()
    return this.machineCodeCache
  }

  private readClaims(): { claims: LicenseClaims | null; message?: string } {
    if (!this.config.licenseRequired) return { claims: null }
    if (!existsSync(this.filePath)) return { claims: null, message: '尚未激活' }
    let mtimeMs: number
    try {
      mtimeMs = statSync(this.filePath).mtimeMs
    } catch {
      return { claims: null, message: '许可证文件不可读' }
    }
    if (this.fileCache && this.fileCache.mtimeMs === mtimeMs) {
      return { claims: this.fileCache.claims, message: this.fileCache.message }
    }

    let stored: StoredLicense
    try {
      stored = JSON.parse(readFileSync(this.filePath, 'utf8')) as StoredLicense
    } catch {
      return this.cache(null, '许可证文件已损坏，请重新激活')
    }
    if (!stored || typeof stored.token !== 'string') return this.cache(null, '许可证文件已损坏，请重新激活')

    if (!this.config.licensePublicKey) {
      return this.cache(null, '客户端缺少许可证公钥，请重新下载安装包')
    }
    const claims = verifyLicenseToken(stored.token, this.config.licensePublicKey)
    if (!claims) return this.cache(null, '许可证签名无效，请重新激活')
    if (normalizeMachineCode(claims.machine) !== normalizeMachineCode(this.machineCode())) {
      return this.cache(null, '许可证与本机不匹配，请重新激活')
    }
    if (isLicenseExpired(claims)) return this.cache(null, '许可证已过期')

    return this.cache(claims)
  }

  private cache(claims: LicenseClaims | null, message?: string): { claims: LicenseClaims | null; message?: string } {
    let mtimeMs = 0
    try {
      mtimeMs = statSync(this.filePath).mtimeMs
    } catch {
      // File missing; cache a miss so repeated status calls stay cheap.
      mtimeMs = -1
    }
    this.fileCache = { mtimeMs, claims, message }
    return this.fileCache
  }

  status(): LicenseStatus {
    let machineCode = ''
    try {
      machineCode = this.machineCode()
    } catch {
      return {
        required: this.config.licenseRequired,
        licensed: !this.config.licenseRequired,
        machineCode: '',
        serverUrl: this.config.licenseServerUrl,
        message: '无法识别本机硬件标识，请联系作者手动处理',
      }
    }
    if (!this.config.licenseRequired) {
      return { required: false, licensed: true, machineCode }
    }
    const { claims, message } = this.readClaims()
    const valid = Boolean(claims) && !(claims && isLicenseExpired(claims))
    return {
      required: true,
      licensed: valid,
      machineCode,
      licenseId: claims?.lid,
      edition: claims?.edition,
      kind: claims?.kind,
      expiresAt: claims?.exp ?? null,
      serverUrl: this.config.licenseServerUrl,
      message: valid ? undefined : claims ? '许可证已过期' : message ?? '尚未激活',
    }
  }

  isLicensed(): boolean {
    if (!this.config.licenseRequired) return true
    const claims = this.readClaims().claims
    return Boolean(claims) && !(claims && isLicenseExpired(claims))
  }

  /** One-time online activation against the hosted licence service. */
  async activate(rawKey: string): Promise<LicenseStatus> {
    if (!this.config.licenseRequired) return this.status()
    const key = rawKey.trim()
    if (!key) throw new LocalLicenseError('license_key_required', '请输入许可证密钥')
    if (!this.config.licensePublicKey) {
      throw new LocalLicenseError('license_public_key_missing', '客户端缺少许可证公钥，请重新下载安装包')
    }
    let machineCode: string
    try {
      machineCode = this.machineCode()
    } catch {
      throw new LocalLicenseError('machine_code_unavailable', '无法识别本机硬件标识，请联系作者手动处理')
    }

    const endpoint = `${this.config.licenseServerUrl.replace(/\/+$/, '')}/api/license/activate`
    let response: Response
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          key,
          machineCode,
          appVersion: this.config.version,
          platform: process.platform,
        }),
        signal: AbortSignal.timeout(15_000),
      })
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError'
      throw new LocalLicenseError(
        'license_server_unreachable',
        timedOut ? '连接激活服务器超时，请检查网络后重试' : '无法连接激活服务器，请检查网络后重试',
      )
    }

    const body = (await response.json().catch(() => null)) as
      | { token?: unknown; license?: unknown; message?: unknown }
      | null
    if (!response.ok) {
      const message = typeof body?.message === 'string' && body.message ? body.message : `激活失败（HTTP ${response.status}）`
      throw new LocalLicenseError('license_activation_failed', message)
    }
    const token = body && typeof body.token === 'string' ? body.token : ''
    if (!token) throw new LocalLicenseError('license_activation_failed', '激活服务器返回了无效响应')

    const claims = verifyLicenseToken(token, this.config.licensePublicKey)
    if (!claims) throw new LocalLicenseError('license_activation_failed', '激活服务器签名无效，请联系作者')
    if (normalizeMachineCode(claims.machine) !== normalizeMachineCode(machineCode)) {
      throw new LocalLicenseError('license_activation_failed', '激活服务器返回的机器码与本机不一致')
    }
    if (isLicenseExpired(claims)) throw new LocalLicenseError('license_expired', '该许可证已过期')

    this.store(token)
    return this.status()
  }

  private store(token: string): void {
    mkdirSync(path.dirname(this.filePath), { recursive: true })
    writeFileSync(this.filePath, JSON.stringify({ token, savedAt: new Date().toISOString() }), 'utf8')
    try {
      chmodSync(this.filePath, 0o600)
    } catch {
      // Best effort on platforms without POSIX permissions.
    }
    this.fileCache = null
  }
}
