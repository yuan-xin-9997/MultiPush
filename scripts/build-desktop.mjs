import { cp, mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const licensePublicKey = (process.env.MULTIPUSH_LICENSE_PUBLIC_KEY ?? '').trim()
const licenseKeyRequired = process.env.MULTIPUSH_LICENSE_REQUIRE_KEY === '1'
if (licenseKeyRequired && !licensePublicKey) {
  throw new Error(
    '缺少 MULTIPUSH_LICENSE_PUBLIC_KEY：打包版必须内嵌许可证公钥。' +
      '请先运行 npm run license:keygen，并把公钥配置为构建环境变量 / GitHub Actions 仓库变量。',
  )
}
if (!licensePublicKey) {
  console.warn('[multipush] 警告：未设置 MULTIPUSH_LICENSE_PUBLIC_KEY，本次构建的安装包无法完成许可证激活。')
}
const desktop = path.join(root, 'desktop')
const serverOut = path.join(desktop, 'server')
const webOut = path.join(desktop, 'web-dist')

await rm(serverOut, { recursive: true, force: true })
await rm(webOut, { recursive: true, force: true })
await mkdir(serverOut, { recursive: true })

await build({
  entryPoints: [path.join(root, 'server', 'src', 'server.ts')],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  outfile: path.join(serverOut, 'index.cjs'),
  external: ['playwright-core'],
  sourcemap: false,
  legalComments: 'none',
  // Inline the Ed25519 public key so the packaged app can verify offline
  // licence tokens. Only the public half ever enters the repository/build.
  define: {
    'process.env.MULTIPUSH_LICENSE_PUBLIC_KEY': JSON.stringify(licensePublicKey),
  },
  logLevel: 'info',
})

const webDist = path.join(root, 'web', 'dist')
try {
  await cp(webDist, webOut, { recursive: true })
} catch (error) {
  throw new Error(`无法复制前端构建产物 ${webDist}，请先运行 npm run build:web：${error instanceof Error ? error.message : error}`)
}

console.log('[multipush] desktop assets ready: desktop/server/index.cjs, desktop/web-dist')
