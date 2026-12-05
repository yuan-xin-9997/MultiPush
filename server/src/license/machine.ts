import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

/**
 * Stable-enough machine identifier for licence binding.
 *
 * We hash an OS-level identifier (not a network address) so that the plain id
 * never leaves the machine. `MULTIPUSH_MACHINE_ID` is used by tests only.
 */
const BASE32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

function readMacPlatformUuid(): string {
  const output = execFileSync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
    encoding: 'utf8',
    timeout: 5_000,
  })
  const match = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(output)
  return match?.[1]?.trim() ?? ''
}

function readWindowsMachineGuid(): string {
  const output = execFileSync(
    'reg',
    ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
    { encoding: 'utf8', timeout: 5_000 },
  )
  const match = /MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]+)/.exec(output)
  return match?.[1]?.trim() ?? ''
}

function readLinuxMachineId(): string {
  for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
    try {
      const value = readFileSync(file, 'utf8').trim()
      if (value) return value
    } catch {
      // Try the next well-known location.
    }
  }
  return ''
}

function rawMachineId(): string {
  const override = process.env.MULTIPUSH_MACHINE_ID?.trim()
  if (override) return override
  if (process.platform === 'darwin') return readMacPlatformUuid()
  if (process.platform === 'win32') return readWindowsMachineGuid()
  return readLinuxMachineId()
}

function base32(bytes: Buffer): string {
  let buffer = 0
  let bits = 0
  let output = ''
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte
    bits += 8
    while (bits >= 5) {
      output += BASE32[(buffer >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) output += BASE32[(buffer << (5 - bits)) & 31]
  return output
}

/** Human-readable machine code, e.g. `MP-7K2M-9Q4X-...`. */
export function computeMachineCode(): string {
  const raw = rawMachineId()
  if (!raw) throw new Error('无法识别本机硬件标识，请联系作者手动处理')
  const digest = createHash('sha256').update(`multipush-desktop:${raw}`).digest()
  const code = base32(digest.subarray(0, 10)).slice(0, 16)
  return `MP-${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8, 12)}-${code.slice(12, 16)}`
}

/** Compare machine codes ignoring separators and case. */
export function normalizeMachineCode(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, '')
}
