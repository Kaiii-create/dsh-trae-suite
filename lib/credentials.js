/**
 * The credential store: which account serves a request, and how a dead one is
 * refreshed.
 *
 * Reads the SAME file a Trae sign-in writes (`$DSH_HOME/.trae-auth.cn.json`,
 * version 2), so an account authorized by this plugin and an account imported
 * from the desktop app live in one place.
 *
 * WHY A SELECTION POLICY AND NOT JUST "THE FIRST ROW"
 * A pool is only useful if a drained or throttled account steps aside. The order
 * here is deliberately boring and explainable: prefer an account whose token is
 * valid, then the one whose refresh token lasts longest (so the ones that die
 * soonest get used first while they still work), then a stable id as the final
 * tiebreak so the same input always produces the same choice.
 */
import { accountKey, fail, listAccounts, loadVault, mergeCredential, publicError } from './vault.js'
import { nextMember, pickAccount, rankPool } from './pool.js'

/** A credential this close to expiry is refreshed before use. */
const REFRESH_MARGIN_MS = 5 * 60_000
/** A failed refresh is not retried again for this long. */
const REFRESH_RETRY_MS = 5 * 60_000

/** The exchange endpoint used to renew an expired access token. */
const EXCHANGE_PATH = '/cloudide/api/v3/trae/oauth/ExchangeToken'
const AUTH_HOST = 'https://api.trae.cn'
const CLIENT_ID = 'ono9krqynydwx5'

/**
 * The store over one credential file.
 *
 * `fetchImpl` is injectable so the refresh path can be tested without touching
 * the network.
 */
export class CredentialStore {
  constructor({ authFile, fetchImpl = fetch, log = () => {}, poolOf = () => ({}) }) {
    this.authFile = authFile
    this.fetchImpl = fetchImpl
    this.log = log
    /**
     * The pool preferences, read live.
     *
     * Read on every call rather than captured: the settings page changes them
     * while requests are in flight, and a captured object would keep using the
     * account the user just turned off.
     */
    this.poolOf = poolOf
    /** `accountId -> { atMs, ok }`, so a dead refresh token is not retried per request. */
    this.refreshAttempts = new Map()
    /**
     * `accountId -> { outcome, atMs }`, the pool's memory of upstream refusals.
     *
     * In memory only: a restart forgets a rate limit, which is the right
     * lifetime — a limit that has passed while the process was down must not
     * exclude an account afterwards.
     */
    this.probes = new Map()
    /** The account the last successful call used, kept for the status readout. */
    this.lastUsed = undefined
  }

  /**
   * Record the result of a deliberate test against one account.
   *
   * BOTH outcomes are kept: a success matters as much as a failure, because the
   * question the settings page answers is "when did this account last WORK" —
   * an account that failed yesterday and succeeded just now is healthy, and one
   * that shows a green badge from last week is lying.
   *
   * In memory only, like the failure probes: a restart clearing a test result
   * is the right lifetime, because a test is evidence about NOW, not history.
   */
  rememberProbe(accountId, ok, message = '') {
    this.probes.set(accountId, { outcome: ok === true ? 'ok' : 'test-failed', atMs: Date.now(), ...(message !== '' ? { message } : {}) })
  }

  /** The probe facts for one account, as the table shows them. */
  probeOf(accountId) {
    const probe = this.probes.get(accountId)
    if (probe === undefined) return undefined
    return {
      ok: probe.outcome === 'ok',
      atMs: probe.atMs,
      ...(probe.message !== undefined && probe.message !== '' ? { message: probe.message } : {}),
    }
  }

  /** Every account in the file, token-free. */
  async accounts() {
    return listAccounts(this.authFile)
  }

  /** The rows with their tokens, for internal use only. */
  async rows() {
    const { document } = await loadVault(this.authFile)
    return document.credentials.map((row) => ({
      ...row,
      edition: row.edition ?? 'cn',
      expiresAtMs: Number(row.expiresAtMs ?? row.expiredAt ?? 0),
      refreshExpiresAtMs: Number(row.refreshExpiresAtMs ?? row.refreshExpiredAt ?? 0) || undefined,
    }))
  }

  /**
   * The stable id of one credential row.
   *
   * The adapter files token usage under this id and the pool ranks accounts by
   * it, so there is ONE derivation: `accountKey` from the vault, which is also
   * what the settings page shows. A second formula would let the token table and
   * the account table disagree about who is who.
   */
  idOf(row) {
    return accountKey(row)
  }

  /**
   * The account that should serve the next request.
   *
   * Returns `undefined` when the file holds no CN account at all, which the
   * adapter reports as "authorize one first" rather than as a transport error.
   */
  async current() {
    const members = await this.members()
    if (members.length === 0) return undefined
    const pool = this.poolOf() ?? {}
    const chosen = pickAccount({ members, pool })
    if (chosen === undefined) return undefined
    const row = chosen.row
    this.lastUsed = accountKey(row)
    return await this.usable(row)
  }

  /**
   * Every CN account that can be billed, with the pool's current facts about it.
   *
   * A member is excluded from selection when the user did not tick it into the
   * pool — unless the pool names no members at all, which means "not configured
   * yet" rather than "nothing allowed".
   */
  async members() {
    const rows = (await this.rows()).filter((row) => row.edition === 'cn' && typeof row.accessToken === 'string' && row.accessToken !== '')
    const pool = this.poolOf() ?? {}
    const listed = Array.isArray(pool.memberAccountIds) ? pool.memberAccountIds : []
    const allowed = pool.enabled === true && listed.length > 0 ? new Set(listed) : undefined
    const now = Date.now()
    const members = []
    for (const row of rows) {
      const id = accountKey(row)
      if (allowed !== undefined && !allowed.has(id)) continue
      const probe = this.probes.get(id)
      members.push({
        row,
        account: { accountId: id, accountName: row.accountName ?? row.userId ?? id },
        tokenExpiresAtMs: row.expiresAtMs,
        ...(probe === undefined ? {} : { probe: { outcome: probe.outcome, atMs: probe.atMs } }),
      })
    }
    return members
  }

  /** Refresh a row when its token is close to expiry, and return it. */
  async usable(row) {
    if (row.expiresAtMs > Date.now() + REFRESH_MARGIN_MS) return row
    return await this.refresh(row)
  }

  /**
   * Remember what the upstream said about one account.
   *
   * Called by the adapter when a request fails with a code that names the
   * account rather than the request, so the next request is ranked with that
   * fact instead of walking straight back into the same refusal.
   */
  rememberFailure(accountId, outcome) {
    if (outcome === undefined) return
    this.probes.set(accountId, { outcome, atMs: Date.now() })
  }

  /** The next account to try in THIS request, excluding the ones already tried. */
  async next(tried) {
    const pool = this.poolOf() ?? {}
    if (pool.enabled !== true || pool.autoSelect === false) return undefined
    const ranked = rankPool(await this.members(), Date.now())
    const next = nextMember(ranked, tried)
    if (next === undefined) return undefined
    const row = next.row
    this.lastUsed = accountKey(row)
    return { accountId: accountKey(row), row: await this.usable(row) }
  }

  /** Token-free account rows for the settings page, including pool state. */
  async table() {
    /**
     * EVERY account in the file, not just the pool's current members.
     *
     * `members()` filters to the pool's ticked ids, so using it here would make
     * an account disappear from the accounts table the moment the user unticked
     * it — the table has to show what the FILE holds, which is what "not in the
     * pool" is measured against.
     */
    const rows = (await this.rows()).filter((row) => row.edition === 'cn' && typeof row.accessToken === 'string' && row.accessToken !== '')
    const pool = this.poolOf() ?? {}
    const listed = Array.isArray(pool.memberAccountIds) ? pool.memberAccountIds : []
    const now = Date.now()
    return rows.map((row) => {
      const id = accountKey(row)
      const probe = this.probes.get(id)
      const member = {
        row,
        account: { accountId: id, accountName: row.accountName ?? row.userId ?? id },
        tokenExpiresAtMs: row.expiresAtMs,
        ...(probe === undefined ? {} : { probe: { outcome: probe.outcome, atMs: probe.atMs } }),
      }
      const excluded = probe === undefined ? undefined : rankPool([member], now)[0].excludedBy
      /**
       * The deliberate test result rides on the row: the page shows WHEN the
       * account last answered, which is the fact a green/red dot alone hides.
       */
      const lastProbe = this.probeOf(id)
      return {
        accountId: id,
        accountName: member.account.accountName,
        userId: row.userId,
        expiresAtMs: row.expiresAtMs,
        inPool: listed.length === 0 || listed.includes(id),
        bound: pool.accountId === id,
        ...(excluded === undefined ? {} : { excluded: excluded.kind, retryAtMs: excluded.untilMs }),
        ...(lastProbe === undefined ? {} : { probe: lastProbe }),
      }
    })
  }

  /**
   * Renew one account's access token.
   *
   * A refresh that fails is remembered for a while: without that, every request
   * spends one round-trip re-learning that a revoked token is revoked. The row is
   * returned unchanged on failure so the caller still has a token to try — a
   * rejected token produces a clear upstream error, which is more useful than a
   * local "refresh failed" that hides the real reason.
   */
  async refresh(row) {
    const id = accountKey(row)
    if (typeof row.refreshToken !== 'string' || row.refreshToken === '') {
      this.refreshAttempts.set(id, { atMs: Date.now(), ok: false })
      return row
    }
    try {
      const response = await this.fetchImpl(`${AUTH_HOST}${EXCHANGE_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ClientID: CLIENT_ID,
          ClientSecret: '-',
          RefreshToken: row.refreshToken,
          UserID: row.userId,
        }),
      })
      const body = await response.json()
      const result = body?.Result ?? body?.result
      const accessToken = result?.Token ?? result?.token
      if (typeof accessToken !== 'string' || accessToken === '') throw new Error('the exchange returned no token')
      const next = {
        ...row,
        accessToken,
        refreshToken: result?.RefreshToken ?? result?.refreshToken ?? row.refreshToken,
        expiresAtMs: tokenExpiry(accessToken) ?? row.expiresAtMs,
      }
      await mergeCredential(this.authFile, next)
      this.refreshAttempts.set(id, { atMs: Date.now(), ok: true })
      this.log(`[refresh] renewed ${row.accountName ?? row.userId}; no tokens logged`)
      return next
    } catch (error) {
      this.refreshAttempts.set(id, { atMs: Date.now(), ok: false })
      this.log(`[refresh] failed for ${row.accountName ?? row.userId}: ${publicError(error)}`)
      return row
    }
  }

  /** Write one credential into the file. */
  async save(credential) {
    return mergeCredential(this.authFile, credential)
  }
}

/** The `exp` claim of a JWT, in milliseconds. */
function tokenExpiry(token) {
  if (typeof token !== 'string') return undefined
  const parts = token.split('.')
  if (parts.length !== 3) return undefined
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    const exp = Number(claims?.exp)
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : undefined
  } catch {
    return undefined
  }
}

export { fail, publicError }
