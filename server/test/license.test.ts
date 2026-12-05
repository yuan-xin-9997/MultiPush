import { generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import express from 'express'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppConfig } from '../src/config'
import { loadConfig } from '../src/config'
import { openDatabase, type Database } from '../src/db'
import { errorHandler } from '../src/errors'
import { computeMachineCode } from '../src/license/machine'
import { generateLicenseKey, licenseKeyHash, normalizeLicenseKey } from '../src/license/key'
import { LocalLicenseManager } from '../src/license/local'
import { createLicenseGate } from '../src/license/gate'
import { signLicenseToken, verifyLicenseToken } from '../src/license/token'
import { createLicenseRouter } from '../src/routes/license'
import { createAdminRouter } from '../src/routes/admin'
import { createRequireAuth, signToken } from '../src/auth'

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const publicKeyBase64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
const privateKeyBase64 = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64')
const MACHINE = 'MP-AAAA-BBBB-CCCC-DDDD'

const directories: string[] = []
function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'multipush-license-'))
  directories.push(directory)
  return directory
}

function baseConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    desktopMode: false,
    licenseRequired: false,
    licenseServerUrl: 'http://127.0.0.1:1',
    licensePublicKey: publicKeyBase64,
    licensePrivateKey: privateKeyBase64,
    version: '2.0.0',
    jwtSecret: 'secret',
    dataDir: temporaryDirectory(),
    ...overrides,
  } as AppConfig
}

function createLicense(database: Database, options: { key?: string; maxActivations?: number; expiresAt?: string | null; revoked?: boolean } = {}) {
  const key = options.key ?? generateLicenseKey()
  const normalized = normalizeLicenseKey(key)
  const license = database.createLicense({
    keyHash: licenseKeyHash(normalized),
    keyHint: normalized.slice(-4),
    note: 'test',
    kind: 'standard',
    edition: 'desktop',
    maxActivations: options.maxActivations ?? 1,
    expiresAt: options.expiresAt ?? null,
    createdBy: null,
  })
  if (options.revoked) database.setLicenseRevoked(license.id, true)
  return { key, normalized, license }
}

async function startServer(database: Database, config: AppConfig) {
  const app = express()
  app.use(express.json())
  app.use('/api/license', createLicenseRouter(database, config, new LocalLicenseManager(config)))
  app.use(errorHandler)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

beforeEach(() => {
  process.env.MULTIPUSH_MACHINE_ID = 'test-machine'
})

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe('licence tokens', () => {
  it('signs claims that verify offline and rejects tampering', () => {
    const claims = {
      v: 1 as const,
      lid: 'licence-1',
      machine: MACHINE,
      edition: 'desktop',
      kind: 'standard' as const,
      iat: new Date().toISOString(),
      exp: null,
    }
    const token = signLicenseToken(claims, privateKeyBase64)
    expect(verifyLicenseToken(token, publicKeyBase64)).toEqual(claims)

    const [prefix, payload, signature] = token.split('.')
    const tamperedPayload = Buffer.from(payload, 'base64url')
    tamperedPayload[0] = tamperedPayload[0] ^ 0x01
    const tampered = `${prefix}.${tamperedPayload.toString('base64url')}.${signature}`
    expect(verifyLicenseToken(tampered, publicKeyBase64)).toBeNull()

    const other = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
    expect(verifyLicenseToken(token, other)).toBeNull()
  })

  it('derives a stable, formatted machine code', () => {
    expect(computeMachineCode()).toMatch(/^MP(-[0-9A-Z]{4}){4}$/)
    expect(computeMachineCode()).toBe(computeMachineCode())
  })
})

describe('hosted activation', () => {
  it('binds one machine, is idempotent, and enforces the seat limit', async () => {
    const database = openDatabase(':memory:')
    const config = baseConfig()
    const server = await startServer(database, config)
    try {
      const { key } = createLicense(database)
      const first = await fetch(`${server.url}/api/license/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, machineCode: MACHINE, appVersion: '2.0.0', platform: 'darwin' }),
      })
      expect(first.status).toBe(200)
      const body = await first.json() as { token: string; license: { kind: string } }
      const claims = verifyLicenseToken(body.token, publicKeyBase64)
      expect(claims?.machine).toBe(MACHINE)
      expect(claims?.kind).toBe('standard')
      expect(claims?.exp).toBeNull()

      const again = await fetch(`${server.url}/api/license/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, machineCode: MACHINE }),
      })
      expect(again.status).toBe(200)
      expect(database.listLicenses()[0].activations).toHaveLength(1)

      const otherMachine = await fetch(`${server.url}/api/license/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, machineCode: 'MP-EEEE-FFFF-GGGG-HHHH' }),
      })
      expect(otherMachine.status).toBe(409)
      expect((await otherMachine.json() as { error: string }).error).toBe('license_seat_limit')
    } finally {
      await server.close()
    }
  })

  it('rejects unknown, revoked and expired keys', async () => {
    const database = openDatabase(':memory:')
    const config = baseConfig()
    const server = await startServer(database, config)
    try {
      const activate = (key: string) => fetch(`${server.url}/api/license/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, machineCode: MACHINE }),
      })

      expect((await activate('AAAA-BBBB-CCCC-DDDD-EEEE')).status).toBe(400)

      const revoked = createLicense(database, { revoked: true })
      expect((await activate(revoked.key)).status).toBe(403)

      const expired = createLicense(database, { expiresAt: new Date(Date.now() - 60_000).toISOString() })
      expect((await activate(expired.key)).status).toBe(410)
    } finally {
      await server.close()
    }
  })
})

describe('desktop activation', () => {
  it('activates online once and then verifies offline from the stored token', async () => {
    const database = openDatabase(':memory:')
    const hosted = await startServer(database, baseConfig())
    try {
      const { key } = createLicense(database)
      const dataDir = temporaryDirectory()
      const desktopConfig = baseConfig({
        desktopMode: true,
        licenseRequired: true,
        licenseServerUrl: hosted.url,
        dataDir,
      })
      const local = new LocalLicenseManager(desktopConfig)
      expect(local.status().licensed).toBe(false)

      const status = await local.activate(key)
      expect(status.licensed).toBe(true)
      expect(status.machineCode).toMatch(/^MP(-[0-9A-Z]{4}){4}$/)

      // A fresh manager (new process) still verifies the token offline.
      const restarted = new LocalLicenseManager(desktopConfig)
      expect(restarted.isLicensed()).toBe(true)
      expect(restarted.status().licenseId).toBeTruthy()
    } finally {
      await hosted.close()
    }
  })

  it('blocks API routes until activated while keeping status and health open', async () => {
    const dataDir = temporaryDirectory()
    const config = baseConfig({ desktopMode: true, licenseRequired: true, dataDir })
    const local = new LocalLicenseManager(config)
    const app = express()
    app.use(express.json())
    app.use('/api/license', createLicenseRouter(openDatabase(':memory:'), config, local))
    app.use('/api', createLicenseGate(local))
    app.get('/api/health', (_req, res) => { res.json({ status: 'ok' }) })
    app.get('/api/books', (_req, res) => { res.json({ books: [] }) })
    app.use(errorHandler)
    const server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address() as { port: number }
    try {
      const base = `http://127.0.0.1:${address.port}`
      expect((await fetch(`${base}/api/books`)).status).toBe(402)
      expect((await fetch(`${base}/api/health`)).status).toBe(200)
      expect((await fetch(`${base}/api/license/status`)).status).toBe(200)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describe('admin licence management', () => {
  it('creates a legacy key, lists it, and resets the bound machine', async () => {
    const databaseFile = path.join(temporaryDirectory(), 'admin.sqlite')
    const seeded = openDatabase(databaseFile)
    seeded.createUser({
      username: 'yuanxin',
      email: 'yuanxin@example.com',
      passwordHash: 'hash',
      displayName: 'Yuanxin',
    })
    seeded.close()
    // Reopening runs the migration that promotes the built-in admin account.
    const database = openDatabase(databaseFile)
    const admin = database.findUserByAccount('yuanxin')!
    expect(admin.isAdmin).toBe(true)
    const token = signToken(admin, 'secret', database.authVersion(admin.id))

    const app = express()
    app.use(express.json())
    app.use('/api/admin', createAdminRouter(database, createRequireAuth(database, 'secret')))
    app.use('/api/license', createLicenseRouter(database, baseConfig(), new LocalLicenseManager(baseConfig())))
    app.use(errorHandler)
    const server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address() as { port: number }
    const base = `http://127.0.0.1:${address.port}`
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
    try {
      const created = await fetch(`${base}/api/admin/licenses`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ kind: 'legacy', note: '老用户' }),
      })
      expect(created.status).toBe(201)
      const createdBody = await created.json() as { key: string; license: { kind: string; expiresAt: string | null } }
      expect(createdBody.key).toMatch(/^[A-Z0-9]{4}(-[A-Z0-9]{4}){4}$/)
      expect(createdBody.license.kind).toBe('legacy')
      expect(createdBody.license.expiresAt).toBeNull()

      const list = await (await fetch(`${base}/api/admin/licenses`, { headers })).json() as { licenses: Array<{ id: string; usedActivations: number }> }
      expect(list.licenses).toHaveLength(1)
      expect(list.licenses[0].usedActivations).toBe(0)

      const activated = await fetch(`${base}/api/license/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: createdBody.key, machineCode: MACHINE }),
      })
      expect(activated.status).toBe(200)

      const after = await (await fetch(`${base}/api/admin/licenses`, { headers })).json() as { licenses: Array<{ usedActivations: number }> }
      expect(after.licenses[0].usedActivations).toBe(1)

      const reset = await fetch(`${base}/api/admin/licenses/${list.licenses[0].id}/reset`, { method: 'POST', headers })
      expect(reset.status).toBe(200)
      const final = await (await fetch(`${base}/api/admin/licenses`, { headers })).json() as { licenses: Array<{ usedActivations: number }> }
      expect(final.licenses[0].usedActivations).toBe(0)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describe('licence configuration', () => {
  it('does not require invite codes in desktop mode but keeps them for hosted production', () => {
    const previousBypass = process.env.INVITE_CODE_BYPASS
    delete process.env.INVITE_CODE_BYPASS
    try {
      const desktop = loadConfig({ nodeEnv: 'production', desktopMode: true, dataDir: temporaryDirectory() })
      expect(desktop.inviteCodeRequired).toBe(false)
      expect(desktop.licenseRequired).toBe(false)

      const hosted = loadConfig({ nodeEnv: 'production', desktopMode: false, dataDir: temporaryDirectory(), inviteCodeBypass: false })
      expect(hosted.inviteCodeRequired).toBe(true)
    } finally {
      if (previousBypass === undefined) delete process.env.INVITE_CODE_BYPASS
      else process.env.INVITE_CODE_BYPASS = previousBypass
    }
  })
})
