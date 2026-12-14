import { afterEach, describe, expect, it, vi } from 'vitest'
import { PublicationVerifier, type PublicationCheck, type VerifiablePublication } from '../src/publication-verification'

const record = (id: string): VerifiablePublication => ({
  id,
  title: `标题 ${id}`,
  remoteId: `remote-${id}`,
  url: null,
  createdAt: '2026-01-01T00:00:00.000Z',
})

function setup(overrides: Partial<ConstructorParameters<typeof PublicationVerifier>[0]> = {}) {
  const resolve = vi.fn(() => true)
  const resolveDraft = vi.fn(() => true)
  const note = vi.fn()
  const check = vi.fn<(userId: string, records: VerifiablePublication[]) => Promise<PublicationCheck[]>>()
  const verifier = new PublicationVerifier({
    platform: 'juejin',
    label: '掘金',
    users: () => [],
    hasAccount: () => true,
    busy: () => false,
    list: () => [record('a')],
    check,
    resolve,
    resolveDraft,
    note,
    delayMs: 60_000,
    ...overrides,
  })
  return { verifier, resolve, resolveDraft, note, check }
}

const verifiers: PublicationVerifier[] = []
afterEach(() => { for (const verifier of verifiers.splice(0)) verifier.close() })

describe('PublicationVerifier', () => {
  it('marks a confirmed publication and prefixes the message', async () => {
    const { verifier, resolve, note, check } = setup()
    verifiers.push(verifier)
    check.mockResolvedValue([{ status: 'published', url: 'https://example.com/a', message: '文章已发布' }])

    await expect(verifier.reconcile('user')).resolves.toMatchObject({ checked: 1, published: 1, remaining: 0, skipped: false })
    expect(resolve).toHaveBeenCalledWith('user', record('a'), expect.objectContaining({ status: 'published' }), '已自动核实：文章已发布')
    expect(note).not.toHaveBeenCalled()
  })

  it('keeps an unconfirmed publication uncertain with the newest note', async () => {
    const { verifier, resolve, note, check } = setup()
    verifiers.push(verifier)
    check.mockResolvedValue([{ status: 'unknown', url: null, message: '暂未找到，可能仍在审核' }])

    await expect(verifier.reconcile('user')).resolves.toMatchObject({ checked: 1, published: 0, remaining: 1 })
    expect(note).toHaveBeenCalledWith('user', record('a'), '暂未找到，可能仍在审核')
    expect(resolve).not.toHaveBeenCalled()
  })

  it('uses resolveDraft when the platform stops at a draft', async () => {
    const { verifier, resolve, resolveDraft, check } = setup()
    verifiers.push(verifier)
    check.mockResolvedValue([{ status: 'draft', url: null, message: '草稿仍在草稿箱' }])

    await expect(verifier.reconcile('user')).resolves.toMatchObject({ checked: 1, published: 1, remaining: 0 })
    expect(resolveDraft).toHaveBeenCalledWith('user', record('a'), expect.objectContaining({ status: 'draft' }), '已自动核实：草稿仍在草稿箱')
    expect(resolve).not.toHaveBeenCalled()
  })

  it('skips without an account or while the platform is busy', async () => {
    const noAccount = setup({ hasAccount: () => false })
    verifiers.push(noAccount.verifier)
    await expect(noAccount.verifier.reconcile('user')).resolves.toMatchObject({ skipped: true, checked: 0 })

    const busy = setup({ busy: () => true })
    verifiers.push(busy.verifier)
    await expect(busy.verifier.reconcile('user')).resolves.toMatchObject({ skipped: true, checked: 0 })
    expect(busy.check).not.toHaveBeenCalled()
  })

  it('reports remaining records when the platform check throws', async () => {
    const { verifier, note, check } = setup()
    verifiers.push(verifier)
    check.mockRejectedValue(new Error('平台接口失败'))

    await expect(verifier.reconcile('user')).resolves.toMatchObject({ checked: 0, published: 0, remaining: 1, message: '平台接口失败' })
    expect(note).not.toHaveBeenCalled()
  })
})
