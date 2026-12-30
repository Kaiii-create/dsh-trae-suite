/** Offline Host wiring test. No profile, browser, Trae install or network needed. */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { setImmediate } from 'node:timers/promises'

const root = resolve(tmpdir())
const folder = await mkdtemp(join(root, 'dsh-fresh-install-'))
for (const key of ['DSH_HOME', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME']) process.env[key] = folder
const vault = join(folder, '.trae-auth.cn.json')
const origin = 'http://127.0.0.1:65016'
const model = 'glm-5.3-flash'
const unexpected = []
let directoryReads = 0, balanceReads = 0, generations = 0, claims = 0, taskCalls = 0
let mode = 'normal', emptyChat = false, validImage = true, workDir
let blockImageSave = false, blockedName
let batchStart, releaseBatch, beginClaim, finishClaim
const chats = []
const fixtureJwt = (id) => `test.${Buffer.from(JSON.stringify({ data: { id }, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.fixture`

// Replace fetch BEFORE importing the entry point. Fail on every unknown call,
// including errors swallowed by fire-and-forget background work.
globalThis.fetch = async (url, init) => {
  const { pathname } = new URL(url)
  if (!(init.signal instanceof AbortSignal)) unexpected.push(`missing deadline: ${pathname}`)
  init.signal?.throwIfAborted()
  if (pathname.endsWith('/web_user_ent_usage')) {
    balanceReads++
    return Response.json({ usage_summary: { total_amount: 25, consumed_amount: 5 } })
  }
  if (pathname.endsWith('/checkin_credits/status')) return Response.json({ enable: true, checked_in: claims > 0 })
  if (pathname.endsWith('/checkin_credits/claim')) {
    claims++
    beginClaim?.resolve()
    await finishClaim?.promise
    return Response.json({ code: 0 })
  }
  if (pathname.endsWith('/get_detail_param')) {
    directoryReads++
    batchStart?.resolve()
    await releaseBatch?.promise
    const fn = JSON.parse(init.body).function
    if (mode === 'outage' && fn !== 'solo_work_remote') return new Response(null, { status: 503 })
    const rows = mode === 'outage' ? [] : [{ config_name: model, display_config: { display_name: 'GLM Flash' } }]
    return Response.json({ config_info_list: rows })
  }
  if (pathname.endsWith('/create_agent_task')) {
    taskCalls++
    chats.push(init.headers['X-Ide-Token'])
    const output = emptyChat ? '' : 'ok'
    return new Response(`event:message\ndata:{"response":"${output}"}\n\nevent:token_usage\ndata:{"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\nevent:turn_completion\ndata:{"finish_reason":"stop"}\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    })
  }
  if (pathname.endsWith('/tool_text_to_image')) {
    generations++
    return Response.json({ uri: 'fixture' })
  }
  if (pathname.endsWith('/get_resource_url')) return Response.json({ url_map: { fixture: 'https://example.invalid/fixture' } })
  if (pathname === '/fixture') {
    if (init.headers.Authorization || init.headers['X-Ide-Token']) unexpected.push('credentials on CDN download')
    if (blockImageSave) {
      // A directory at the target filename forces the real final rename to fail.
      const dir = join(folder, 'trae-images')
      const part = (await readdir(dir)).find((name) => /^\.trae-[\da-f-]+\.part$/.test(name))
      const name = `${part.slice(1, -5)}.png`
      await mkdir(join(dir, name))
      blockedName = name
    }
    return new Response(validImage ? Buffer.from('89504e470d0a1a0a', 'hex') : 'unavailable')
  }
  unexpected.push(pathname)
  throw new Error('Unexpected request in offline test')
}

const { apply, Config } = await import('../lib/index.js')
const { ROUTE_BASE, ROUTE_CALLBACK } = await import('../lib/flow.js')
const { CN_DIRECTORY_FUNCTIONS } = await import('../lib/directory.js')
const { prefsPathOf, catalogPathOf, readCatalogCache } = await import('../lib/prefs.js')
const { accountKey, resolveAuthFile } = await import('../lib/vault.js')
const { CredentialStore } = await import('../lib/credentials.js')

function mount() {
  const routes = new Map(), injectors = new Map(), effects = [], events = [], tools = new Map(), listeners = []
  const ctx = {
    effect: (start) => { effects.push(start()) },
    inject([service], start) {
      injectors.set(service, start)
      if (ctx[service]) start(ctx)
      return { dispose: () => injectors.delete(service) }
    },
    /**
     * The `webserver/request` waterfall the callback answers from.
     *
     * The official site redirects the browser here cross-site, which route
     * admission refuses before any route is chosen, so the callback cannot be a
     * registered route. This replays the Host's own ordering: listeners first,
     * and a listener that does not call `next()` ends the chain.
     */
    on(name, listener) {
      assert.equal(name, 'webserver/request')
      listeners.push(listener)
      return () => {
        const index = listeners.indexOf(listener)
        if (index !== -1) listeners.splice(index, 1)
      }
    },
    emit: (...args) => events.push(args),
    workingDirectory: { ensure: async () => workDir },
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    webServer: {
      getOrigin: () => origin,
      register(route) {
        assert.ok(!routes.has(route.path))
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
  }
  apply(ctx, Config['~standard'].validate({}).value)
  const attach = (conflict = false) => {
    let adapter
    ctx.llm = { registerAdapter(providers, entry) {
      if (conflict) throw Object.assign(new Error('occupied'), { code: 'DUPLICATE_ADAPTER' })
      assert.deepEqual(providers, ['trae'])
      assert.equal(entry.providerInfo('trae').id, 'trae')
      entry.providerRetryPolicy('trae')
      adapter = entry
    } }
    injectors.get('llm')(ctx)
    return adapter
  }
  const api = async (path, body, expected = 200) => {
    const callback = path === ROUTE_CALLBACK || path.startsWith(`${ROUTE_CALLBACK}?`)
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
      method: body ? 'POST' : 'GET', url: callback ? path : `${ROUTE_BASE}/${path}`,
      socket: { remoteAddress: '127.0.0.1' },
      headers: { origin: callback ? 'https://www.trae.cn' : origin, host: '127.0.0.1:65016' },
    })
    let status, text
    const res = { writeHead: (code) => { status = code }, end: (chunk) => { text = String(chunk) } }
    // Listeners run before route selection, exactly as the Host dispatches.
    let answered = false
    for (const listener of [...listeners]) {
      let advanced = false
      await listener(req, res, async () => { advanced = true })
      if (!advanced) { answered = true; break }
    }
    if (!answered) {
      const route = routes.get(`${ROUTE_BASE}/${path}`)
      assert.ok(route, `nothing answers ${path}`)
      await route.handler(req, res)
    }
    if (status !== expected) assert.fail(`${path}: HTTP ${status} (expected ${expected}) ${!callback && status >= 400 ? JSON.parse(text).error : ''}`)
    if (!callback) return JSON.parse(text)
  }
  const dispose = () => {
    for (const end of effects.splice(0).reverse()) end?.()
    assert.equal(routes.size, 0)
    assert.equal(listeners.length, 0, 'the callback listener is removed on teardown')
    assert.equal(tools.size, 0)
  }
  return { api, attach, dispose, events, tools }
}

const idOf = (userId) => accountKey({ userId, edition: 'cn' })
const a = idOf('A'), b = idOf('B')
const input = { provider: 'trae', model, messages: [{ role: 'user', content: 'hi' }] }
const groups = CN_DIRECTORY_FUNCTIONS.length
let host
try {
  assert.equal(resolveAuthFile(''), vault)
  host = mount()
  const { api, tools, events } = host
  const act = (body, status) => api('settings/action', body, status)
  const initial = await api('settings')
  assert.deepEqual(initial.accounts, [])
  assert.equal(initial.providerState, 'waiting')
  assert.ok(!initial.pool.enabled && !initial.flags.autoCheckin && !initial.flags.drawImageEnabled)
  assert.equal(tools.size, 0)
  const adapter = host.attach()
  assert.deepEqual(await adapter.listModels('trae'), [])
  assert.equal(directoryReads + balanceReads + claims + generations, 0)

  // Drive the actual HTTP handlers. Only confirmation may persist or refresh.
  const link = new URL((await api('start', {})).url)
  const callback = new URL(link.searchParams.get('auth_callback_url'))
  assert.equal(`${callback.origin}${callback.pathname}`, `${origin}/authorize`)
  const params = new URLSearchParams({
    loginTraceID: link.searchParams.get('login_trace_id'),
    userJwt: JSON.stringify({ Token: fixtureJwt('A'), RefreshToken: 'fixture-A' }),
    userInfo: JSON.stringify({ UserID: 'A', ScreenName: 'Demo A' }),
  })
  await api(`${callback.pathname}?${params}`)
  assert.equal((await api('status')).pending.accountId, a)
  await assert.rejects(readFile(vault), { code: 'ENOENT' })
  assert.equal(directoryReads, 0)
  batchStart = Promise.withResolvers()
  releaseBatch = Promise.withResolvers()
  await api('save', {})
  await batchStart.promise
  // Opening the picker and pressing refresh during hydration reuse the same job.
  assert.deepEqual(await adapter.listModels('trae'), [])
  const joined = api('refresh-models', {})
  await setImmediate()
  releaseBatch.resolve()
  assert.equal((await joined).models, 1)
  assert.equal(directoryReads, groups)
  assert.deepEqual(events.at(-1), ['llm/models-updated', 'trae'])
  assert.deepEqual((await adapter.listModels('trae')).map((m) => m.id), [model])
  const call = await adapter.prepareCall('trae', model)
  assert.equal(call.model.id, model)
  assert.equal((await api('settings')).providerState, 'ready')

  // A partial outage with no usable rows must not erase RAM or the disk cache.
  mode = 'outage'
  await api('refresh-models', {}, 400)
  assert.equal((await api('settings')).catalogState, 'failed')
  assert.equal((await adapter.listModels('trae'))[0].id, model)
  assert.equal((await readCatalogCache(catalogPathOf(folder))).models[0].id, model)

  // A second synthetic account arrives. A toggle on the default 'all' policy
  // removes exactly A; binding it outside the pool fails instead of billing B.
  const store = new CredentialStore({ authFile: vault })
  const [rowA] = await store.cnRows()
  const rowB = { ...rowA, userId: 'B', accountName: 'Demo B', accessToken: fixtureJwt('B'), refreshToken: 'fixture-B' }
  await store.save(rowB)
  await act({ action: 'pool', enabled: true })
  assert.deepEqual((await act({ action: 'pool', toggleMemberId: a })).pool.memberAccountIds, [b])
  await act({ action: 'pool', toggleMemberId: b }, 400)
  await act({ action: 'pool', autoSelect: false, accountId: a }, 400)
  await act({ action: 'pool', autoSelect: false, accountId: b })
  const composer = await api('composer')
  assert.equal(composer.activeAccountId, b)
  assert.equal(composer.accounts.find((row) => row.accountId === a).total, 20)
  assert.equal(composer.accounts.find((row) => row.accountId === a).inPool, false)
  for await (const chunk of call.stream(input)) if (chunk.type === 'finish') { assert.equal(chunk.reason.kind, 'stop'); break }
  assert.deepEqual(chats, [rowB.accessToken])
  assert.equal(taskCalls, 1)
  assert.equal((await api('usage')).accounts.find((row) => row.accountId === b).tokens.today.totalTokens, 5)
  emptyChat = true
  assert.equal((await act({ action: 'test', accountId: a })).tested, false)
  assert.equal(chats.length, 2)
  assert.equal(chats.at(-1), rowA.accessToken)
  assert.equal(taskCalls, 2)

  // Reads must not silently use yesterday's binding after a corrupted edit.
  const file = prefsPathOf(folder)
  const good = await readFile(file)
  await writeFile(file, '{')
  const rejected = await Array.fromAsync(call.stream(input))
  assert.equal(rejected.at(-1).reason.kind, 'error')
  assert.equal(chats.length, 2)
  await writeFile(file, good)

  beginClaim = Promise.withResolvers()
  finishClaim = Promise.withResolvers()
  const claim = api('checkin', { accountId: b })
  await beginClaim.promise
  await api('checkin', { accountId: a }, 400)
  finishClaim.resolve()
  assert.equal((await claim).claimed, true)
  assert.equal(claims, 1)
  assert.equal((await api('settings')).accounts[0].checkin.checkedIn, true)
  await act({ action: 'flag', name: 'showPoints', value: false })
  const reads = balanceReads
  assert.equal((await api('composer')).showPoints, false)
  assert.equal(balanceReads, reads)

  // No directory = no billable call. Bad download = one call, no retry or temp file.
  await act({ action: 'flag', name: 'drawImageEnabled', value: true })
  const draw = () => tools.get('trae_draw_image').execute({ prompt: 'offline fixture' }, { agent: {} })
  await assert.rejects(draw, { code: 'NO_DIRECTORY' })
  assert.equal(generations, 0)
  workDir = folder
  const image = await draw()
  assert.match(image.path, /^trae-images\/trae-[\da-f-]+\.png$/)
  validImage = false
  await assert.rejects(draw, { code: 'IMAGE_UNAVAILABLE' })
  await assert.rejects(draw, { code: 'COOLDOWN' })
  assert.equal(generations, 2)
  assert.deepEqual(await readdir(join(folder, 'trae-images')), [image.path.split('/')[1]])
  await act({ action: 'flag', name: 'drawImageEnabled', value: false })
  assert.equal(tools.size, 0)
  host.dispose()
  assert.equal((await Array.fromAsync(call.stream(input))).at(-1).reason.kind, 'aborted')

  // Cold activation: keep cached models available during a slow background
  // refresh. A collision is diagnosed, not thrown into the host startup path.
  host = mount()
  host.attach(true)
  assert.equal((await host.api('settings')).providerState, 'conflict')
  await host.api('refresh-models', {}, 400)
  assert.equal((await host.attach().listModels('trae'))[0].id, model)

  // Fresh Host, no cooldown yet. A save failure is not a reason to buy an image twice.
  await host.api('settings/action', { action: 'flag', name: 'drawImageEnabled', value: true })
  validImage = blockImageSave = true
  const retryDraw = () => host.tools.get('trae_draw_image').execute({ prompt: 'save failure' }, { agent: {} })
  await assert.rejects(retryDraw, { code: 'IMAGE_UNAVAILABLE', message: /未能保存/ })
  assert.ok(blockedName)
  await assert.rejects(retryDraw, { code: 'COOLDOWN' })
  assert.equal(generations, 3)
  assert.deepEqual((await readdir(join(folder, 'trae-images'))).sort(), [image.path.split('/')[1], blockedName].sort())
  assert.deepEqual(unexpected, [])
  console.log('PASS: isolated Host startup, delayed provider, authorization → catalog, outage cache, account routing,')
  console.log('      usage, claim exclusion, image preflight/save failure/cooldown, duplicate registration and teardown. Synthetic only.')
} finally {
  host?.dispose()
  assert.equal(dirname(folder), root)
  await rm(folder, { recursive: true, force: true })
}
