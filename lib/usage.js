/**
 * Trae CN usage, credits and daily check-in.
 *
 * All read-only except `claimCheckin`, which is the ONE deliberate mutation in
 * this file and only runs when the user presses the button. The endpoints are the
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

/** A non-finite or negative number becomes `undefined`; everything else is kept. */
const num = (value) => {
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
    headers: { ...authHeaders(credential), ...extraHeaders },
    body: JSON.stringify(body),
    ...(signal === undefined ? {} : { signal }),
    signal: signal ?? AbortSignal.timeout(30_000),
  })
  if (!response.ok) {
    const error = new Error(`Trae usage endpoint ${path} returned HTTP ${response.status}`)
    error.status = response.status
    throw error
  }
  return response.json()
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
    totalAmount: num(summaryRaw?.total_amount) ?? 0,
    consumedAmount: num(summaryRaw?.consumed_amount) ?? 0,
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
    const availableEndpoint = num(base?.available_endpoint)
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
  const buckets = new Map()
  for (const pack of snapshot.packs ?? []) {
    const remaining = Math.max(0, (pack.creditsLimit ?? 0) - (pack.consumedCredits ?? 0))
    if (pack.availableEndpoint === undefined) generalAvailable += remaining
    else if (pack.availableEndpoint === 1) generalAvailable += remaining
    else workAvailable += remaining
    if (pack.endTimeMs > 0 && remaining > 0) {
      const days = Math.ceil((pack.endTimeMs - nowMs) / 86_400_000)
      const tier = days <= 1 ? 'within1d' : days <= 3 ? 'within3d' : days <= 7 ? 'within7d' : 'later'
      const current = buckets.get(tier) ?? { total: 0, earliestExpiresAtMs: pack.endTimeMs }
      current.total += remaining
      current.earliestExpiresAtMs = Math.min(current.earliestExpiresAtMs, pack.endTimeMs)
      buckets.set(tier, current)
    }
  }
  // Nested: the 7-day bucket is what "spend what lapses first" reads, so it is
  // cumulative by construction over every pack ending within 7 days.
  const within = (days) => {
    let total = 0
    let earliest
    for (const tier of ['within1d', 'within3d', 'within7d', 'later']) {
      if (tier === 'later') continue
      const limit = tier === 'within1d' ? 1 : tier === 'within3d' ? 3 : 7
      if (limit > days) continue
      const bucket = buckets.get(tier)
      if (bucket === undefined) continue
      total += bucket.total
      earliest = earliest === undefined ? bucket.earliestExpiresAtMs : Math.min(earliest, bucket.earliestExpiresAtMs)
    }
    return earliest === undefined ? undefined : { total, earliestExpiresAtMs: earliest }
  }
  return {
    total: generalAvailable + workAvailable,
    generalAvailable,
    workAvailable,
    expiry: {
      ...(within(1) === undefined ? {} : { within1d: within(1) }),
      ...(within(3) === undefined ? {} : { within3d: within(3) }),
      ...(within(7) === undefined ? {} : { within7d: within(7) }),
    },
  }
}

/** Read one account's credits snapshot. */
export async function readUsage(credential, options = {}) {
  const payload = await post('/trae/api/v2/pay/web_user_ent_usage', { require_usage: true }, credential, options)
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
  const code = num(payload?.code) ?? 0
  return {
    claimed: code === 0,
    code,
    message: typeof payload?.message === 'string' ? payload.message.slice(0, 200) : '',
  }
}

export { buildHeaders }
