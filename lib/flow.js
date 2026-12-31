/**
 * The authorization flow and the HTTP routes that drive it.
 *
 * Kept out of `index.js` for one concrete reason: the Cordis entry point must
 * export a Schemastery `Config` so the Loader can validate the row, and that
 * import makes the module impossible to load from a bare Node process. Splitting
 * the flow here lets `scripts/route-test.mjs` drive the REAL routes against a
 * fake webserver, instead of testing a re-implementation of them.
 */
import { randomUUID } from 'node:crypto'
import { accountSummary, fail, listAccounts, loadVault, mergeCredential, publicError } from './vault.js'
import { authorizationUrl, credentialFromCallback } from './protocol.js'

/** Origins allowed to deliver a callback to the loopback route. */
const OFFICIAL_ORIGINS = new Set(['https://www.trae.cn', 'https://trae.cn'])
/** How long one generated link stays usable. */
const SESSION_MS = 10 * 60_000
/** Refuse to read anything larger than this from a request body. */
const MAX_BYTES = 128 * 1024

/** Route prefix owned by this bundle. Nothing else may register under it. */
export const ROUTE_BASE = '/plugins/dsh-trae-suite'
/**
 * The one callback path, fixed at the root.
 *
 * The official authorization page matches the WHOLE `auth_callback_url`
 * against `http://127.0.0.1:<port>/authorize` and shows 「网络错误，请刷新页面
 * 重试。」 before the login is even attempted when it does not. A per-flow token
 * in the path is therefore impossible, and the trace is the per-flow secret.
 */
export const ROUTE_CALLBACK = '/authorize'
export const ROUTE_STATUS = `${ROUTE_BASE}/status`
export const ROUTE_START = `${ROUTE_BASE}/start`
export const ROUTE_CANCEL = `${ROUTE_BASE}/cancel`
export const ROUTE_SAVE = `${ROUTE_BASE}/save`
export const ROUTE_REFRESH = `${ROUTE_BASE}/refresh-models`
export const ROUTE_SETTINGS = `${ROUTE_BASE}/settings`
export const ROUTE_USAGE = `${ROUTE_BASE}/usage`
export const ROUTE_CHECKIN = `${ROUTE_BASE}/checkin`
export const ROUTE_MODELS = `${ROUTE_BASE}/models`
export const ROUTE_POOL = `${ROUTE_BASE}/pool`
export const ROUTE_FLAGS = `${ROUTE_BASE}/flags`
/** The single POST surface for every settings change (action-discriminated). */
export const ROUTE_SETTINGS_ACTION = `${ROUTE_BASE}/settings/action`
/** Compact live credits + account pool snapshot for the composer bar and popover. */
export const ROUTE_COMPOSER = `${ROUTE_BASE}/composer`

//#region flow state
/**
 * The one in-flight authorization, plus what the page needs to show it.
 *
 * Kept in memory only. A flow that outlives the process is worthless anyway —
 * its trace died with it — and persisting a pending
 * credential to disk would put a token somewhere nothing asked it to be.
 */
export class AuthFlow {
  constructor({ authFile, device, origin, fetcher = fetch, log = () => {} }) {
    this.authFile = authFile
    this.device = device
    this.origin = origin
    this.fetcher = fetcher
    this.log = log
    this.session = undefined
    this.pending = undefined
    this.saving = false
    this.disposed = false
    this.generation = 0
    /**
     * A stable code for the current `message`, so the page can show the line in
     * the reader's language instead of relaying this Host's Chinese.
     *
     * `message` stays authoritative and is what an unknown code falls back to;
     * a failure raised by the official endpoint has no code because its text is
     * the only thing that explains it.
     */
    this.messageKey = 'ready'
    this.message = '准备就绪。点击「生成授权链接」，在官网登录目标账号。'
    this.lastSaved = undefined
    /** Whether the root callback route is actually mounted; see `registerRoutes`. */
    this.callbackMounted = true
  }

  /** Whether a link is live and still inside its window. */
  get live() {
    return this.session !== undefined && Date.now() <= this.session.deadline
  }

  /**
   * Whether a link was generated and has since expired.
   *
   * A separate answer from `live === false`, which is also true before anything
   * was ever started: an expired flow has to tell the user to generate again,
   * and leaving the spent URL on screen invites them to keep trying it.
   */
  get expired() {
    return this.session !== undefined && Date.now() > this.session.deadline
  }

  /** Set the message and its code together, so the two cannot disagree. */
  setMessage(key, text, params) {
    this.messageKey = key
    this.message = text
    this.messageParams = params
  }

  /**
   * The exact callback URL the official page will accept.
   *
   * Host and scheme are pinned rather than inherited: the page compares the
   * whole string, so whatever name DSH bound its listener under must not leak
   * into the link. `undefined` means the route is not mounted or the origin is
   * unreadable; `start` turns that into a sentence instead of a broken link.
   */
  callbackUrl() {
    if (!this.callbackMounted) return undefined
    try {
      const url = new URL(this.origin)
      url.protocol = 'http:'
      url.hostname = '127.0.0.1'
      url.pathname = ROUTE_CALLBACK
      url.search = ''
      url.hash = ''
      return url.toString()
    } catch {
      return undefined
    }
  }

  /**
   * Start a flow and return its URL.
   *
   * The callback path is fixed, so the per-flow secret is the trace: the
   * official page echoes it back, and `receive` refuses anything else. A stale
   * link from an earlier attempt therefore cannot deliver into this one.
   */
  async start() {
    if (this.disposed) fail('插件已停用。')
    if (this.saving) fail('正在原子保存，请稍候。')
    // Cancel, save, unload or a newer start can supersede both awaits.
    const generation = ++this.generation
    await loadVault(this.authFile) // Refuse an unparseable vault before sign-in.
    const device = await this.device
    if (generation !== this.generation) fail('本次授权已失效，请查看当前授权状态。')
    const callback = this.callbackUrl()
    if (callback === undefined) {
      fail(
        !this.callbackMounted
          ? '当前 DSH 版本没有开放 HTTP 请求水瀑（webserver/request），授权回调无法挂载；请升级 DSH 或改用导入账号。'
          : '无法读取 DSH 的本机回调地址，授权未发起；请重新加载插件后重试。',
      )
    }
    const trace = randomUUID()
    this.session = { trace, deadline: Date.now() + SESSION_MS, processing: false }
    this.pending = undefined
    this.setMessage('waiting', '等待官网回调。请确认官网展示的是目标账号；换账号可用另一个浏览器配置或无痕窗口，勿操作桌面端退出。')
    return { url: authorizationUrl(callback, device, trace), deadline: this.session.deadline, expiresInMs: SESSION_MS }
  }

  /** Drop the flow and anything it was holding. */
  cancel(note = '已取消本次授权；未写入账号文件。') {
    if (this.saving && !this.disposed) fail('正在原子保存，请稍候。')
    this.generation++
    this.session = undefined
    this.pending = undefined
    this.setMessage('cancelled', note)
  }

  /** Detach from the Host without interrupting an in-flight atomic write. */
  dispose() {
    this.disposed = true
    this.onSaved = undefined
    this.cancel('插件已停用。')
  }

  /**
   * Receive one callback.
   *
   * Returns a result the route turns into a plain page, because this response is
   * what the browser tab shows after the official site redirects it here.
   *
   * The credential is only STAGED, and a separate press of "确认并保存" — on the
   * authenticated settings page, which the callback never reaches — is what
   * actually writes. That split is what stops a cross-site request from
   * planting an account in the vault.
   */
  async receive(query) {
    const session = this.session
    if (!this.live) return { ok: false, reason: '没有进行中的授权或授权已超时；请从设置页重新开始。' }
    if (session.processing || this.pending) return { ok: false, reason: '已有回调正在处理；请回设置页查看。' }
    /**
     * With no token left in the path, an exact trace match IS the admission, so
     * a missing trace is refused rather than waved through. The official page
     * echoes it under `loginTraceID`; the snake-case name and `state` are the
     * other shapes of the same value and are accepted for them.
     */
    const trace = query.get('loginTraceID') ?? query.get('login_trace_id') ?? query.get('state')
    if (trace !== session.trace) return { ok: false, reason: '回调与当前授权不匹配；请从设置页重新生成授权链接。' }
    session.processing = true
    this.setMessage('verifying', '收到回调，正在向 Trae 官方接口做只读验证；尚未写入文件。')
    let credential
    let reason
    try {
      credential = await credentialFromCallback(query, this.fetcher)
    } catch (error) {
      reason = publicError(error)
    }
    // A late failure must not unlock a newer callback or replace its message.
    if (this.session !== session || !this.live) return { ok: false, reason: '授权已取消或已超时；未保存回调。' }
    session.processing = false
    if (reason !== undefined) {
      this.setMessage(undefined, reason)
      this.log('[received] rejected; no tokens logged')
      return { ok: false, reason }
    }
    this.pending = credential
    this.setMessage('pending', '已收到并验证新登录。请核对账号，然后点击「确认并保存」。')
    this.log('[received] credential verified; not written; no tokens logged')
    return { ok: true }
  }

  /** Write the staged credential into the vault. */
  async save() {
    if (this.saving) fail('正在原子保存，请稍候。')
    if (!this.pending || !this.live) fail('没有可保存的已验证授权，请重新开始。')
    this.generation++
    this.saving = true
    try {
      const saved = await mergeCredential(this.authFile, this.pending)
      if (this.disposed) return saved
      this.pending = undefined
      this.session = undefined
      this.lastSaved = saved
      this.setMessage(
        saved.updated ? 'savedUpdated' : 'savedAdded',
        `已${saved.updated ? '更新' : '添加'}账号 ${saved.account.accountName}，同一文件现有 ${saved.count} 条账号记录。`,
        { name: saved.account.accountName, count: saved.count },
      )
      try {
        await this.onSaved?.(saved)
      } catch {
        this.log('[saved] cache refresh failed; no tokens logged')
      }
      this.log(`[saved] ${saved.updated ? 'updated' : 'added'}; accountCount=${saved.count}; no tokens logged`)
      return saved
    } finally {
      this.saving = false
    }
  }

  /** The token-free snapshot the page polls. */
  async snapshot() {
    let accounts = []
    let vaultError
    try {
      accounts = await listAccounts(this.authFile)
    } catch (error) {
      vaultError = publicError(error)
    }
    const expired = this.expired
    const live = this.session !== undefined && !expired
    if (expired) {
      this.pending = undefined
      this.setMessage('expired', '授权链接已过期，请重新开始。')
    }
    return {
      authFile: this.authFile,
      /**
       * `messageKey` lets the page translate the line; `message` is the Host's own
       * wording and the fallback for a failure that carries no code.
       */
      messageKey: vaultError === undefined ? this.messageKey : 'vaultError',
      message: vaultError ?? this.message,
      messageParams: this.messageParams ?? null,
      live,
      expired,
      saving: this.saving,
      deadline: live ? this.session.deadline : null,
      accounts,
      pending: this.pending ? accountSummary(this.pending) : null,
      lastSaved: this.lastSaved ? { ...this.lastSaved } : null,
      /** How many models the provider currently advertises. */
      models: typeof this.rosterSummary === 'function' ? this.rosterSummary().count : 0,
    }
  }
}
//#endregion

//#region http
/** JSON with the headers a credential-adjacent endpoint must always carry. */
function sendJson(res, status, body, extra = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    ...extra,
  })
  res.end(JSON.stringify(body))
}

/**
 * A plain page for the browser tab the official site redirected.
 *
 * This tab is NOT the DSH app: the Trae website opened it, so it has no theme
 * tokens and no locale service. It follows the system colour scheme instead,
 * because a user on a dark desktop otherwise gets a full-brightness white flash
 * in the middle of the flow.
 */
function sendPage(res, status, text, extra = {}) {
  const title = status < 400 ? '回调已处理' : '回调未完成'
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    ...extra,
  })
  res.end(
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="color-scheme" content="light dark">' +
      '<title>Trae 授权回调</title>' +
      '<style>' +
      'body{font:16px/1.65 system-ui,sans-serif;color:#222;background:#f5f5f3;margin:0}' +
      'main{max-width:560px;margin:15vh auto;padding:32px;background:#fff}' +
      'h1{font-size:22px;margin:0 0 10px}p{margin:0}' +
      '@media (prefers-color-scheme:dark){body{background:#161618;color:#e8e8ea}main{background:#232324}}' +
      '</style>' +
      `<main><h1>${title}</h1><p>${text}</p></main></html>`,
  )
}

/** Whether a request came from this machine. */
export function isLoopbackPeer(req) {
  const address = req.socket?.remoteAddress
  return address === undefined || address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/**
 * Whether a URL authority names this machine.
 *
 * The callback answers ahead of route admission, so nothing else has checked
 * which name the browser asked for. A redirect the official page issued always
 * targets `127.0.0.1:<port>`; anything else is not the address this flow
 * published and is handed back to the Host untouched.
 */
export function isLoopbackAuthority(hostname) {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]'
}

/**
 * Parse a bare `host[:port]` authority under the given scheme.
 * @param {string} entry - configured authority text.
 * @param {'http:' | 'https:'} scheme - scheme whose default port to strip.
 * @returns {URL | undefined} the parsed authority, or undefined when unparsable.
 */
function parseAuthority(entry, scheme) {
  try {
    return new URL(`${scheme}//${entry}`)
  } catch {
    return undefined
  }
}

/**
 * Canonical `host[:port]` form of a configured authority, or undefined when the
 * entry is not a bare authority. Mirrors DSH's `trustedHosts` validation: a
 * path, credentials, whitespace, or non-canonical spelling must never widen the
 * grant to another host.
 * @param {string} entry - configured authority text.
 * @param {URL | undefined} parsed - `entry` parsed under a scheme.
 * @returns {string | undefined} canonical authority text.
 */
function canonicalAuthority(entry, parsed) {
  if (parsed === undefined) return undefined
  const other = parseAuthority(entry, parsed.protocol === 'http:' ? 'https:' : 'http:')
  if (other === undefined) return undefined
  const port = parsed.port !== '' ? parsed.port : other.port
  return port === '' ? parsed.hostname : `${parsed.hostname}:${port}`
}

/**
 * Whether an Origin names an authority this deployment declares as trusted.
 *
 * DSH's `--trusted-host` entries are bare `host[:port]` authorities. They carry
 * no scheme because a TLS-terminating reverse proxy serves the public HTTPS
 * origin while DSH itself listens on HTTP; the port therefore compares per the
 * origin's scheme. A port-less entry matches the host on any port, an explicit
 * port matches only that one, the same contract DSH's own Host fence applies.
 * @param {URL} url - the parsed browser Origin.
 * @param {readonly unknown[]} trustedHosts - DSH's configured trusted authorities.
 * @returns {boolean} true when the Origin's authority is declared trusted.
 */
function trustedOriginAllowed(url, trustedHosts) {
  if (!Array.isArray(trustedHosts)) return false
  const originPort = url.port || (url.protocol === 'https:' ? '443' : '80')
  for (const entry of trustedHosts) {
    if (typeof entry !== 'string' || entry === '') continue
    const parsed = parseAuthority(entry, url.protocol)
    const canonical = canonicalAuthority(entry, parsed)
    if (canonical === undefined || canonical !== entry.toLowerCase()) continue
    if (parsed.hostname !== url.hostname) continue
    const entryPort = canonical === parsed.hostname ? '' : canonical.slice(parsed.hostname.length + 1)
    if (entryPort === '' || entryPort === originPort) return true
  }
  return false
}

/**
 * Whether an Origin header may talk to an API route.
 *
 * The settings page sends its own origin, so an exact match against the DSH
 * origin is the normal case. A missing Origin is allowed because same-origin
 * GETs and non-browser callers omit it; a PRESENT but foreign Origin is refused,
 * which is what stops another site from driving the save with the user's
 * cookies.
 *
 * The comparison deliberately does NOT trust the request's own `Host` header.
 * A browser lets a page set neither `Origin` nor `Host`, but any non-browser
 * client sets both freely, so `Host: attacker.example` beside
 * `Origin: https://attacker.example` would otherwise agree with itself and pass
 * — and a rebinding page under its own domain would pass the same way. The
 * authority a request is judged against is therefore the one DSH bound, plus
 * loopback, plus the authorities the operator explicitly declared with
 * `--trusted-host`, and nothing the request itself claims.
 * @param {object} req - incoming request carrying `headers.origin`.
 * @param {string} origin - the DSH listener's own origin.
 * @param {readonly string[]} [trustedHosts] - DSH's declared trusted authorities.
 * @returns {boolean} true when the request may drive an API route.
 */
export function originAllowed(req, origin, trustedHosts = []) {
  const raw = req.headers.origin
  if (raw === undefined) return true
  try {
    const url = new URL(raw)
    if (url.origin !== raw || !['http:', 'https:'].includes(url.protocol)) return false
    if (trustedOriginAllowed(url, trustedHosts)) return true
    const bound = new URL(origin || `http${req.socket?.encrypted ? 's' : ''}://127.0.0.1:${req.socket?.localPort}`)
    if (url.protocol !== bound.protocol || url.port !== bound.port) return false
    return url.hostname === bound.hostname || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  } catch {
    return false
  }
}

/**
 * The CORS headers an official-site callback needs.
 *
 * `Access-Control-Allow-Private-Network` is what lets Chrome's Private Network
 * Access preflight reach a loopback address from a public page; without it the
 * browser blocks the request before it is ever sent. Only the two official
 * origins get any of this.
 */
function callbackCors(req) {
  const raw = req.headers.origin
  if (raw === undefined || !OFFICIAL_ORIGINS.has(String(raw))) return {}
  return {
    'Access-Control-Allow-Origin': String(raw),
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Private-Network': 'true',
    Vary: 'Origin',
  }
}

/** Read a bounded JSON body; a missing body is an empty object. */
async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BYTES) fail('请求体过大。')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * Register every route this bundle owns.
 *
 * The callback is NOT a registered route. The browser arrives from
 * `https://www.trae.cn`, a cross-site navigation carrying a foreign `Origin`
 * and no DSH session, and the Host refuses exactly that: route admission judges
 * the request's own `Host` and `Origin` before it ever looks at a route, so even
 * `auth: 'anonymous'` never runs for the official site — the tab shows the
 * website's 「网络错误，请刷新页面重试。」 instead. The Host's own OAuth callbacks
 * answer from the `webserver/request` waterfall for the same reason, which is
 * where this one lives: before route selection, for the published address and
 * the exact `/authorize` path only, and `next()` for everything else.
 *
 * What admits a callback is therefore the trace below plus the loopback peer
 * and authority checks — not the Host's session. Every API route keeps the
 * ordinary `required` session and the same loopback and Origin checks.
 */
export function registerRoutes(webCtx, flow, originOf, trustedHostsOf = () => []) {
  const disposers = []
  const callbackHandler = async (req, res) => {
    const cors = callbackCors(req)
    if (!isLoopbackPeer(req)) {
      sendPage(res, 403, '仅允许本机回环访问。')
      return
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...cors, 'Cache-Control': 'no-store' })
      res.end()
      return
    }
    if (req.method !== 'GET') {
      sendPage(res, 405, '回调仅支持 GET。')
      return
    }
    const query = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams
    const result = await flow.receive(query)
    sendPage(
      res,
      result.ok ? 200 : 409,
      result.ok
        ? '回调已处理。请回到 DSH 的「设置 → Trae 授权」页面查看验证结果；只有显示验证成功并由你确认后才会保存账号。此标签页可以关闭。'
        : `${result.reason}请回到 DSH 的「设置 → Trae 授权」页面重试。`,
      cors,
    )
  }
  if (typeof webCtx.on !== 'function') {
    flow.callbackMounted = false
    flow.log('[routes] this Host exposes no webserver/request waterfall; authorization is unavailable')
  } else {
    disposers.push(
      webCtx.on('webserver/request', async (req, res, next) => {
        let received
        try {
          received = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
        } catch {
          await next?.()
          return
        }
        // `req.url` may be absolute-form; parsing against the Host header keeps
        // the authority the browser actually asked for.
        if (received.pathname !== ROUTE_CALLBACK || !isLoopbackAuthority(received.hostname)) {
          await next?.()
          return
        }
        if (req.socket?.destroyed || res.destroyed || res.writableEnded) return
        try {
          await callbackHandler(req, res)
        } catch (error) {
          flow.log(`[routes] callback failed: ${publicError(error)}`)
          if (res.headersSent) {
            res.destroy?.()
            return
          }
          sendPage(res, 500, '回调处理失败。请回到 DSH 的「设置 → Trae 授权」页面重试。')
        }
      }) ?? (() => {}),
    )
    flow.callbackMounted = true
  }

  /** One guard for every API route. */
  const api = (handler) => async (req, res) => {
    if (!isLoopbackPeer(req)) {
      sendJson(res, 403, { error: '仅允许本机回环访问。' })
      return
    }
    if (!originAllowed(req, originOf(), trustedHostsOf())) {
      sendJson(res, 403, { error: '来源不被允许。' })
      return
    }
    try {
      await handler(req, res)
    } catch (error) {
      sendJson(res, 400, { error: publicError(error) })
    }
  }

  const route = (path, handler) => {
    disposers.push(webCtx.webServer.register({ kind: 'exact', path, handler: api(handler) }))
  }

  route(ROUTE_STATUS, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: '仅支持 GET。' })
    sendJson(res, 200, await flow.snapshot())
  })

  route(ROUTE_START, async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: '仅支持 POST。' })
    await readJsonBody(req)
    sendJson(res, 200, await flow.start())
  })

  route(ROUTE_CANCEL, async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: '仅支持 POST。' })
    await readJsonBody(req)
    flow.cancel()
    sendJson(res, 200, { ok: true })
  })

  route(ROUTE_SAVE, async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: '仅支持 POST。' })
    await readJsonBody(req)
    sendJson(res, 200, { ok: true, ...(await flow.save()) })
  })

  /**
   * Re-read the model directory.
   *
   * A POST because it costs twelve upstream round-trips and must not be repeated
   * by a browser prefetch. It returns the count so the page can say what
   * happened instead of leaving a spinner to guess.
   */
  route(ROUTE_REFRESH, async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: '仅支持 POST。' })
    await readJsonBody(req)
    if (typeof flow.refreshRoster !== 'function') return sendJson(res, 503, { error: '模型目录刷新不可用。' })
    const result = await flow.refreshRoster()
    if (result.error !== undefined) return sendJson(res, 400, { error: `刷新模型目录失败：${result.error}` })
    sendJson(res, 200, { ok: true, models: result.models, failures: result.failures ?? [] })
  })

  /**
   * Everything the settings page shows beyond the authorization state.
   *
   * One document composed by the Host: the catalog with each row's offered
   * state, the pool table, the two opt-in flags. The page renders it; it does
   * not stitch three reads together and risk showing a stale half.
   */
  route(ROUTE_SETTINGS, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: '仅支持 GET。' })
    if (typeof flow.settingsSnapshot !== 'function') return sendJson(res, 503, { error: '设置面不可用。' })
    sendJson(res, 200, await flow.settingsSnapshot())
  })

  /**
   * Make settings changes: model selection, pool policy, flags.
   *
   * One POST surface with an `action` discriminator, so the page sends a named
   * intent rather than a patch object: an unknown field must not silently become
   * a stored preference.
   */
  route(ROUTE_SETTINGS_ACTION, async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: '仅支持 POST。' })
    const body = await readJsonBody(req)
    if (typeof flow.settingsAction !== 'function') return sendJson(res, 503, { error: '设置面不可用。' })
    const result = await flow.settingsAction(body)
    if (result?.ok === false) return sendJson(res, 400, { error: result.error ?? '操作失败。' })
    sendJson(res, 200, result ?? { ok: true })
  })

  /** Per-account usage and check-in state. Read-only. */
  route(ROUTE_USAGE, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: '仅支持 GET。' })
    if (typeof flow.usageSnapshot !== 'function') return sendJson(res, 503, { error: '用量查询不可用。' })
    sendJson(res, 200, await flow.usageSnapshot())
  })

  /** Compact credits readout for the composer bar and quick-switch popover. */
  route(ROUTE_COMPOSER, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: '仅支持 GET。' })
    if (typeof flow.composerSnapshot !== 'function') return sendJson(res, 503, { error: '积分状态不可用。' })
    const query = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams
    const force = query.get('force') === '1' || query.get('force') === 'true'
    sendJson(res, 200, await flow.composerSnapshot(force))
  })

  /**
   * Claim one account's daily check-in.
   *
   * The only state-changing usage call, and it is a POST that names the exact
   * account: claiming is per account and per device, and a batch endpoint would
   * hide which one succeeded.
   */
  route(ROUTE_CHECKIN, async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: '仅支持 POST。' })
    const body = await readJsonBody(req)
    if (typeof body.accountId !== 'string' || body.accountId === '') return sendJson(res, 400, { error: '需要 accountId。' })
    if (typeof flow.checkinAction !== 'function') return sendJson(res, 503, { error: '签到不可用。' })
    const result = await flow.checkinAction(body.accountId)
    if (result?.ok === false) return sendJson(res, 400, { error: result.error ?? '签到失败。' })
    sendJson(res, 200, result)
  })

  return () => {
    flow.dispose()
    for (const dispose of disposers.splice(0).reverse()) {
      try {
        dispose()
      } catch {}
    }
  }
}
//#endregion

/** Every API route path this bundle owns, for tests and diagnostics. */
export const ROUTE_PATHS = [ROUTE_STATUS, ROUTE_START, ROUTE_CANCEL, ROUTE_SAVE]
