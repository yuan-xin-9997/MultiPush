import { afterEach, describe, expect, it, vi } from 'vitest'
import { chromium, type Browser, type APIResponse } from 'playwright-core'
import { load } from 'cheerio'
import { PlaywrightZhihuDriver, parseZhihuPublishOutcome, parseZhihuPublishedId, zhihuResponse, type ZhihuArticle } from '../src/zhihu-browser'
import { ApiError } from '../src/errors'
import { zhihuEditorContent } from '../src/zhihu-content'

const state = { cookies: [], origins: [] }
const drivers: PlaywrightZhihuDriver[] = []
const response = (data: unknown, status = 200) => ({ status: () => status, ok: () => status >= 200 && status < 300, json: async () => data }) as APIResponse

afterEach(async () => { for (const driver of drivers.splice(0)) await driver.close(); vi.restoreAllMocks(); vi.unstubAllEnvs() })

function fixture(options: { mismatch?: boolean; createTimeout?: boolean; publishTimeout?: boolean; publishNoResponse?: boolean; sameIdOnPublish?: boolean; responseWithoutId?: boolean; deepTitle?: boolean; draftId?: string; existing?: boolean; existingSpacing?: boolean; checkState?: 'published' | 'draft' | 'reviewing'; foreignAuthor?: boolean } = {}) {
  const draftId = options.draftId || '123'
  let saved: Record<string, unknown> = { id: draftId, state: 'draft' }, publishListener: (value: unknown) => void = () => {}
  let deleted = false
  const upload = vi.fn(async () => response({ src: 'https://pic4.zhimg.com/uploaded.png' }))
  const post = vi.fn(async (url: string) => {
    if (url.endsWith('/uploaded_images')) return upload()
    if (options.createTimeout) throw Error('timeout with secret-cookie')
    return response({ id: draftId })
  })
  const patch = vi.fn(async (_url: string, value: { data: Record<string, unknown> }) => { saved = { ...saved, ...value.data }; return response({}) })
  const get = vi.fn(async (url: string) => {
    if (url.endsWith('/me')) return response({ id: 'account', name: '作者', url_token: 'author' })
    if (url.includes('/column-contributions')) return response({ data: [{ column: { id: 'c_123', title: '测试专栏', articles_count: 2 } }] })
    if (options.publishNoResponse && url.includes('/api/v4/members/author/articles')) return response({ data: [{ id: '456', title: '测试文章', author: { id: 'account' }, updated: Math.floor(Date.now() / 1000) }] })
    if (options.deepTitle && url.includes('/api/v4/members/author/articles')) {
      const offset = Number(new URL(url).searchParams.get('offset'))
      if (offset === 20) return response({ data: [{ id: '210', title: '测试文章', author: { id: 'account' }, created: Math.floor(Date.now() / 1000) - 540 }] })
      return response({ data: [{ id: '1', title: '另一篇文章', author: { id: 'account' }, created: Math.floor(Date.now() / 1000) }] })
    }
    if (url === `https://zhuanlan.zhihu.com/api/articles/${draftId}/draft` && !deleted || saved.state === 'published' && url === `https://zhuanlan.zhihu.com/api/articles/${saved.id}`) return response({ ...saved, ...(options.mismatch ? { content: '<p>丢失的内容</p>' } : {}) })
    return response({ error: { code: 4041 } }, 404)
  })
  const remove = vi.fn(async (url: string) => {
    if (url === `https://zhuanlan.zhihu.com/api/articles/${draftId}/draft`) deleted = true
    return response({})
  })
  const click = vi.fn(async () => {
    if (options.publishTimeout) throw Error('timeout with secret-cookie')
    const publishedId = options.sameIdOnPublish ? draftId : '456'
    saved = { ...saved, id: publishedId, state: 'published', title: article.title, author: { id: 'account' }, content: zhihuEditorContent(article.html.replace('https://external.test/image.png', 'https://pic4.zhimg.com/uploaded.png')) }
    if (!options.publishNoResponse) publishListener({ request: () => ({ method: () => 'POST' }), url: () => 'https://www.zhihu.com/api/v4/content/publish', json: async () => options.responseWithoutId ? ({ code: 0, data: {} }) : ({ code: 0, data: { result: JSON.stringify({ publish: { id: publishedId } }) } }) })
  })
  const page = {
    goto: vi.fn(), url: () => 'https://zhuanlan.zhihu.com/p/123/edit',
    on: (_event: string, listener: typeof publishListener) => { publishListener = listener },
    getByRole: () => ({ first: () => ({ click }) }),
    locator: () => ({ last: () => ({ getByRole: () => ({ last: () => ({ isVisible: async () => false, click: async () => {} }) }) }) }),
    waitForTimeout: vi.fn(),
  }
  const context = { setDefaultTimeout: vi.fn(), storageState: async () => state, cookies: async () => [{ name: '_xsrf', value: 'test-xsrf' }], close: vi.fn(async () => {}), newPage: async () => page, request: { post, patch, get, delete: remove } }
  vi.stubEnv('ZHIHU_BROWSER_PATH', process.execPath)
  vi.spyOn(chromium, 'launch').mockResolvedValue({ newContext: async () => context, on: vi.fn(), close: async () => {} } as unknown as Browser)
  const driver = new PlaywrightZhihuDriver(); drivers.push(driver)
  const article: ZhihuArticle = { title: '测试文章', html: '<h2>标题</h2><p><img src="https://external.test/image.png"></p><p><br></p><p><em>图 1：说明</em></p><ul>\n<li><a href="https://github.com/org/repo">项目源码</a></li>\n<li><br></li>\n<li>第二项</li>\n</ul><pre><code class="language-js">  hello\n    world</code></pre>', images: new Map([['https://external.test/image.png', { name: 'body.png', mimeType: 'image/png', buffer: Buffer.from('image') }]]) }
  if (options.existing) saved = { ...saved, title: article.title, content: zhihuEditorContent(article.html.replace('https://external.test/image.png', 'https://pic4.zhimg.com/uploaded.png')) }
  if (options.existingSpacing) saved.content = String(saved.content).replace('</h2>', '</h2>\n<p><br></p>\n')
  if (options.checkState) saved = { ...saved, title: article.title, author: { id: options.foreignAuthor ? 'other-account' : 'account' }, state: options.checkState === 'published' ? 'published' : 'draft', has_publishing_draft: options.checkState === 'reviewing' }
  return { driver, article, post, patch, get, remove, page, click, context }
}

describe('Zhihu browser publishing', () => {
  it('lists the columns available to the connected Zhihu account', async () => {
    const { driver } = fixture()
    expect(await driver.listColumns(state)).toMatchObject({ columns: [{ id: 'c_123', title: '测试专栏', articlesCount: 2 }] })
  })

  it('distinguishes missing articles and drafts from an inconclusive check', async () => {
    const { driver, post } = fixture()
    expect(await driver.checkPublication(state, '999', '测试文章')).toMatchObject({ status: 'missing' })
    expect(post).not.toHaveBeenCalled()
  })

  it('requires reconciliation when the resumed draft disappears', async () => {
    const { driver, article, post, patch } = fixture()
    await expect(driver.publish(state, article, 'publish', vi.fn(), '999')).rejects.toMatchObject({ code: 'zhihu_draft_missing' })
    expect(post).not.toHaveBeenCalled()
    expect(patch).not.toHaveBeenCalled()
  })
  it('rechecks a published result only when its identity, title and author match', async () => {
    const { driver, post } = fixture({ checkState: 'published' })
    expect(await driver.checkPublication(state, '123', '测试文章')).toMatchObject({ status: 'published', url: 'https://zhuanlan.zhihu.com/p/123' })
    expect(post).not.toHaveBeenCalled()
  })

  it.each([{ checkState: 'published' as const, foreignAuthor: true }, { checkState: 'reviewing' as const }])('does not confirm a different author or pending review: %j', async options => {
    const { driver } = fixture(options)
    expect(await driver.checkPublication(state, '123', '测试文章')).toMatchObject({ status: 'unknown' })
  })

  it('reports an existing draft without asserting it is safe to republish', async () => {
    const { driver } = fixture({ checkState: 'draft' })
    expect(await driver.checkPublication(state, '123', '测试文章')).toMatchObject({ status: 'draft' })
  })
  it('uploads image bytes, writes native formatting, and reads the stored draft before reporting success', async () => {
    const { driver, article, post, patch, get } = fixture()
    const progress = vi.fn()
    const result = await driver.publish(state, article, 'draft', progress)
    expect(result).toMatchObject({ status: 'draft', remoteId: '123', url: 'https://zhuanlan.zhihu.com/p/123/edit' })
    expect(post.mock.calls[0][0]).toBe('https://zhuanlan.zhihu.com/api/uploaded_images')
    const content = String(patch.mock.calls[1][1].data.content), $ = load(content)
    expect($('img').attr('src')).toBe('https://pic4.zhimg.com/uploaded.png')
    expect($('img').attr('data-caption')).toBe('图 1：说明')
    expect($('figure,figcaption').length).toBe(0)
    expect($('li').length).toBe(2)
    expect($('a').attr('href')).toBe('https://github.com/org/repo')
    expect($('pre').text()).toBe('  hello\n    world')
    expect(get.mock.calls.map(call => call[0])).toContain('https://zhuanlan.zhihu.com/api/articles/123/draft')
    expect(get.mock.calls.map(call => call[0])).not.toContain('https://zhuanlan.zhihu.com/api/articles/123')
    expect(progress).toHaveBeenCalledWith(expect.objectContaining({ remoteId: '123' }))
  })

  it('does not click publish if the saved article fails content verification', async () => {
    const { driver, article, click } = fixture({ mismatch: true })
    await expect(driver.publish(state, article, 'publish', vi.fn())).rejects.toMatchObject({ code: 'zhihu_content_mismatch' })
    expect(click).not.toHaveBeenCalled()
  })

  it('resumes the original 19-digit draft without creating a duplicate or uploading images again', async () => {
    const id = '2097403941332037715'
    const { driver, article, post, get } = fixture({ draftId: id, existing: true })
    expect(await driver.publish(state, article, 'draft', vi.fn(), id)).toMatchObject({ status: 'draft', remoteId: id })
    expect(post).not.toHaveBeenCalled()
    expect(get.mock.calls.map(call => call[0])).toContain(`https://zhuanlan.zhihu.com/api/articles/${id}/draft`)
  })

  it('cleans legacy empty paragraphs when resuming a verified draft', async () => {
    const { driver, article, post, patch } = fixture({ existing: true, existingSpacing: true })
    expect(await driver.publish(state, article, 'draft', vi.fn(), '123')).toMatchObject({ status: 'draft', remoteId: '123' })
    expect(post).not.toHaveBeenCalled()
    const $ = load(String(patch.mock.calls[1][1].data.content), null, false)
    expect($.root().contents().toArray().every(n => n.type === 'tag')).toBe(true)
    expect($('p').toArray().some(n => !$(n).text().trim() && !$(n).find('img').length)).toBe(false)
  })

  it('does not overwrite a resumed draft whose content changed outside the system', async () => {
    const { driver, article, patch, post } = fixture({ existing: true, mismatch: true })
    await expect(driver.publish(state, article, 'publish', vi.fn(), '123')).rejects.toMatchObject({ code: 'zhihu_content_mismatch' })
    expect(patch).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()
  })

  it('requires explicit platform publication identity and reads back the published article', async () => {
    const { driver, article, click, get } = fixture()
    expect(await driver.publish(state, article, 'publish', vi.fn())).toMatchObject({ status: 'published', remoteId: '456', url: 'https://zhuanlan.zhihu.com/p/456' })
    expect(click).toHaveBeenCalledTimes(1)
    expect(get.mock.calls.map(call => call[0])).toContain('https://zhuanlan.zhihu.com/api/articles/456')
  })

  it('confirms publication by polling the draft article id when the response carries no id', async () => {
    vi.stubEnv('ZHIHU_CONFIRM_TIMEOUT_MS', '3000')
    const { driver, article } = fixture({ sameIdOnPublish: true, responseWithoutId: true })
    expect(await driver.publish(state, article, 'publish', vi.fn())).toMatchObject({ status: 'published', remoteId: '123', url: 'https://zhuanlan.zhihu.com/p/123' })
  })

  it('matches titles that differ only by spacing and checks a batch in one session', async () => {
    const { driver, post } = fixture({ checkState: 'published' })
    const batch = await driver.checkPublications(state, [{ remoteId: '123', title: '测 试 文 章' }, { remoteId: '999', title: '另一篇文章' }])
    expect(batch.results).toMatchObject([{ status: 'published', remoteId: '123' }, { status: 'missing' }])
    expect(post).not.toHaveBeenCalled()
  })

  it('pages through the article list to find an older record published under another id', async () => {
    const { driver } = fixture({ deepTitle: true })
    const since = Math.floor(Date.now() / 1000)
    const result = await driver.checkPublications(state, [{ remoteId: '999', title: '测 试 文 章', since }])
    expect(result.results[0]).toMatchObject({ status: 'published', remoteId: '210', url: 'https://zhuanlan.zhihu.com/p/210' })
  })

  it('finds the newly published article by title when the publish response never arrives', async () => {
    vi.stubEnv('ZHIHU_PUBLISH_RESPONSE_TIMEOUT_MS', '0')
    vi.stubEnv('ZHIHU_CONFIRM_TIMEOUT_MS', '1000')
    const { driver, article } = fixture({ publishNoResponse: true })
    expect(await driver.publish(state, article, 'publish', vi.fn())).toMatchObject({ status: 'published', remoteId: '456', url: 'https://zhuanlan.zhihu.com/p/456' })
  })

  it.each([{ createTimeout: true }, { publishTimeout: true }])('treats timed-out writes as uncertain and never leaks credentials: %j', async options => {
    const { driver, article, click } = fixture(options)
    await expect(driver.publish(state, article, 'publish', vi.fn())).rejects.toMatchObject({ code: 'zhihu_result_uncertain', message: expect.not.stringContaining('secret-cookie') })
    expect(click.mock.calls.length).toBeLessThanOrEqual(1)
  })

  it('maps expired auth and security challenges without exposing upstream bodies', async () => {
    await expect(zhihuResponse(response({ secret: 'cookie' }, 401), '检查')).rejects.toMatchObject({ code: 'zhihu_session_expired', status: 409 })
    await expect(zhihuResponse(response({ secret: 'cookie' }, 403), '检查')).rejects.toMatchObject({ code: 'zhihu_security_check', status: 409 })
    await expect(zhihuResponse(response({ error: 'secret-cookie' }), '保存')).rejects.toBeInstanceOf(ApiError)
    await expect(zhihuResponse(response({ error: 'secret-cookie' }), '保存')).rejects.not.toThrow('secret-cookie')
  })

  it('does not infer publication success from an accepted response, missing ID, or malformed data', () => {
    for (const value of [{}, { code: '', data: { result: { publish: { id: '123' } } } }, { code: 0 }, { code: 0, data: { result: 'bad' } }, { code: 1, data: { result: { publish: { id: 123 } } } }]) expect(parseZhihuPublishedId(value)).toBeNull()
    expect(parseZhihuPublishedId({ code: 0, data: { result: '{"publish":{"id":123}}' } })).toBe('123')
    expect(parseZhihuPublishOutcome({ code: 0, data: { id: 456 } })).toEqual({ id: '456', rejected: false, message: '' })
    expect(parseZhihuPublishOutcome({ code: 0, data: { article: { id: '789' } } })).toMatchObject({ id: '789', rejected: false })
    expect(parseZhihuPublishOutcome({ error: { code: 1 }, message: '内容正在审核' })).toMatchObject({ id: null, rejected: true, message: '内容正在审核' })
  })
})


describe('Zhihu browser draft deletion', () => {
  it('deletes a draft with the documented draft endpoint and verifies it is gone', async () => {
    const { driver, remove } = fixture()
    await expect(driver.deleteDraft(state, '123')).resolves.toMatchObject({ message: '已删除知乎草稿' })
    expect(remove).toHaveBeenCalledWith('https://zhuanlan.zhihu.com/api/articles/123/draft', expect.anything())
  })

  it('never deletes a published article through the draft endpoint', async () => {
    const { driver, remove } = fixture({ checkState: 'published' })
    await expect(driver.deleteDraft(state, '123')).rejects.toMatchObject({ code: 'zhihu_delete_published' })
    expect(remove).not.toHaveBeenCalled()
  })
})
