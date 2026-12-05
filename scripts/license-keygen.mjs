import { generateKeyPairSync } from 'node:crypto'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Generate the Ed25519 key pair used by the desktop licensing system.
 *
 * - The public key is safe to publish: it is inlined into the desktop client so
 *   it can verify offline licence tokens, and belongs in the GitHub Actions
 *   repository variable `MULTIPUSH_LICENSE_PUBLIC_KEY`.
 * - The private key signs activation tokens on the hosted MultiPush service.
 *   Configure it there as `LICENSE_PRIVATE_KEY` (base64 PKCS8 DER) and never
 *   commit it.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const directory = path.join(root, '.license-keys')
mkdirSync(directory, { recursive: true, mode: 0o700 })

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const publicKeyBase64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
const privateKeyBase64 = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64')

const publicFile = path.join(directory, 'public-key.b64')
const privateFile = path.join(directory, 'private-key.b64')
writeFileSync(publicFile, `${publicKeyBase64}\n`, { mode: 0o644 })
writeFileSync(privateFile, `${privateKeyBase64}\n`, { mode: 0o600 })
chmodSync(privateFile, 0o600)

console.log('Ed25519 licence key pair generated:')
console.log(`  public key  ${publicFile}`)
console.log(`  private key ${privateFile}  (keep secret, never commit)`)
console.log('')
console.log('1) Put the public key into the GitHub repository variable MULTIPUSH_LICENSE_PUBLIC_KEY:')
console.log(`   ${publicKeyBase64}`)
console.log('2) Put the private key into the hosted service environment (~/.env on the server):')
console.log('   LICENSE_PRIVATE_KEY=<contents of private-key.b64>')
console.log('3) Restart `multipush.service` after updating the environment.')
