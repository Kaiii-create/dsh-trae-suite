/**
 * Trae CN usage, credits and daily check-in.
 *
 * All read-only except `claimCheckin`, which is the ONE deliberate mutation in
 * this file and only runs manually or by explicit opt-in. The endpoints are the
 * verified CN ones:
 *
 *   POST /trae/api/v2/pay/web_user_ent_usage      credits snapshot (balances, packs)
 *   POST /trae/api/v2/ug/checkin_credits/status   today's check-in state
 *   POST /trae/api/v2/ug/checkin_credits/claim    claim today's reward
 *
 * The check-in claim needs `x-device-id`: without it the upstream answers a
 * business code (9004) instead of a result, and `did_checked_in` is answered
 * per DEVICE, so omitting the header makes an already-claimed device look
 * identical to a fresh one.
 */
import { buildHeaders, resolveIdentity } from './identity.js'

const AUTH_HOST = 'https://api.trae.cn'
const PAY_BASE = AUTH_HOST
const USER_AGENT = 'Mozilla/5.0'

/** A missing value is different from an explicit zero balance. */
const num = (value) => {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return undefined
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** Seconds-or-milliseconds epoch to milliseconds. */
const toMs = (value) => {
  const parsed = num(value)
  if (parsed === undefined || parsed <= 0) return 0
  return parsed < 1e11 ? parsed * 1000 : parsed
}

/** The token-carrying headers the CN pay endpoints accept. */
function authHeaders(credential) {
  return {
    Authorization: `Cloud-IDE-JWT ${credential.accessToken}`,
    'Content-Type': 'application/json',
    'User-Agent': USER_AGENT,
    Origin: 'https://www.trae.cn',
    Referer: 'https://www.trae.cn/',
  }
}

/** POST one JSON document; a non-2xx status is an error with its code. */
async function post(path, body, credential, { extraHeaders = {}, fetchImpl = fetch, signal } = {}) {
  const response = await fetchImpl(`${PAY_BASE}${path}`, {
    method: 'POST',
    redirect: 'error',
    headers: { ...authHeaders(credential), ...extraHeaders },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
  })
  if (!response.ok) {
    const error = new Error(`Trae usage endpoint ${path} returned HTTP ${response.status}`)
    error.status = response.status
    throw error
  }
  const payload = await response.json()
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Trae 账号信息应答无效。')
  if (!path.endsWith('/claim') && payload.code != null && Number(payload.code) !== 0) throw new Error('Trae 未返回可用的账号信息。')
  return payload
}

/**
 * Parse one credits snapshot.
 *
 * The shape is upstream-owned and nested: `usage_summary` for the totals, then
 * `user_entitlement_pack_list[]`, each with its own quota/usage fields under
 * `entitlement_base_info`. Every read is defensive — a renamed nested field must
 * degrade one row rather than fail the whole snapshot.
 */
export function parseUsageSnapshot(payload) {
  const summaryRaw = payload?.usage_summary
  const summary = {
    totalAmount: num(summaryRaw?.total_amount),
    consumedAmount: num(summaryRaw?.consumed_amount),
    consumptionRatio: num(summaryRaw?.consumption_ratio) ?? 0,
  }
  const trial = payload?.trial_status
  const packs = []
  const rawPacks = Array.isArray(payload?.user_entitlement_pack_list) ? payload.user_entitlement_pack_list : []
  for (const pack of rawPacks) {
    if (pack === null || typeof pack !== 'object') continue
    const base = pack.entitlement_base_info
    const quota = base?.quota
    const usage = pack.usage
    const packageQuota = base?.product_extra?.package_extra?.quota
    const creditsLimit = num(packageQuota?.credits_limit) ?? num(quota?.credits_limit)
    const consumedCredits = num(usage?.credits_amount)
    const availableEndpoint = base?.available_endpoint == null ? undefined : num(base.available_endpoint)
    packs.push({
      displayDesc: typeof pack.display_desc === 'string' ? pack.display_desc : '',
      entitlementId: typeof base?.entitlement_id === 'string' ? base.entitlement_id : '',
      endTimeMs: toMs(base?.end_time),
      currency: num(base?.currency) ?? 0,
      ...(availableEndpoint === undefined ? {} : { availableEndpoint }),
      ...(creditsLimit === undefined ? {} : { creditsLimit }),
      ...(consumedCredits === undefined ? {} : { consumedCredits }),
    })
  }
  return {
    isCreditsBilling: payload?.is_credits_billing === true,
    isDollarUsageBilling: payload?.is_dollar_usage_billing === true,
    isPayFreshman: payload?.is_pay_freshman === true,
    inTrial: trial?.is_in_trial === true,
    trialEndTimeMs: num(trial?.trial_end_time) ?? 0,
    summary,
    packs,
  }
}

/**
 * Project a snapshot onto what the settings page shows.
 *
 * The split between "Work" and "general" credits comes from each pack's own
 * `available_endpoint` (a pack is either the Work pool or the general one), and
 * the expiring buckets are cumulative and nested: the 7-day bucket includes the
 * 24-hour one. That nesting is why the earliest expiry comes from the widest
 * non-empty bucket — reading the narrow one would miss credit that lapses
 * tomorrow.
 */
export function toCredits(snapshot, nowMs = Date.now()) {
  let workAvailable = 0
  let generalAvailable = 0
  const expiry = {}
  for (const pack of snapshot.packs ?? []) {
    if (pack.endTimeMs > 0 && pack.endTimeMs <= nowMs) continue
    const remaining = Math.max(0, (pack.creditsLimit ?? 0) - (pack.consumedCredits ?? 0))
    if (pack.availableEndpoint === 1) {
      workAvailable += remaining
      continue
    }
    // Only general credits (endpoint 0, or older packs without a tag) fund chat.
    if (pack.availableEndpoint != null && pack.availableEndpoint !== 0) continue
    generalAvailable += remaining
    if (!(pack.endTimeMs > nowMs) || !remaining) continue
    for (const days of [1, 3, 7]) {
      if (pack.endTimeMs - nowMs > days * 86_400_000) continue
      const bucket = expiry[`within${days}d`] ??= { total: 0, earliestExpiresAtMs: pack.endTimeMs }
      bucket.total += remaining
      bucket.earliestExpiresAtMs = Math.min(bucket.earliestExpiresAtMs, pack.endTimeMs)
    }
  }
  const { totalAmount, consumedAmount } = snapshot.summary ?? {}
  const total = Number.isFinite(totalAmount) && Number.isFinite(consumedAmount)
    ? Math.max(0, totalAmount - consumedAmount)
    : generalAvailable + workAvailable
  return { total, generalAvailable, workAvailable, expiry }
}

/** Read one account's credits snapshot. */
export async function readUsage(credential, options = {}) {
  const payload = await post('/trae/api/v2/pay/web_user_ent_usage', { require_usage: true }, credential, options)
  if (!Array.isArray(payload.user_entitlement_pack_list) && num(payload.usage_summary?.total_amount) === undefined)
    throw new Error('Trae 未返回积分信息。')
  return parseUsageSnapshot(payload)
}

/**
 * Today's check-in state for one account.
 *
 * Read-only. Carries the device header when one is resolvable, because
 * `did_checked_in` is per device and omitting the header erases the distinction
 * between "this account claimed" and "this machine already used its allowance".
 */
export async function readCheckin(credential, options = {}) {
  const identity = options.identity ?? (await resolveIdentity()).identity
  const deviceId = identity?.deviceId
  const extraHeaders = typeof deviceId === 'string' && deviceId !== '' ? { 'x-device-id': deviceId } : {}
  const payload = await post('/trae/api/v2/ug/checkin_credits/status', {}, credential, { ...options, extraHeaders })
  if (typeof payload.checked_in !== 'boolean' && payload.enable !== false) throw new Error('Trae 未返回签到状态。')
  const extraCredits = num(payload?.extra_credits)
  return {
    checkedIn: payload?.checked_in === true,
    credits: num(payload?.credits) ?? 0,
    enabled: payload?.enable !== false,
    didCheckedIn: payload?.did_checked_in === true,
    ...(extraCredits === undefined || extraCredits <= 0 ? {} : { extraCredits }),
  }
}

/**
 * Claim today's reward for one account.
 *
 * A business refusal arrives as HTTP 200 with a non-zero `code` (most often
 * `9004` when the request carries no device id), so it is reported as
 * `claimed: false` rather than thrown: "the upstream refused this" and "the
 * request never arrived" are different facts.
 */
export async function claimCheckin(credential, options = {}) {
  const identity = options.identity ?? (await resolveIdentity()).identity
  const deviceId = identity?.deviceId
  const extraHeaders = typeof deviceId === 'string' && deviceId !== '' ? { 'x-device-id': deviceId } : {}
  const payload = await post('/trae/api/v2/ug/checkin_credits/claim', {}, credential, { ...options, extraHeaders })
  const code = num(payload.code ?? payload.Code)
  if (code === undefined) throw new Error('无法确认签到结果，请刷新状态。')
  return {
    claimed: code === 0,
    code,
  }
}

export { buildHeaders }
