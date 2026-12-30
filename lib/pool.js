/**
 * The account pool: which account serves a request, and what happens when one
 * cannot.
 *
 * WHY THIS EXISTS
 * A machine can hold several Trae accounts. Without a pool the plugin uses one
 * and the others sit idle — and when the chosen one is throttled or drained, the
 * request simply fails while a healthy account is right there.
 *
 * WHAT IT IS NOT
 * It does not switch "because another one looks better". Switching accounts
 * changes who is billed, so that is the user's explicit choice (`pool.enabled`).
 * When the pool is off, the bound account serves and a failure stays a failure.
 *
 * THE ORDER, and why each step is there:
 *   1. a usable account ahead of an excluded one (a dead token cannot serve),
 *   2. credit that lapses sooner first (spend what will expire before it does),
 *   3. then the larger lapsing balance,
 *   4. then total credits,
 *   5. then the later token expiry,
 *   6. then the account id, so the same input always yields the same order.
 *
 * Everything is total: an account with no credit data ranks as 0 and is never
 * dropped, because "we could not read its balance" must not silently remove it.
 */

/** How long a rate-limited account is skipped before it may be tried again. */
const RATE_LIMIT_COOLDOWN_MS = 60_000
/** How long a 5xx / transport failure is remembered. */
const TRANSIENT_COOLDOWN_MS = 15_000

/**
 * Why an account may not serve right now, or `undefined` when it may.
 *
 * `credential-rejected` has NO cooldown on purpose: the token itself is not
 * accepted, so waiting cannot help — the user has to re-authorize it. Treating
 * it as a temporary problem would keep retrying a dead credential instead of
 * saying so.
 */
export function exclusionOf(probe, nowMs = Date.now(), modelId) {
  if (probe === undefined) return undefined
  // Only explicit 4011 limits are model-scoped; 3004 and quota failures may
  // apply to the whole account. Persisted legacy rate-limit records stay global.
  if (probe.outcome === 'rate-limited' && probe.modelId !== undefined && probe.modelId !== modelId) return undefined
  if (probe.outcome === 'credential-rejected') return { kind: 'credential-rejected', untilMs: 0 }
  if (probe.outcome === 'rate-limited' || probe.outcome === 'quota-exhausted') {
    const until = (probe.atMs ?? 0) + RATE_LIMIT_COOLDOWN_MS
    return until > nowMs ? { kind: probe.outcome, untilMs: until } : undefined
  }
  if (probe.outcome === 'upstream-error') {
    const until = (probe.atMs ?? 0) + TRANSIENT_COOLDOWN_MS
    return until > nowMs ? { kind: 'upstream-error', untilMs: until } : undefined
  }
  return undefined
}

/**
 * Rank the members.
 *
 * `members` rows carry `{ account, credits?, tokenExpiresAtMs?, probe? }`.
 * Returns the same rows in serving order, each with `excludedBy` when it cannot
 * serve now.
 */
export function rankPool(members, nowMs = Date.now(), modelId) {
  const rows = members.map((member) => {
    const excludedBy = exclusionOf(member.probe, nowMs, modelId)
    const expiry = member.credits?.expiry?.within7d
    const nearest = expiry?.earliestExpiresAtMs ?? member.credits?.nearestExpiryMs ?? Infinity
    const expiring = nearest > nowMs ? (expiry?.total ?? member.credits?.expiringSoon ?? 0) : 0
    return {
      ...(member.row === undefined ? {} : { row: member.row }),
      account: member.account,
      credits: member.credits,
      tokenExpiresAtMs: member.tokenExpiresAtMs ?? 0,
      ...(excludedBy === undefined ? {} : { excludedBy }),
      _usable: excludedBy === undefined,
      _atRisk: expiring > 0,
      _expiringAmount: expiring,
      _expiring: nearest,
      _total: member.credits?.generalAvailable ?? 0,
    }
  })
  rows.sort((left, right) => {
    if (left._usable !== right._usable) return left._usable ? -1 : 1
    if (left._atRisk !== right._atRisk) return left._atRisk ? -1 : 1
    if (left._atRisk && right._atRisk && left._expiring !== right._expiring) return left._expiring - right._expiring
    if (left._expiringAmount !== right._expiringAmount) return right._expiringAmount - left._expiringAmount
    if (left._total !== right._total) return right._total - left._total
    if (left.tokenExpiresAtMs !== right.tokenExpiresAtMs) return right.tokenExpiresAtMs - left.tokenExpiresAtMs
    return String(left.account.accountId).localeCompare(String(right.account.accountId))
  })
  return rows.map((row) => ({
    ...(row.row === undefined ? {} : { row: row.row }),
    account: row.account,
    credits: row.credits,
    ...(row.excludedBy === undefined ? {} : { excludedBy: row.excludedBy }),
  }))
}

/**
 * The account that should serve the next request.
 *
 * A missing pin is not the same as an invalid pin. Never silently charge a
 * different account, or fall through to an excluded member of an auto pool.
 */
export function pickAccount({ members, pool, nowMs = Date.now(), modelId }) {
  if (pool?.enabled !== true || pool.autoSelect === false) {
    return pool?.accountId ? members.find((member) => member.account.accountId === pool.accountId) : members[0]
  }
  return rankPool(members, nowMs, modelId).find((row) => row.excludedBy === undefined)
}

/**
 * The next member to try after `tried` failed.
 *
 * `tried` is a set of account ids already attempted for THIS request, so one
 * request never loops: each attempt costs a round-trip before the user sees a
 * byte, and a roster where every member is down must fail with a reason rather
 * than tour every account.
 */
export function nextMember(ranked, tried, nowMs = Date.now()) {
  for (const row of ranked) {
    if (row.excludedBy !== undefined) continue
    if (tried.has(row.account.accountId)) continue
    return row
  }
  return undefined
}

/**
 * The outcome name for a failure, which is what the pool remembers.
 *
 * Derived from the Trae code rather than from the HTTP status: `4008` is an
 * exhausted quota and `4011` a rate limit, and both arrive as HTTP 200 inside the
 * stream. The distinction is what makes the next request skip the right account
 * for the right length of time.
 */
export function outcomeOfCode(code) {
  if (code === 4011 || code === 3004) return 'rate-limited'
  if (code === 4008 || code === 1005) return 'quota-exhausted'
  if (code === 1001) return 'credential-rejected'
  return undefined
}
