import { createHash, randomBytes } from 'node:crypto'

/**
 * Licence keys are bearer secrets: whoever holds the key can bind one machine.
 * Only a SHA-256 hash is stored server-side; the plaintext key is shown once at
 * creation time.
 */
const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
const KEY_LENGTH = 20

function randomKey(): string {
  const bytes = randomBytes(KEY_LENGTH)
  let value = ''
  for (let index = 0; index < KEY_LENGTH; index += 1) {
    // 256 is a multiple of 32, so `% 32` introduces no modulo bias.
    value += ALPHABET[bytes[index] % ALPHABET.length]
  }
  return value
}

/** Generate a display key such as `7K2M-9Q4X-...` (20 characters). */
export function generateLicenseKey(): string {
  return randomKey().match(/.{4}/g)!.join('-')
}

/** Uppercase and strip separators so `mp-7k2m...` and `MP7K2M...` match. */
export function normalizeLicenseKey(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, '')
}

export function licenseKeyHash(normalizedKey: string): string {
  return createHash('sha256').update(normalizedKey).digest('hex')
}

/** Last four characters, safe to show in the admin list. */
export function licenseKeyHint(normalizedKey: string): string {
  return normalizedKey.slice(-4)
}
