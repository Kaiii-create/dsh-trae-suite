#!/usr/bin/env node
/**
 * End-to-end test of the Host routes: it drives `registerRoutes()` against a fake
 * webserver and fake request/response objects, and walks the whole flow —
 * generate, receive the callback, confirm, save — then reads the vault back.
 *
 * Network is intercepted: `fetch` is replaced so the official verification
 * endpoint answers with a synthetic success. No real account is touched.
 *
 *   node scripts/route-test.mjs
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'

const folder = await mkdtemp(join(tmpdir(), 'dsh-trae-auth-route-'))
const vault = join(folder, '.trae-auth.cn.json')

/** A three-segment JWT with an unsigned payload, shaped like Trae's. */
function token(uid, exp = Math.floor(Date.now() / 1000) + 3600, idField = 'id') {
  const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url')
  const payload = Buffer.from(
    JSON.stringify({ exp, data: { [idField]: uid, source_id: 'route-test-source', tenant_id: 'shared-platform-tenant' } }),
  ).toString('base64url')
  return `${header}.${payload}.fakeSignature`
}

/**
 * The query the official page redirects back with.
 *
 * `key` exists because the real page echoes the trace as `loginTraceID`, while
 * the older shape is `login_trace_id`; both have to be admitted, and a missing
 * trace has to be refused.
 */
const callbackQuery = (uid, trace = TRACE, key = 'login_trace_id') =>
  new URLSearchParams({
    scope: 'solo',
    [key]: trace,
    userJwt: JSON.stringify({
      Token: token(uid),
      RefreshToken: `route-refresh-${uid}`,
      RefreshExpireAt: new Date(Date.now() + 86_400_000).toISOString(),
    }),
    userInfo: JSON.stringify({ UserID: uid, ScreenName: `route-${uid}`, TenantID: 'shared-platform-tenant' }),
  })

// The flow mints its own trace, so the callback's trace is read back from the URL.
let TRACE = ''

/** Replace the global fetch the protocol uses for its read-only verification. */
const realFetch = globalThis.fetch
globalThis.fetch = async (url, options = {}) => {
  const parsed = new URL(url)
  assert.equal(parsed.origin, 'https://api.trae.cn')
  assert.equal(parsed.pathname, '/trae/api/v2/pay/web_user_ent_usage')
  assert.equal(options.method, 'POST')
  assert.match(options.headers.Authorization, /^Cloud-IDE-JWT /)
  return new Response(JSON.stringify({ code: 0, data: {} }))
}

/**
 * A fake webserver that keeps every registered route addressable and replays the
 * `webserver/request` waterfall in registration order.
 *
 * The callback is no longer a route — route admission refuses a cross-site
 * navigation from the official site before any route is chosen — so the test
 * has to drive the same waterfall the Host runs ahead of `handle`.
 */
function fakeWebServer() {
  const routes = new Map()
  const listeners = []
  return {
    webServer: {
      getOrigin: () => 'http://127.0.0.1:65015',
      register(route) {
        assert.ok(!routes.has(route.path), `duplicate route ${route.path}`)
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
    routes,
    listeners,
    on(name, listener) {
      assert.equal(name, 'webserver/request', 'only the request waterfall is subscribed to')
      listeners.push(listener)
      return () => {
        const index = listeners.indexOf(listener)
        if (index !== -1) listeners.splice(index, 1)
      }
    },
    /** The route a path resolves to, honouring exact-then-prefix matching. */
    match(path) {
      if (routes.has(path)) return routes.get(path)
      let best
      for (const route of routes.values()) {
        if (route.kind !== 'prefix') continue
        if (path !== route.path && !path.startsWith(`${route.path}/`)) continue
        if (best === undefined || route.path.length > best.path.length) best = route
      }
      return best
    },
  }
}

/** A fake response that records what the handler wrote. */
function fakeResponse() {
  const record = { status: 0, headers: {}, body: '' }
  return {
    record,
    writeHead(status, headers) {
      record.status = status
      record.headers = { ...record.headers, ...headers }
    },
    end(chunk) {
      if (chunk !== undefined) record.body += String(chunk)
    },
  }
}

/** A fake request: a readable body plus the headers the guard inspects. */
function fakeRequest({ method = 'GET', url, headers = {}, body = '' }) {
  const stream = Readable.from(body === '' ? [] : [Buffer.from(body)])
  stream.method = method
  stream.url = url
  stream.headers = { host: '127.0.0.1:65015', ...headers }
  stream.socket = { remoteAddress: '127.0.0.1' }
  return stream
}

/**
 * Invoke whatever answers a path and return its recorded response.
 *
 * The Host runs the `webserver/request` waterfall BEFORE it looks at any route,
 * and a listener that does not call `next()` ends the chain there. The fake
 * replays exactly that order, so a callback that wrongly claims a path would
 * shadow the route behind it.
 */
async function invoke(server, path, request) {
  const response = fakeResponse()
  let answered = false
  for (const listener of [...server.listeners]) {
    let advanced = false
    await listener(request, response, async () => {
      advanced = true
    })
    if (!advanced) {
      answered = true
      break
    }
  }
  if (!answered) {
    const route = server.match(path)
    if (route === undefined) {
      response.writeHead(404)
      response.end('not found')
    } else {
      await route.handler(request, response)
    }
  }
  return response.record
}

let server
try {
  // `flow.js` rather than `index.js`: the Cordis entry point imports the
  // Schemastery Config schema, which only resolves inside the profile. The flow
  // and its routes are the behaviour under test, and they are dependency-free.
  const { AuthFlow, registerRoutes, originAllowed } = await import('../lib/flow.js')
  server = fakeWebServer()
  const flow = new AuthFlow({
    authFile: vault,
    device: Promise.resolve({ machineId: 'test-machine', deviceId: 'test-device' }),
    origin: server.webServer.getOrigin(),
  })
  // The Host's trusted authorities are read lazily, like `webStartup` is at
  // runtime, so the test can add one after the routes are registered.
  const trustedHosts = []
  const disposeRoutes = registerRoutes(server, flow, server.webServer.getOrigin, () => trustedHosts)
  const receive = (uid) => flow.receive(callbackQuery(uid, flow.session.trace))
  const notifications = []
  flow.onSaved = async (saved) => {
    notifications.push(saved.account.accountId)
    throw new Error('Synthetic cache failure')
  }

  // 1. Every API route this bundle owns is registered and keeps the required
  //    session; the callback is a waterfall listener, not a route.
  const paths = [...server.routes.keys()].sort()
  assert.deepEqual(paths, [
    '/plugins/dsh-trae-suite/cancel',
    '/plugins/dsh-trae-suite/checkin',
    '/plugins/dsh-trae-suite/composer',
    '/plugins/dsh-trae-suite/refresh-models',
    '/plugins/dsh-trae-suite/save',
    '/plugins/dsh-trae-suite/settings',
    '/plugins/dsh-trae-suite/settings/action',
    '/plugins/dsh-trae-suite/start',
    '/plugins/dsh-trae-suite/status',
    '/plugins/dsh-trae-suite/usage',
  ])
  for (const path of paths) assert.equal(server.routes.get(path).auth, undefined, `${path} keeps the required session`)
  assert.equal(server.listeners.length, 1, 'exactly one request-waterfall listener: the callback')
  assert.equal(server.routes.has('/authorize'), false, 'the callback is not an anonymous route any more')

  // 1b. A path that is not the callback, or an authority that is not this
  //     machine, is handed back to the Host untouched.
  let result
  for (const url of ['/authorize/extra', '/authorizes', '/']) {
    result = await invoke(server, url, fakeRequest({ url }))
    assert.equal(result.status, 404, `${url} must fall through to the Host`)
  }
  result = await invoke(
    server,
    '/authorize',
    fakeRequest({ url: '/authorize', headers: { host: 'attacker.example' } }),
  )
  assert.equal(result.status, 404, 'a foreign authority is not this callback')
  result = await invoke(server, '/plugins/dsh-trae-suite/status', fakeRequest({ url: '/plugins/dsh-trae-suite/status' }))
  assert.equal(result.status, 200, 'the callback listener must not shadow a route it does not own')

  // 2. Status on a machine with no vault yet reports an empty list, not an error.
  result = await invoke(server, '/plugins/dsh-trae-suite/status', fakeRequest({ url: '/plugins/dsh-trae-suite/status' }))
  assert.equal(result.status, 200)
  const body0 = JSON.parse(result.body)
  assert.deepEqual(body0.accounts, [])
  assert.equal(body0.messageKey, 'ready')
  assert.equal(body0.live, false)
  assert.equal(body0.authFile, resolve(vault))

  // 3. A foreign Origin cannot drive the API even with a valid session.
  result = await invoke(
    server,
    '/plugins/dsh-trae-suite/start',
    fakeRequest({
      method: 'POST',
      url: '/plugins/dsh-trae-suite/start',
      headers: { origin: 'https://evil.invalid', host: 'evil.invalid' },
    }),
  )
  assert.equal(result.status, 403)
  // 3b. An Origin declared with `--trusted-host` is the same page through a
  //     reverse proxy and may drive the API; an undeclared one still cannot.
  trustedHosts.push('192.168.31.9:13080', 'dsh.example.test', 'dsh.example.test:9443', 'only-port.example.test:9443')
  for (const origin of [
    'http://192.168.31.9:13080',
    'https://dsh.example.test',
    'https://dsh.example.test:9443',
    'http://dsh.example.test:8080', // a port-less entry matches any port
  ])
    assert.equal(originAllowed(fakeRequest({ headers: { origin } }), flow.origin, trustedHosts), true)
  for (const origin of [
    'http://192.168.31.9:13081',
    'https://only-port.example.test:9444',
    'https://evil.example.test',
    'http://192.168.31.9:13080.evil.example.test',
  ])
    assert.equal(originAllowed(fakeRequest({ headers: { origin } }), flow.origin, trustedHosts), false)
  assert.equal(
    originAllowed(fakeRequest({ headers: { origin: 'https://evil.example.test' } }), flow.origin, ['evil.example.test/path']),
    false,
    'a non-authority entry must not grant trust',
  )
  result = await invoke(
    server,
    '/plugins/dsh-trae-suite/status',
    fakeRequest({
      url: '/plugins/dsh-trae-suite/status',
      headers: { origin: 'https://dsh.example.test' },
    }),
  )
  assert.equal(result.status, 200, 'a declared trusted origin can call an API route')
  result = await invoke(
    server,
    '/plugins/dsh-trae-suite/status',
    fakeRequest({
      url: '/plugins/dsh-trae-suite/status',
      headers: { origin: 'https://evil.example.test', host: 'evil.example.test' },
    }),
  )
  assert.equal(result.status, 403, 'an undeclared origin is refused even when Origin matches Host')
  for (const origin of ['http://localhost:65015', 'http://[::1]:65015'])
    assert.equal(originAllowed(fakeRequest({ headers: { origin } }), flow.origin), true)
  for (const origin of ['http://127.0.0.1:1234', 'http://localhost:1234', 'https://127.0.0.1:65015', 'null', ''])
    assert.equal(originAllowed(fakeRequest({ headers: { origin } }), flow.origin), false)
  const local = fakeRequest({ headers: { origin: 'http://localhost:65015' } })
  local.socket.localPort = 65015
  assert.equal(originAllowed(local, ''), true, 'the listening socket supplies the port if getOrigin is unavailable')
  local.socket.localPort = 65016
  assert.equal(originAllowed(local, ''), false)
  assert.equal(originAllowed(local, 'https://localhost:65015'), false)
  assert.equal(originAllowed(fakeRequest({ headers: { origin: 'http://10.0.0.2:1234' } }), 'http://10.0.0.2:65015'), false)

  // 4. Starting a flow returns a link to the official site carrying this flow's trace.
  result = await invoke(
    server,
    '/plugins/dsh-trae-suite/start',
    fakeRequest({ method: 'POST', url: '/plugins/dsh-trae-suite/start', headers: { origin: 'http://127.0.0.1:65015' } }),
  )
  assert.equal(result.status, 200)
  const started = JSON.parse(result.body)
  const authUrl = new URL(started.url)
  assert.equal(authUrl.origin, 'https://www.trae.cn')
  TRACE = authUrl.searchParams.get('login_trace_id')
  assert.ok(TRACE && TRACE.length > 10, 'the link carries a trace')
  const callbackUrl = new URL(authUrl.searchParams.get('auth_callback_url'))
  assert.equal(callbackUrl.origin, 'http://127.0.0.1:65015')
  assert.equal(callbackUrl.pathname, '/authorize')
  assert.equal(callbackUrl.search, '', 'the callback URL carries no query of its own')
  assert.equal(authUrl.searchParams.get('auth_callback_url'), 'http://127.0.0.1:65015/authorize')

  // 5. Status now reports a live flow.
  let body = JSON.parse((await invoke(server, '/plugins/dsh-trae-suite/status', fakeRequest({ url: '/plugins/dsh-trae-suite/status' }))).body)
  assert.equal(body.live, true)

  // 6. The path is fixed, so admission is the trace: a wrong one and a missing
  //    one are both refused, and neither stages anything.
  const noTrace = callbackQuery('X', 'dropped')
  noTrace.delete('login_trace_id')
  for (const query of [
    callbackQuery('X', 'a-trace-from-an-older-attempt'),
    callbackQuery('X', 'a-trace-from-an-older-attempt', 'state'),
    noTrace,
    new URLSearchParams(),
  ]) {
    result = await invoke(
      server,
      callbackUrl.pathname,
      fakeRequest({ url: `${callbackUrl.pathname}?${query}` }),
    )
    assert.equal(result.status, 409)
  }
  body = JSON.parse((await invoke(server, '/plugins/dsh-trae-suite/status', fakeRequest({ url: '/plugins/dsh-trae-suite/status' }))).body)
  assert.equal(body.pending, null)

  // 7. Saving with nothing staged is refused.
  result = await invoke(server, '/plugins/dsh-trae-suite/save', fakeRequest({ method: 'POST', url: '/plugins/dsh-trae-suite/save' }))
  assert.equal(result.status, 400)
  await assert.rejects(() => readFile(vault), /ENOENT/)

  // 8. The real callback for this flow verifies the credential and stages it WITHOUT writing.
  result = await invoke(
    server,
    callbackUrl.pathname,
    fakeRequest({
      url: `${callbackUrl.pathname}?${callbackQuery('A', TRACE, 'loginTraceID')}`,
      headers: { origin: 'https://www.trae.cn' },
    }),
  )
  assert.equal(result.status, 200)
  assert.match(result.body, /回调已处理/)
  assert.equal(result.headers['Access-Control-Allow-Private-Network'], 'true')
  await assert.rejects(() => readFile(vault), /ENOENT/) // Nothing written by the callback.
  body = JSON.parse((await invoke(server, '/plugins/dsh-trae-suite/status', fakeRequest({ url: '/plugins/dsh-trae-suite/status' }))).body)
  assert.equal(body.pending.userId, 'A')
  assert.equal(body.pending.accountName, 'route-A')

  // 9. A second callback while one is staged is refused, so a replay cannot swap the account.
  result = await invoke(
    server,
    callbackUrl.pathname,
    fakeRequest({ url: `${callbackUrl.pathname}?${callbackQuery('B')}`, headers: { origin: 'https://www.trae.cn' } }),
  )
  assert.equal(result.status, 409)

  // 10. Confirming writes the account, and the vault holds exactly it.
  result = await invoke(server, '/plugins/dsh-trae-suite/save', fakeRequest({ method: 'POST', url: '/plugins/dsh-trae-suite/save' }))
  assert.equal(result.status, 200)
  const saved = JSON.parse(result.body)
  assert.equal(saved.count, 1)
  assert.equal(saved.updated, false)
  assert.match(saved.account.accountId, /^[a-f0-9]{24}$/)
  assert.deepEqual(notifications, [saved.account.accountId], 'a failing cache hook cannot undo the save')
  const written = JSON.parse(await readFile(vault, 'utf8'))
  assert.equal(written.version, 2)
  assert.equal(written.credentials.length, 1)
  assert.equal(written.credentials[0].userId, 'A')
  assert.equal(written.credentials[0].edition, 'cn')
  assert.equal(written.credentials[0].host, 'https://api.trae.cn')

  // 11. The flow is over: status reports no live link and no pending account.
  body = JSON.parse((await invoke(server, '/plugins/dsh-trae-suite/status', fakeRequest({ url: '/plugins/dsh-trae-suite/status' }))).body)
  assert.equal(body.live, false)
  assert.equal(body.pending, null)
  assert.equal(body.accounts.length, 1)
  assert.equal(body.messageKey, 'savedAdded')
  assert.doesNotMatch(body.message, /重新检测账号/)

  // 12. A replayed callback after the flow ended cannot resurrect it.
  result = await invoke(server, callbackUrl.pathname, fakeRequest({ url: `${callbackUrl.pathname}?${callbackQuery('A')}` }))
  assert.equal(result.status, 409)

  // 13. A non-loopback peer is refused on both route families.
  result = await invoke(
    server,
    callbackUrl.pathname,
    fakeRequest({ url: `${callbackUrl.pathname}?${callbackQuery('A')}`, headers: { origin: 'https://www.trae.cn' } }),
  )
  assert.equal(result.status, 409) // loopback, but the flow is gone

  const remote = fakeRequest({ url: '/plugins/dsh-trae-suite/status' })
  remote.socket = { remoteAddress: '10.0.0.9' }
  result = await invoke(server, '/plugins/dsh-trae-suite/status', remote)
  assert.equal(result.status, 403)

  const remoteCallback = fakeRequest({ url: `${callbackUrl.pathname}?${callbackQuery('A')}` })
  remoteCallback.socket = { remoteAddress: '10.0.0.9' }
  result = await invoke(server, callbackUrl.pathname, remoteCallback)
  assert.equal(result.status, 403)

  // 14. A preflight from the official origin is answered, which is what PNA requires.
  result = await invoke(
    server,
    callbackUrl.pathname,
    fakeRequest({ method: 'OPTIONS', url: callbackUrl.pathname, headers: { origin: 'https://www.trae.cn' } }),
  )
  assert.equal(result.status, 204)
  assert.equal(result.headers['Access-Control-Allow-Origin'], 'https://www.trae.cn')

  // Both outcomes of a delayed callback are inert after cancellation, expiry or restart.
  for (const change of ['cancel', 'expire', 'restart']) {
    for (const success of [true, false]) {
      await flow.start()
      assert.equal((await flow.snapshot()).messageKey, 'waiting')
      const first = Promise.withResolvers()
      flow.fetcher = () => first.promise
      const late = receive('stale')
      assert.equal(flow.session.processing, true)
      const second = Promise.withResolvers()
      let current
      if (change === 'cancel') flow.cancel()
      if (change === 'expire') flow.session.deadline = Date.now() - 1
      if (change === 'restart') {
        await flow.start()
        flow.fetcher = () => second.promise
        current = receive('new')
      }
      const before = await flow.snapshot()
      assert.equal(before.messageKey, { cancel: 'cancelled', expire: 'expired', restart: 'verifying' }[change])
      if (success) first.resolve(Response.json({ code: 0 }))
      else first.reject(new Error('Synthetic verification failure'))
      assert.equal((await late).ok, false)
      assert.equal(flow.messageKey, before.messageKey)
      assert.deepEqual(await flow.snapshot(), before)
      if (current) {
        assert.equal(flow.session.processing, true, 'an older failure cannot unlock a newer callback')
        second.resolve(Response.json({ code: 0 }))
        assert.equal((await current).ok, true)
        assert.equal((await flow.snapshot()).pending.userId, 'new')
      }
    }
  }

  // Expiry after verification must remove the confirmation prompt as well as the link.
  await flow.start()
  flow.fetcher = globalThis.fetch
  assert.equal((await receive('Z')).ok, true)
  flow.session.deadline = Date.now() - 1
  const stale = await flow.snapshot()
  assert.equal(stale.live, false)
  assert.equal(stale.expired, true)
  assert.equal(stale.messageKey, 'expired')
  assert.equal(stale.deadline, null)
  assert.equal(stale.pending, null)
  assert.equal((await receive('Z')).ok, false)
  await assert.rejects(flow.save(), /没有可保存/)
  assert.deepEqual(notifications, [saved.account.accountId])

  // A current rejection is retryable. Once confirmed, even an earlier start still
  // waiting for the vault cannot replace that session or the saved message.
  await flow.start()
  flow.fetcher = async () => Response.json({ code: 1 })
  assert.equal((await receive('A')).ok, false)
  assert.equal(flow.session.processing, false)
  flow.fetcher = globalThis.fetch
  assert.equal((await receive('A')).ok, true)
  const superseded = assert.rejects(flow.start(), /失效/)
  const commit = flow.save()
  assert.throws(() => flow.cancel(), /正在原子保存/)
  await assert.rejects(flow.start(), /正在原子保存/)
  await assert.rejects(flow.save(), /正在原子保存/)
  assert.equal((await commit).updated, true)
  await superseded
  assert.equal(flow.saving, false)
  assert.equal(flow.messageKey, 'savedUpdated')
  assert.deepEqual(notifications, [saved.account.accountId, saved.account.accountId])

  // Unloading detaches the cache hook and removes every route, but cannot undo a write.
  await flow.start()
  assert.equal((await receive('B')).ok, true)
  const finalCommit = flow.save()
  assert.equal(server.routes.size, 10)
  assert.equal(server.listeners.length, 1)
  disposeRoutes()
  assert.equal(server.routes.size, 0, 'disposal removes every route')
  assert.equal(server.listeners.length, 0, 'disposal removes the callback listener')
  assert.equal(flow.live, false)
  assert.equal(flow.pending, undefined)
  assert.equal((await finalCommit).count, 2)
  assert.equal(flow.saving, false)
  assert.equal(notifications.length, 2)
  await assert.rejects(flow.start(), /停用/)
  console.log('PASS: API routes registered with the right admission, callback answered from the request waterfall,')
  console.log('      foreign authority and other paths fall through, foreign Origin refused, link + trace contract,')
  console.log('      wrong-token and replay callbacks refused, callback stages without writing, confirm writes once,')
  console.log('      late callbacks isolated, expiry clears pending, save is exclusive and independent of cache refresh,')
  console.log('      flow ends, non-loopback peers refused, PNA preflight answered.')
  console.log('Synthetic credentials, intercepted network and a temporary directory only.')
} finally {
  globalThis.fetch = realFetch
  const cleanup = resolve(folder)
  if (dirname(cleanup) !== resolve(tmpdir()) || !cleanup.split(/[\\/]/).at(-1).startsWith('dsh-trae-auth-route-'))
    throw new Error('Test cleanup path mismatch')
  await rm(cleanup, { recursive: true, force: true })
}
