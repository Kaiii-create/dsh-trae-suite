#!/usr/bin/env node
/**
 * End-to-end test of the Host half: it drives the REAL `apply()` against a fake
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

const callbackQuery = (uid) =>
  new URLSearchParams({
    scope: 'solo',
    login_trace_id: TRACE,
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

/** A fake Cordis context that records effects and injects the fake services. */
function fakeContext(services) {
  const effects = []
  return {
    logger: { info() {} },
    effect(fn, label) {
      effects.push(label)
      const dispose = fn()
      return () => dispose?.()
    },
    inject(names, callback) {
      assert.deepEqual(names, ['webServer'])
      callback(services)
    },
    effects,
  }
}

/** A fake webserver that keeps every registered route addressable. */
function fakeWebServer() {
  const routes = new Map()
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

/** Invoke one registered route and return its recorded response. */
async function invoke(server, path, request) {
  const route = server.match(path)
  assert.ok(route, `no route matches ${path}`)
  const response = fakeResponse()
  await route.handler(request, response)
  return response.record
}

let server
try {
  // `flow.js` rather than `index.js`: the Cordis entry point imports the
  // Schemastery Config schema, which only resolves inside the profile. The flow
  // and its routes are the behaviour under test, and they are dependency-free.
  const { AuthFlow, registerRoutes } = await import('../lib/flow.js')
  server = fakeWebServer()
  const flow = new AuthFlow({
    authFile: vault,
    device: Promise.resolve({ machineId: 'test-machine', deviceId: 'test-device' }),
    origin: 'http://127.0.0.1:65015',
  })
  const disposeRoutes = registerRoutes(server, flow, () => 'http://127.0.0.1:65015')

  // 1. Every route this bundle owns is registered, and only the callback is anonymous.
  const paths = [...server.routes.keys()].sort()
  assert.deepEqual(paths, [
    '/plugins/dsh-trae-suite/authorize',
    '/plugins/dsh-trae-suite/cancel',
    '/plugins/dsh-trae-suite/checkin',
    '/plugins/dsh-trae-suite/refresh-models',
    '/plugins/dsh-trae-suite/save',
    '/plugins/dsh-trae-suite/settings',
    '/plugins/dsh-trae-suite/settings/action',
    '/plugins/dsh-trae-suite/start',
    '/plugins/dsh-trae-suite/status',
    '/plugins/dsh-trae-suite/usage',
  ])
  assert.equal(server.routes.get('/plugins/dsh-trae-suite/authorize').auth, 'anonymous')
  for (const path of paths.filter((item) => item !== '/plugins/dsh-trae-suite/authorize'))
    assert.equal(server.routes.get(path).auth, undefined, `${path} keeps the required session`)

  // 2. Status on a machine with no vault yet reports an empty list, not an error.
  let result = await invoke(server, '/plugins/dsh-trae-suite/status', fakeRequest({ url: '/plugins/dsh-trae-suite/status' }))
  assert.equal(result.status, 200)
  let body = JSON.parse(result.body)
  assert.deepEqual(body.accounts, [])
  assert.equal(body.live, false)
  assert.equal(body.authFile, resolve(vault))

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
  assert.match(callbackUrl.pathname, /^\/plugins\/dsh-trae-suite\/authorize\/[0-9a-f]{32}$/)

  // 5. Status now reports a live flow.
  body = JSON.parse((await invoke(server, '/plugins/dsh-trae-suite/status', fakeRequest({ url: '/plugins/dsh-trae-suite/status' }))).body)
  assert.equal(body.live, true)

  // 6. A callback for a DIFFERENT flow token is refused and stages nothing.
  result = await invoke(
    server,
    '/plugins/dsh-trae-suite/authorize/deadbeef',
    fakeRequest({ url: `/plugins/dsh-trae-suite/authorize/deadbeef?${callbackQuery('X')}` }),
  )
  assert.equal(result.status, 409)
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
    fakeRequest({ url: `${callbackUrl.pathname}?${callbackQuery('A')}`, headers: { origin: 'https://www.trae.cn' } }),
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

  // 14b. An expired flow reports `expired` AND stops claiming it is waiting.
  //      Regression: `live` went false but the message still said "waiting", so the
  //      page showed a grey dot above a sentence promising a callback.
  {
    const { AuthFlow } = await import('../lib/flow.js')
    const shortFlow = new AuthFlow({
      authFile: vault,
      device: Promise.resolve({ machineId: 'm', deviceId: 'd' }),
      origin: 'http://127.0.0.1:65015',
    })
    await shortFlow.start()
    assert.equal(shortFlow.live, true)
    assert.equal(shortFlow.expired, false)
    // Age the deadline instead of waiting ten minutes.
    shortFlow.session.deadline = Date.now() - 1
    assert.equal(shortFlow.live, false)
    assert.equal(shortFlow.expired, true)
    const stale = await shortFlow.snapshot()
    assert.equal(stale.live, false)
    assert.equal(stale.expired, true)
    assert.equal(stale.deadline, null, 'an expired flow reports no deadline to count down')
    // A callback into the expired flow is refused, so a stale link cannot deliver.
    const late = await shortFlow.receive(shortFlow.session.token, callbackQuery('Z'))
    assert.equal(late.ok, false)
  }

  // 14c. Every snapshot carries a message code the page can translate.
  {
    const { AuthFlow } = await import('../lib/flow.js')
    const coded = new AuthFlow({
      authFile: vault,
      device: Promise.resolve({ machineId: 'm', deviceId: 'd' }),
      origin: 'http://127.0.0.1:65015',
    })
    assert.equal((await coded.snapshot()).messageKey, 'ready')
    await coded.start()
    assert.equal((await coded.snapshot()).messageKey, 'waiting')
    coded.cancel()
    assert.equal((await coded.snapshot()).messageKey, 'cancelled')
  }

  // 15. Unloading the plugin removes every route it registered.
  assert.equal(server.routes.size, 10)
  disposeRoutes()
  assert.equal(server.routes.size, 0, 'disposal removes every route')
  console.log('PASS: routes registered with the right admission, foreign Origin refused, link + trace contract,')
  console.log('      wrong-token and replay callbacks refused, callback stages without writing, confirm writes once,')
  console.log('      flow ends, non-loopback peers refused, PNA preflight answered.')
  console.log('Synthetic credentials, intercepted network and a temporary directory only.')
} finally {
  globalThis.fetch = realFetch
  const cleanup = resolve(folder)
  if (dirname(cleanup) !== resolve(tmpdir()) || !cleanup.split(/[\\/]/).at(-1).startsWith('dsh-trae-auth-route-'))
    throw new Error('Test cleanup path mismatch')
  await rm(cleanup, { recursive: true, force: true })
}
