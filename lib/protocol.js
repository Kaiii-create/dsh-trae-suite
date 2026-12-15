/**
 * The Trae authorization protocol: turning the official callback into one
 * validated CN credential.
 *
 * Free of Cordis and of the webserver so `scripts/self-test.mjs` can drive it
 * with a fake fetcher. Nothing here logs, returns or formats a token.
 */
import { cleanName, fail, object, parseObject, timeMs, AUTH_HOST } from './vault.js'

/** Public OAuth client id used by the Trae desktop/CLI sign-in flow. */
export const CLIENT_ID = 'ono9krqynydwx5'
/** Refuse to parse anything larger than this from an official response. */
const MAX_BYTES = 128 * 1024
/** A credential this close to expiry is not worth saving. */
const MIN_REMAINING_MS = 30_000

/** The claims payload of a Trae JWT, refusing anything that is not one. */
export function tokenClaims(token) {
  if (typeof token !== 'string' || token.length > 24_000 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token))
    fail('未收到有效的三段式登录 JWT。')
  return parseObject(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'), 'JWT')
}

/** One read of an official endpoint, reduced to a safe failure on any surprise. */
async function requestJson(url, options, fetcher) {
  let response
  try {
    response = await fetcher(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(20_000) })
  } catch {
    fail('连接 Trae 官方认证接口失败，请检查网络后重试；未输出请求内容。')
  }
  const text = await response.text()
  if (Buffer.byteLength(text) > MAX_BYTES) fail('官方接口响应过大，已停止处理。')
  let body
  try {
    body = JSON.parse(text)
  } catch {
    fail(`官方接口没有返回 JSON（HTTP ${response.status}）。`)
  }
  if (!object(body)) fail('官方接口返回了无法识别的结构。')
  const code = body.code ?? body.Code
  if (!response.ok || (code !== undefined && String(code) !== '0')) {
    const safeCode = /^\d{1,8}$/.test(String(code)) ? `，业务码 ${code}` : ''
    fail(`官方认证未通过（HTTP ${response.status}${safeCode}）；未保存账号。`)
  }
  return body
}

/**
 * Read-only proof that the credential is real, before anything is written.
 *
 * The same contract the sibling plugin verifies against: one POST to the CN
 * usage endpoint. No chat generation, no check-in, no quota spent. A response
 * shape this build does not recognise is a refusal, not a pass — saving a
 * credential nothing can confirm is how an unusable account reaches the pool.
 */
export async function verifyCredential(credential, fetcher = fetch) {
  const body = await requestJson(
    `${AUTH_HOST}/trae/api/v2/pay/web_user_ent_usage`,
    {
      method: 'POST',
      headers: {
        Authorization: `Cloud-IDE-JWT ${credential.accessToken}`,
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0',
        Origin: 'https://www.trae.cn',
        Referer: 'https://www.trae.cn/',
      },
      body: JSON.stringify({ require_usage: true }),
    },
    fetcher,
  )
  if (String(body.code ?? body.Code) !== '0' && !object(body.usage_summary) && !Array.isArray(body.user_entitlement_pack_list))
    fail('官方账号查询的返回结构无法确认认证成功，已停止写入。')
}

/**
 * Turn the official callback's query into one validated CN credential.
 *
 * Every check here exists because skipping it stores something unusable:
 * a foreign region bills the wrong gateway, a mismatched client id cannot
 * refresh, a missing refresh token dies within the hour, an id that disagrees
 * with the token would file the account under the wrong key, and an expired
 * token is not worth a write. Enterprise (`scope=saas` / a billing
 * `account.tenant_id`) is refused because this bundle only writes personal
 * accounts; the sibling bills a tenant on a different channel.
 */
export async function credentialFromCallback(query, fetcher = fetch) {
  if (query.has('error')) fail('官网没有完成授权，请返回本页重新开始。')
  const jwt = parseObject(query.get('userJwt'), '授权凭据')
  let info = parseObject(query.get('userInfo'), '账号信息')
  const region = info.UserRegion ?? info.userRegion ?? info.Region ?? info.region ?? query.get('userRegion') ?? query.get('region')
  const regionName = object(region) ? region.region : region
  if (regionName && !['cn', 'china'].includes(String(regionName).toLowerCase())) fail('本插件仅用于 Trae 国内版个人账号，已拒绝其他区域。')
  // The callback Host is descriptive metadata and may be an official alias.
  // Ignore it: every exchange, verification and stored host uses AUTH_HOST.
  const clientId = jwt.ClientID || jwt.clientId || query.get('clientId') || query.get('clientID') || CLIENT_ID
  if (clientId !== CLIENT_ID) fail('授权客户端不匹配，已停止，避免保存无法续期的凭据。')
  let accessToken = jwt.Token || jwt.token || ''
  let refreshToken = jwt.RefreshToken || jwt.refreshToken || query.get('refreshToken') || ''
  let refreshExpiry = timeMs(jwt.RefreshExpireAt || jwt.refreshExpireAt || query.get('refreshExpireAt'))
  let exchangedUserId = ''
  if (!accessToken && !refreshToken && (query.has('authCodeInfo') || query.has('code'))) fail('官网返回了授权码流程，本版暂不支持；账号文件未修改。')
  if (typeof refreshToken !== 'string' || !refreshToken || refreshToken.length > 8192 || /[\r\n]/.test(refreshToken))
    fail('回调中没有可用的 Refresh Token；未保存仅能短期使用的凭据。')
  // Only a NEW browser session is exchanged, and only when the callback has no
  // JWT. Stored accounts are never refreshed by this flow.
  if (!accessToken) {
    const payload = await requestJson(
      `${AUTH_HOST}/cloudide/api/v3/trae/oauth/ExchangeToken`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ClientID: CLIENT_ID,
          ClientSecret: '-',
          RefreshToken: refreshToken,
          UserID: String(info.UserID || info.userId || query.get('userId') || ''),
        }),
      },
      fetcher,
    )
    const result = payload.Result ?? payload.result
    if (!object(result)) fail('官网未返回可识别的令牌兑换结果。')
    accessToken = result.Token || result.token || ''
    refreshToken = result.RefreshToken || result.refreshToken || refreshToken
    refreshExpiry = timeMs(result.RefreshExpireAt || result.refreshExpireAt) || refreshExpiry
    exchangedUserId = String(result.UserID ?? result.userId ?? '')
    const exchangeInfo = result.UserInfo ?? result.userInfo
    if (exchangeInfo)
      info = { ...parseObject(typeof exchangeInfo === 'string' ? exchangeInfo : JSON.stringify(exchangeInfo), '兑换账号信息'), ...info }
  }
  if (typeof refreshToken !== 'string' || !refreshToken || refreshToken.length > 8192 || /[\r\n]/.test(refreshToken))
    fail('官方兑换结果缺少可用的刷新令牌。')
  const claims = tokenClaims(accessToken)
  // Desktop/ExchangeToken JWTs use data.id; CLI JWTs can use data.user_id.
  // source_id identifies the login source, NOT the account; never use it as a UID.
  const claimIds = [claims.data?.id, claims.data?.user_id, claims.user_id]
    .filter((value) => value !== undefined && value !== null && value !== '')
    .map(String)
  const claimId = claimIds[0] || ''
  if (!claimId) fail('Token 内没有可识别的账号 ID；未写入。此提示不代表你登录了错误账号。')
  const infoId = String(info.UserID ?? info.userId ?? info.userID ?? query.get('userId') ?? '')
  if ([...claimIds, infoId, exchangedUserId].some((id) => id && id !== claimId)) fail('Token 与回传账号身份不一致；已停止保存。')
  const expiresAtMs = timeMs(claims.exp)
  if (expiresAtMs <= Date.now() + MIN_REMAINING_MS) fail('官网返回的访问令牌已过期或即将到期，请重新授权。')
  if (refreshExpiry && refreshExpiry <= Date.now()) fail('官网返回的刷新令牌已经到期，请重新授权。')
  // OAuth UserInfo.TenantID (like JWT data.tenant_id) can name the shared
  // authentication platform even for personal users; it is NOT a billing tenant.
  // Enterprise evidence used by the sibling plugin is scope=saas /
  // account.tenant_id, so only those two refuse.
  const scopes = [query.get('scope'), info.Scope, info.scope].map((value) => String(value ?? '').trim().toLowerCase())
  if (scopes.includes('saas') || String(info.account?.tenant_id ?? '').trim()) fail('本插件目前只写入个人账号，不处理企业租户。')
  const credential = {
    accessToken,
    refreshToken,
    userId: claimId,
    accountName: cleanName(info.ScreenName || info.screenName || info.username || claimId),
    host: AUTH_HOST,
    userRegion: 'CN',
    expiresAtMs,
    ...(refreshExpiry ? { refreshExpiresAtMs: refreshExpiry } : {}),
    edition: 'cn',
    source: 'dsh',
  }
  await verifyCredential(credential, fetcher)
  return credential
}

/** The official authorization page, with this machine and this flow's trace. */
export function authorizationUrl(callback, device, trace) {
  const query = new URLSearchParams({
    login_version: '1',
    auth_from: 'solo',
    login_channel: 'native_ide',
    plugin_version: '2.3.24254',
    auth_type: 'local',
    client_id: CLIENT_ID,
    redirect: '0',
    login_trace_id: trace,
    auth_callback_url: callback,
    machine_id: device.machineId,
    device_id: device.deviceId,
    x_device_id: device.deviceId,
    x_machine_id: device.machineId,
    x_device_brand: 'Windows PC',
    x_device_type: 'windows',
    x_os_version: 'Windows',
    x_env: '',
    x_app_version: '3.3.65',
    x_app_type: 'stable',
    hide_saas_login: 'true',
  })
  return `https://www.trae.cn/authorization?${query}`
}
