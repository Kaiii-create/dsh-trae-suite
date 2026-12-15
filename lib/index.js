/**
 * Trae CN in-app authorization — Cordis entry point.
 *
 * WHAT THIS DOES
 * `dsh-connect-trae` can only *import* a credential: it mirrors whatever the
 * Trae desktop app happens to be signed in to. Trae has ONE sign-in slot, so
 * authorizing a second account means signing the first one out — which is the
 * exact complaint this bundle exists to remove.
 *
 * This bundle owns the missing half: a browser authorization flow, run from a
 * settings page inside DSH, that ends by merging ONE new credential into the
 * same file `dsh-connect-trae` reads (`$DSH_HOME/.trae-auth.cn.json`, version 2,
 * `credentials: [...]`). The desktop app is never touched, no existing account
 * is refreshed, and no account is removed.
 *
 * The flow, the routes and their admission rules live in `./flow.js`; the
 * official protocol in `./protocol.js`; the credential file in `./vault.js`.
 *
 * WHAT IS DELIBERATELY NOT STORED OR LOGGED
 * Access tokens, refresh tokens and the authorization URL never reach the
 * session log, the DSH settings store, or any console line this plugin writes.
 * The URL is handed to the browser exactly once, through the API response, and
 * the browser keeps it in memory only.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { AuthFlow, registerRoutes } from './flow.js'
import { resolveAuthFile } from './vault.js'
import { CredentialStore } from './credentials.js'
import { createAdapter } from './adapter.js'
import { readRoster } from './directory.js'
import { buildHeaders, resolveIdentity } from './identity.js'
import { CN_CHAT_HOST, CHAT_PATH } from './directory.js'
import { buildRequestBody, decodeFrame, FrameSplitter } from './protocol-solo.js'
import { prefsPathOf, readPrefs, updatePrefs } from './prefs.js'
import { catalogForPage, selectModels } from './catalog.js'
import { outcomeOfCode } from './pool.js'
import { claimCheckin, readCheckin, readUsage, toCredits } from './usage.js'
import { ImageError, cooldownAfter, extensionOf, generateImage } from './image.js'
import { StatsStore, statsPathOf, statsTable } from './stats.js'

export const name = 'dsh-trae-suite'

/**
 * Configuration.
 *
 * Every field here is a user preference that must survive an upgrade, which is
 * why it lives in the plugin's own config (the user's patch layer) and not in a
 * private file: the Loader validates it, the Config panel shows it, and an update
 * to this plugin replaces none of it.
 *
 * - `authFile` — for a machine whose layout differs from the default.
 * - `enabledModelIds` — which models the picker offers. An EMPTY list means
 *   "none chosen yet", and the adapter offers a small common set instead of all
 *   ninety: a picker that opens with 90 rows is the problem this field exists to
 *   fix, and a first run must not start there.
 * - `pool` — how competing accounts are used. Off by default, because switching
 *   accounts changes who is billed.
 * - `autoCheckin`, `drawImageEnabled` — the two things that spend or change
 *   account state, each opt-in.
 *
 * WHY THIS IS HAND-BUILT RATHER THAN `z.object(...)`
 * Two requirements pull in opposite directions:
 *
 *  - The Loader validates with `Config['~standard'].validate(config)`, synchronously,
 *    reading `value` or `issues` — that is the whole contract it enforces.
 *  - DSH's Config inspector additionally requires the *native* Schemastery brand
 *    (`Symbol.for('schemastery')`, a string `type`, and an object `meta`) before it
 *    will show an editable panel; anything else is reported as `unsupported`.
 *
 * Importing Schemastery would satisfy both, but a locally linked bundle cannot
 * resolve a peer dependency from its own directory, and a failed import here
 * stops the fiber before `apply` runs — trading a cosmetic panel for a dead
 * plugin. So the object below carries the Standard Schema contract AND the
 * Schemastery brand, built from plain objects.
 */
const configSchema = {
  // The native brand the Config inspector looks for, so the row is editable.
  [Symbol.for('schemastery')]: true,
  type: 'object',
  meta: { description: 'Trae CN authorization, models, account pool, check-in and image generation.' },
  /** Schemastery's own call shape, in case a caller uses it directly. */
  validateAll(value) {
    const result = configSchema['~standard'].validate(value)
    if (result.issues !== undefined) throw new Error(result.issues.map((issue) => issue.message).join('; '))
    return result.value
  },
  '~standard': {
    version: 1,
    vendor: 'dsh-trae-suite',
    /** Normalize and reject only what cannot be understood. */
    validate(input) {
      const raw = input === undefined || input === null ? {} : input
      if (typeof raw !== 'object' || Array.isArray(raw))
        return { issues: [{ message: 'config must be an object', path: [] }] }

      const known = new Set([
        'authFile',
        'enabledModelIds',
        'pool',
        'autoCheckin',
        'drawImageEnabled',
        'showPoints',
      ])
      // An unknown key is a typo the user cannot otherwise see, so it is reported
      // rather than silently dropped.
      const unknown = Object.keys(raw).filter((key) => !known.has(key))
      if (unknown.length > 0) return { issues: unknown.map((key) => ({ message: `unknown config key: ${key}`, path: [key] })) }

      const issues = []
      const value = {}

      if (raw.authFile !== undefined && typeof raw.authFile !== 'string')
        issues.push({ message: 'authFile must be a string', path: ['authFile'] })
      else value.authFile = raw.authFile ?? ''

      if (raw.enabledModelIds !== undefined) {
        if (!Array.isArray(raw.enabledModelIds) || raw.enabledModelIds.some((id) => typeof id !== 'string'))
          issues.push({ message: 'enabledModelIds must be an array of strings', path: ['enabledModelIds'] })
        else value.enabledModelIds = [...new Set(raw.enabledModelIds)]
      } else value.enabledModelIds = []

      if (raw.pool !== undefined) {
        const pool = raw.pool
        if (pool === null || typeof pool !== 'object' || Array.isArray(pool)) {
          issues.push({ message: 'pool must be an object', path: ['pool'] })
        } else {
          if (pool.enabled !== undefined && typeof pool.enabled !== 'boolean')
            issues.push({ message: 'pool.enabled must be a boolean', path: ['pool', 'enabled'] })
          if (pool.autoSelect !== undefined && typeof pool.autoSelect !== 'boolean')
            issues.push({ message: 'pool.autoSelect must be a boolean', path: ['pool', 'autoSelect'] })
          if (pool.memberAccountIds !== undefined && (!Array.isArray(pool.memberAccountIds) || pool.memberAccountIds.some((id) => typeof id !== 'string')))
            issues.push({ message: 'pool.memberAccountIds must be an array of account ids', path: ['pool', 'memberAccountIds'] })
          if (pool.accountId !== undefined && typeof pool.accountId !== 'string')
            issues.push({ message: 'pool.accountId must be a string', path: ['pool', 'accountId'] })
          value.pool = {
            enabled: pool.enabled === true,
            autoSelect: pool.autoSelect !== false,
            memberAccountIds: Array.isArray(pool.memberAccountIds) ? [...new Set(pool.memberAccountIds)] : [],
            ...(typeof pool.accountId === 'string' && pool.accountId !== '' ? { accountId: pool.accountId } : {}),
          }
        }
      }

      for (const flag of ['autoCheckin', 'drawImageEnabled', 'showPoints']) {
        if (raw[flag] !== undefined && typeof raw[flag] !== 'boolean') issues.push({ message: `${flag} must be a boolean`, path: [flag] })
        else value[flag] = raw[flag] === true
      }

      return issues.length > 0 ? { issues } : { value }
    },
  },
}

export const Config = configSchema

/**
 * Reuse this machine's Trae desktop identity when it has one.
 *
 * The sign-in page is told which device it is talking to. Passing the machine's
 * real device ids keeps a browser authorization consistent with a desktop
 * sign-in, which matters because the sibling plugin's refresh path signs with
 * the keypair in the same `storage.json`. Nothing here decrypts or writes that
 * file; a missing or ambiguous value falls back to a stable hash of this
 * machine.
 */
async function deviceIdentity(dshHome) {
  let storage = {}
  try {
    storage = JSON.parse(
      await readFile(
        join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Trae CN', 'User', 'globalStorage', 'storage.json'),
        'utf8',
      ),
    )
  } catch {}
  const seed = createHash('sha256').update(`${homedir()}\0${dshHome}`).digest('hex')
  const machineId = typeof storage['telemetry.machineId'] === 'string' ? storage['telemetry.machineId'] : seed
  const keys = Object.keys(storage).filter((key) => key.startsWith('iCubeAuthInfo://icube-dc:'))
  const deviceId =
    keys.length === 1
      ? keys[0].slice('iCubeAuthInfo://icube-dc:'.length)
      : storage['telemetry.devDeviceId'] || createHash('sha256').update(machineId).digest('hex').slice(0, 32)
  return { machineId, deviceId }
}

/** The identity used when this machine has no readable Trae install. */
function fallbackIdentity(dshHome) {
  return {
    machineId: createHash('sha256').update(dshHome).digest('hex'),
    deviceId: createHash('sha256').update(`device\0${dshHome}`).digest('hex').slice(0, 32),
  }
}

/**
 * Activate the bundle.
 *
 * The webserver is an optional dependency: a profile without it (a CLI-only
 * run) keeps the plugin loaded and inert rather than failing the fiber.
 */
export function apply(ctx, config = {}) {
  const authFile = resolveAuthFile(config.authFile)
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const prefsFile = prefsPathOf(dshHome)
  /**
   * The token ledger: per-account real token counts reported by Trae.
   *
   * Kept in its own file because it is written on EVERY completed turn and read
   * by the settings page; the preference file is for user choices that change
   * rarely. One writer, serialised inside the store, so two concurrent streams
   * cannot lose each other's increment.
   */
  const stats = new StatsStore({ filename: statsPathOf(dshHome), log: (line) => ctx.logger?.info?.(line) })

  /**
   * The preferences, read fresh on every use.
   *
   * NOT cached: the settings page writes this file while requests may be in
   * flight, and a cached copy would keep serving the model selection the user
   * just changed. The file is a few hundred bytes.
   */
  const prefsOf = () => readPrefs(prefsFile)
  const changePrefs = (change) => updatePrefs(prefsFile, change)

  /**
   * The provider: a live roster plus the credential store behind it.
   *
   * The roster is cached because reading it costs twelve round-trips and the
   * model picker asks for it on every open. It is refreshed on demand (the
   * settings page's "refresh" button) and once on activation, so a fresh install
   * has models without the user pressing anything.
   */
  const store = new CredentialStore({
    authFile,
    log: (line) => ctx.logger?.info?.(line),
    poolOf: () => poolCache,
  })
  /**
   * The pool policy, mirrored so the synchronous `CredentialStore.poolOf` can
   * read it.
   *
   * The store asks synchronously on every call; reading a file cannot answer
   * that. The mirror is refreshed on activation and after every preference
   * write, which are the only two moments it can change.
   */
  let poolCache = { enabled: false, autoSelect: true, memberAccountIds: [] }
  const syncPoolCache = async () => {
    const prefs = await prefsOf()
    poolCache = prefs.pool
    return prefs
  }
  // Warm it before the first request can need it.
  void syncPoolCache()
  const roster = { models: [] }
  let identity
  const identityOf = async () => {
    if (identity === undefined) {
      const resolved = await resolveIdentity()
      identity = resolved.identity
      if (resolved.fallback === true)
        ctx.logger?.info?.('[dsh-trae-suite] no Trae install found; chat requests will be refused by the gateway')
    }
    return identity
  }

  const adapter = createAdapter({
    roster,
    credentialOf: () => store.current(),
    identityOf,
    provider: 'trae',
    log: (line) => ctx.logger?.info?.(line),
    selectionOf: () => selectionCache,
    nextCredential: async (tried) => {
      const next = await store.next(tried)
      return next?.row
    },
    rememberFailure: (accountId, outcome) => store.rememberFailure(accountId, outcome),
    /**
     * File a turn's real token counts under the account that served it.
     *
     * `accountId` is the SAME key the settings page and the pool use, so the
     * token table and the account table cannot disagree about who spent what.
     * The adapter only calls this when Trae actually reported a usage frame.
     */
    recordUsage: (sample) => stats.record(sample),
    /** One derivation of an account id, shared with the pool and the account table. */
    credentialIdOf: (credential) => store.idOf(credential),
  })
  /**
   * The model selection, mirrored for the same reason as `poolCache`.
   *
   * `listModels` must answer synchronously from the adapter's point of view, and
   * the picker may be open before a read finishes; the mirror is refreshed at
   * activation and after each write.
   */
  let selectionCache = { enabledModelIds: [] }
  const syncSelectionCache = async () => {
    const prefs = await prefsOf()
    selectionCache = { enabledModelIds: prefs.enabledModelIds }
    return prefs
  }
  void syncSelectionCache()

  /** Read the identity once. */
  const ensureIdentity = async () => {
    const identity = await identityOf()
    return identity
  }

  /** Re-read the directory, keeping the previous roster when the read fails. */
  const refreshRoster = async () => {
    const credential = await store.current()
    if (credential === undefined) return { models: roster.models.length, error: 'no-credential' }
    try {
      const next = await readRoster({ credential, identity: await identityOf() })
      roster.models = next.models
      return { models: next.models.length, failures: next.failures }
    } catch (error) {
      return { models: roster.models.length, error: String(error?.message ?? error) }
    }
  }

  // One warm read on activation so the selector is populated without a press.
  // Deliberately not awaited: a slow gateway must not delay activation.
  void refreshRoster()

  /**
   * Per-account live facts: credits and today's check-in state.
   *
   * Cached for a short while because the accounts tab asks for them on every
   * settings read and each account costs two upstream round-trips. A minute is
   * short enough that a claim shows up on the next look; the usage tab's own
   * button bypasses the cache entirely.
   */
  let liveCache
  const LIVE_TTL_MS = 60_000
  const liveFacts = async (force = false) => {
    if (!force && liveCache !== undefined && Date.now() - liveCache.atMs < LIVE_TTL_MS) return liveCache.byId
    const identity = await ensureIdentity()
    const members = await store.members()
    const byId = {}
    for (const member of members) {
      const id = member.account.accountId
      const row = {}
      try {
        const credential = await store.usable(member.row)
        const snapshot = await readUsage(credential, { identity })
        row.credits = toCredits(snapshot)
        row.inTrial = snapshot.inTrial
        row.trialEndTimeMs = snapshot.trialEndTimeMs
        row.packs = snapshot.packs.length
        try {
          row.checkin = await readCheckin(credential, { identity })
        } catch {}
      } catch (error) {
        row.error = String(error?.message ?? error).slice(0, 160)
      }
      byId[id] = row
    }
    liveCache = { atMs: Date.now(), byId }
    return byId
  }

  /**
   * The picture the settings page shows.
   *
   * Composed here rather than in the page because each part needs a different
   * fetch: the catalog (cached), the account table (the pool's view), the live
   * credits/check-in facts, and the token ledger. Returning one document keeps
   * the page from stitching four endpoints together and disagreeing with itself
   * mid-render — in particular the accounts tab needs ALL of them on one row.
   */
  const settingsSnapshot = async () => {
    const prefs = await prefsOf()
    const live = await liveFacts()
    const ledger = await stats.snapshot()
    const tokens = statsTable(ledger)
    const tokenById = new Map(tokens.rows.map((row) => [row.accountId, row]))
    const accounts = (await store.table()).map((account) => {
      const facts = live[account.accountId] ?? {}
      const spent = tokenById.get(account.accountId)
      return {
        ...account,
        ...(facts.credits === undefined ? {} : { credits: facts.credits }),
        ...(facts.checkin === undefined ? {} : { checkin: facts.checkin }),
        ...(facts.error === undefined ? {} : { liveError: facts.error }),
        ...(spent === undefined
          ? {}
          : { tokens: { total: spent.totalTokens, input: spent.inputTokens, output: spent.outputTokens, requests: spent.requests, today: spent.today } }),
      }
    })
    return {
      models: catalogForPage(roster.models, prefs),
      offeredCount: selectModels(roster.models, prefs).length,
      pool: prefs.pool,
      accounts,
      flags: { autoCheckin: prefs.autoCheckin, drawImageEnabled: prefs.drawImageEnabled },
    }
  }

  /** Toggle one model, or set the whole selection. */
  const modelsAction = async (action) => {
    const prefs = await prefsOf()
    if (action.kind === 'toggle') {
      const offered = selectModels(roster.models, prefs).map((model) => model.id)
      const current = prefs.enabledModelIds.length > 0 ? prefs.enabledModelIds : offered
      const next = current.includes(action.id) ? current.filter((id) => id !== action.id) : [...current, action.id]
      const written = await changePrefs((value) => ({ ...value, enabledModelIds: next }))
      selectionCache = { enabledModelIds: written.enabledModelIds }
      return { ok: true, enabledModelIds: written.enabledModelIds }
    }
    if (action.kind === 'set') {
      const written = await changePrefs((value) => ({ ...value, enabledModelIds: action.ids }))
      selectionCache = { enabledModelIds: written.enabledModelIds }
      return { ok: true, enabledModelIds: written.enabledModelIds }
    }
    if (action.kind === 'reset') {
      const written = await changePrefs((value) => ({ ...value, enabledModelIds: [] }))
      selectionCache = { enabledModelIds: [] }
      return { ok: true, enabledModelIds: written.enabledModelIds }
    }
    return { ok: false, error: 'unknown model action' }
  }

  /**
   * The usage tab: REAL token counts per account plus the live credits.
   *
   * The token numbers come from Trae's own `token_usage` frame, recorded per
   * account by the adapter — not an estimate. The credits come from the official
   * balance endpoint. Both are here because "how much did I spend" has two
   * answers: tokens used and credits deducted.
   */
  const usageSnapshot = async () => {
    const live = await liveFacts(true)
    const ledger = await stats.snapshot()
    const tokens = statsTable(ledger)
    const tokenById = new Map(tokens.rows.map((row) => [row.accountId, row]))
    const accounts = (await store.table()).map((account) => {
      const facts = live[account.accountId] ?? {}
      const spent = tokenById.get(account.accountId)
      return {
        accountId: account.accountId,
        accountName: account.accountName,
        ...(facts.credits === undefined ? {} : { credits: facts.credits }),
        ...(facts.checkin === undefined ? {} : { checkin: facts.checkin }),
        ...(facts.error === undefined ? {} : { error: facts.error }),
        ...(spent === undefined
          ? {}
          : {
              tokens: {
                total: spent.totalTokens,
                input: spent.inputTokens,
                output: spent.outputTokens,
                reasoning: spent.reasoningTokens,
                cacheRead: spent.cacheReadTokens,
                requests: spent.requests,
                today: spent.today,
                lastAtMs: spent.lastAtMs,
              },
            }),
      }
    })
    return { accounts, atMs: Date.now(), day: tokens.day }
  }

  /** Claim today's reward for one account. The only state-changing usage call. */
  const checkinAction = async (accountId) => {
    const members = await store.members()
    const member = members.find((entry) => entry.account.accountId === accountId)
    if (member === undefined) return { ok: false, error: '没有这个账号。' }
    const credential = await store.usable(member.row)
    try {
      const result = await claimCheckin(credential, { identity: await ensureIdentity() })
      // The claim just changed this account's state and balance, so the cached
      // live facts are stale: drop them so the next read sees the result.
      liveCache = undefined
      return { ok: true, ...result }
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error).slice(0, 200) }
    }
  }

  /**
   * Test one account with a real minimal chat turn.
   *
   * WHY A REAL TURN: a credits read can succeed on a credential the CHAT gateway
   * rejects, and that split is exactly what the user needs to see — "balance
   * works but chat refuses" means the token is live but the SOLO channel is not.
   * The turn is one word and uses the account's own enabled model, so it spends
   * a negligible amount of credit (a real probe costs something; a fake one
   * proves nothing).
   *
   * The result is RECORDED either way, because "last tested OK at 14:32" is the
   * fact the table exists to show.
   */
  const testAccount = async (accountId) => {
    const members = await store.members()
    const member = members.find((entry) => entry.account.accountId === accountId)
    // An account outside the pool still deserves a test: the file holds it, so
    // the user can ask whether it WORKS before deciding to tick it in.
    const allRows = await store.rows()
    const row = member?.row ?? allRows.find((entry) => store.idOf(entry) === accountId)
    if (row === undefined) return { ok: false, error: '没有这个账号。' }
    const credential = await store.usable(row)
    const identity = await ensureIdentity()

    // The model to probe with: the first one currently offered, or any roster
    // row, since a test only needs A callable model, not a favourite one.
    const prefs = await prefsOf()
    const offered = selectModels(roster.models, prefs)
    const model = offered[0]?.id ?? roster.models[0]?.id
    if (model === undefined) return { ok: false, error: '模型目录为空，请先刷新模型目录。' }
    const channel = roster.models.find((entry) => entry.id === model)?.function
    if (channel === undefined) return { ok: false, error: '模型没有可调用的通道。' }

    const started = Date.now()
    try {
      const body = buildRequestBody({
        model,
        function: channel,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
      })
      const response = await fetch(`${CN_CHAT_HOST}${CHAT_PATH}`, {
        method: 'POST',
        headers: buildHeaders(credential, identity, { accept: 'text/event-stream' }),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      })
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        const message = `HTTP ${response.status}${text === '' ? '' : `：${text.slice(0, 120)}`}`
        store.rememberProbe(accountId, false, message)
        return { ok: true, tested: false, message, elapsedMs: Date.now() - started }
      }
      // Read the first frames: a refusal arrives as HTTP 200 whose first frame
      // is event:error, so the status alone proves nothing.
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      const splitter = new FrameSplitter()
      let sawContent = false
      let refusal = undefined
      let raw = ''
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        raw += decoder.decode(value, { stream: true })
        let at
        while ((at = raw.indexOf('\n\n')) !== -1) {
          const frame = raw.slice(0, at)
          raw = raw.slice(at + 2)
          if (frame.trim() === '') continue
          const { event, data } = decodeFrame(frame)
          if (event === 'error') {
            refusal = data?.message ?? `code ${data?.code ?? '?'}`
            break
          }
          if (event === 'output' && (data?.response !== undefined || data?.tool_calls !== undefined)) sawContent = true
          if (event === 'done') break
        }
        if (refusal !== undefined || sawContent) break
      }
      try {
        await reader.cancel()
      } catch {}
      if (refusal !== undefined) {
        store.rememberProbe(accountId, false, refusal.slice(0, 160))
        return { ok: true, tested: false, message: refusal.slice(0, 200), elapsedMs: Date.now() - started }
      }
      if (!sawContent) {
        const message = '上游没有返回内容（可能被限流）'
        store.rememberProbe(accountId, false, message)
        return { ok: true, tested: false, message, elapsedMs: Date.now() - started }
      }
      store.rememberProbe(accountId, true)
      return { ok: true, tested: true, elapsedMs: Date.now() - started }
    } catch (error) {
      const message = String(error?.message ?? error).slice(0, 200)
      store.rememberProbe(accountId, false, message)
      return { ok: true, tested: false, message, elapsedMs: Date.now() - started }
    }
  }

  /**
   * Every settings change goes through here.
   *
   * Action-discriminated on purpose: the page names an intent, and a field the
   * Host does not recognise is refused rather than stored. Each action writes the
   * preference file and refreshes the mirror the adapter reads, so the change is
   * live for the next call without restarting the plugin.
   */
  const settingsAction = async (body) => {
    const action = typeof body?.action === 'string' ? body.action : ''
    if (action === 'models') {
      const result = await modelsAction(body)
      await syncSelectionCache()
      return result
    }
    if (action === 'pool') {
      const patch = {}
      if (typeof body.enabled === 'boolean') patch.enabled = body.enabled
      if (typeof body.autoSelect === 'boolean') patch.autoSelect = body.autoSelect
      if (Array.isArray(body.memberAccountIds)) patch.memberAccountIds = body.memberAccountIds.filter((id) => typeof id === 'string')
      if (typeof body.accountId === 'string' && body.accountId !== '') patch.accountId = body.accountId
      if (Object.keys(patch).length === 0) return { ok: false, error: '没有可应用的账号池设置。' }
      const written = await changePrefs((value) => ({ ...value, pool: { ...value.pool, ...patch } }))
      poolCache = written.pool
      return { ok: true, pool: written.pool }
    }
    if (action === 'flag') {
      const name = body.name
      if (!['autoCheckin', 'drawImageEnabled'].includes(name)) return { ok: false, error: '未知开关。' }
      const written = await changePrefs((value) => ({ ...value, [name]: body.value === true }))
      if (name === 'drawImageEnabled') syncDrawImageTool(written.drawImageEnabled)
      if (name === 'autoCheckin') syncCheckinTimer(written.autoCheckin)
      return { ok: true, flags: { autoCheckin: written.autoCheckin, drawImageEnabled: written.drawImageEnabled } }
    }
    if (action === 'test') {
      if (typeof body.accountId !== 'string' || body.accountId === '') return { ok: false, error: '需要 accountId。' }
      return await testAccount(body.accountId)
    }
    return { ok: false, error: `未知操作：${action}` }
  }

  //#region draw-image tool
  /**
   * `trae_draw_image`, registered only while the user has it on.
   *
   * It spends real credit (about 8.8 for one 1920x1920 image), so it is opt-in
   * and its absence is the default. A failure carries a code; IMAGE_UNAVAILABLE
   * means the image WAS generated and charged but its bytes could not be
   * retrieved, which must never be retried as if nothing happened.
   */
  let disposeDrawImage
  let cooldownUntil = 0
  const syncDrawImageTool = (enabled) => {
    if (enabled !== true) {
      disposeDrawImage?.()
      disposeDrawImage = undefined
      return
    }
    if (disposeDrawImage !== undefined) return
    // `ctx.inject`, not `ctx.get`: the tools service may mount after this bundle
    // activates, and a `get` at that moment returns undefined — the switch would
    // look on while the tool never registered. `inject` waits for the service,
    // and the returned disposer unregisters it when the switch goes off or the
    // bundle unloads.
    ctx.inject(['tools'], (toolsCtx) => {
      if (disposeDrawImage !== undefined) return
      try {
        disposeDrawImage = toolsCtx.tools.register(createDrawImageTool())
        ctx.logger?.info?.('[dsh-trae-suite] registered the trae_draw_image tool')
      } catch (error) {
        ctx.logger?.warn?.(`[dsh-trae-suite] could not register trae_draw_image: ${String(error?.message ?? error)}`)
      }
    })
  }

  /** The tool definition. A plain object: the Host validates only its own fields. */
  const createDrawImageTool = () => ({
    name: 'trae_draw_image',
    description:
      '用当前 Trae 账号文生图（模型 seedream_5）。每张真实扣该账号积分（CN 个人版 1920x1920 约 8.8 积分）。仅在用户明确想要一张图时调用。' +
      '生成成功后会把图片字节取回并保存到会话工作目录的 trae-images/ 下，结果里的 path 是相对路径。' +
      '失败码 IMAGE_UNAVAILABLE 表示图片已生成、积分已扣但字节没取回：不要重跑同一条提示词（那会再扣一张）。失败后有 30 秒冷却。' +
      '尺寸：默认 1920x1920，也可以给 宽x高（总像素 3686400~16777216）或预设 2k/3k/4k；过小会被上游拒绝。',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '画面描述（中文或英文都可以）。' },
        size: { type: 'string', description: '图片尺寸：默认 1920x1920，或 宽x高（总像素 3686400~16777216），或 2k/3k/4k。' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '图片文件相对会话工作目录的路径。' },
          size: { type: 'string' },
          prompt: { type: 'string' },
          model: { type: 'string' },
        },
        required: ['path', 'size', 'prompt', 'model'],
        additionalProperties: false,
      },
      render: (_args, value) => {
        const path = typeof value?.path === 'string' ? value.path : ''
        return path === '' ? '图片未生成。' : `![Trae 文生图](${path})`
      },
    },
    /**
     * Run one generation.
     *
     * `exec.agent.session.workingDirectory` / `exec.agent.session.header.cwd` /
     * `exec.cwd` are tried in order for the session directory; without one the
     * image is kept in memory and the result reports that it could not be located.
     */
    async execute(args, exec) {
      if (Date.now() < cooldownUntil) {
        const seconds = Math.ceil((cooldownUntil - Date.now()) / 1000)
        throw new ImageError(`生图冷却中，还需 ${seconds} 秒。`, 'COOLDOWN')
      }
      const credential = await store.current()
      if (credential === undefined) throw new ImageError('没有可用的 Trae 凭据。', 'NO_CREDENTIAL')
      const identity = await ensureIdentity()
      const session = exec?.agent?.session
      const directory =
        [session?.workingDirectory, session?.header?.cwd, session?.cwd, exec?.cwd].find((value) => typeof value === 'string' && value !== '') ?? undefined
      try {
        const image = await generateImage({
          prompt: args?.prompt,
          size: args?.size,
          credential,
          identity,
          buildHeaders,
          log: (line) => ctx.logger?.info?.(line),
        })
        if (directory === undefined) throw new ImageError('生成了图片，但会话没有工作目录，无法保存文件。', 'IMAGE_UNAVAILABLE')
        const { mkdir, writeFile } = await import('node:fs/promises')
        const { join: joinPath } = await import('node:path')
        const dir = joinPath(directory, 'trae-images')
        await mkdir(dir, { recursive: true })
        const name = `trae-${new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15)}-${Math.random().toString(16).slice(2, 8)}.${extensionOf(image.mimeType)}`
        await writeFile(joinPath(dir, name), image.bytes)
        return {
          path: `trae-images/${name}`,
          size: image.size,
          prompt: image.prompt,
          model: image.model,
        }
      } catch (error) {
        const code = error instanceof ImageError ? error.code : undefined
        const wait = code === undefined ? 0 : cooldownAfter(code)
        if (wait > 0) cooldownUntil = Date.now() + wait
        throw error
      }
    },
  })
  //#endregion

  //#region auto check-in
  /**
   * The optional daily check-in.
   *
   * OFF by default and independent of the pool: it changes account state, and
   * Trae's allowance is per DEVICE, so only the first account on this machine
   * gets a reward on a given day. A claim that answered "this device already
   * claimed" stops the run instead of trying every remaining account.
   *
   * A timer, not a poll loop: one attempt a day, spread a little after midnight
   * so every install does not hit the gateway at the same second.
   */
  let checkinTimer
  const syncCheckinTimer = (enabled) => {
    if (checkinTimer !== undefined) {
      clearTimeout(checkinTimer)
      checkinTimer = undefined
    }
    if (enabled !== true) return
    const schedule = () => {
      const now = new Date()
      const next = new Date(now)
      next.setHours(24, 0, 0, 0)
      // A small spread: all installs waking at exactly 00:00 is what the gateway
      // throttles. 0-20 minutes.
      const spread = Math.floor(Math.random() * 20 * 60_000)
      const delay = Math.max(60_000, next.getTime() - now.getTime() + spread)
      checkinTimer = setTimeout(() => {
        void runCheckin()
        schedule()
      }, delay)
      checkinTimer.unref?.()
    }
    schedule()
  }

  /** Claim for every member, stopping when the device allowance is used up. */
  const runCheckin = async () => {
    const members = await store.members()
    const identity = await ensureIdentity()
    for (const member of members) {
      try {
        const credential = await store.usable(member.row)
        const status = await readCheckin(credential, { identity })
        if (status.checkedIn === true) continue
        if (status.didCheckedIn === true) break
        const result = await claimCheckin(credential, { identity })
        if (result.claimed !== true) break
      } catch (error) {
        ctx.logger?.info?.(`[dsh-trae-suite] check-in: ${String(error?.message ?? error).slice(0, 160)}`)
      }
    }
  }
  //#endregion

  /**
   * Register the provider.
   *
   * `registerAdapter` is all-or-nothing and throws when the route is taken, so a
   * machine that also runs the original connector keeps working: the second
   * registration fails loudly here and this plugin simply serves authorization.
   *
   * WHY `ctx.inject` AND NOT `ctx.get('llm')`: the two are not interchangeable.
   * `ctx.get` returns whatever is mounted RIGHT NOW, and this bundle activates
   * as part of the same composition wave the `llm` service does — when it runs,
   * `llm` may still be undefined, in which case the old code skipped registration
   * SILENTLY: the plugin appeared healthy in settings while the model picker
   * never listed Trae. `ctx.inject` queues the callback until the dependency is
   * mounted, which is the framework's own answer to ordering.
   * `llm.registerAdapter` also disposes with the fiber, so a profile reload
   * cannot strand a stale adapter registered against a dead service instance.
   */
  ctx.inject(['llm'], (llmCtx) => {
    try {
      llmCtx.llm.registerAdapter(['trae'], adapter)
      ctx.logger?.info?.('[dsh-trae-suite] registered the "trae" provider adapter')
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-trae-suite] the "trae" provider route is already taken; serving authorization only (${String(error?.message ?? error)})`)
    }
  })

  ctx.effect(() => {
    let disposeRoutes
    let disposeFlow

    ctx.inject(['webServer'], (webCtx) => {
      const origin = (() => {
        try {
          return String(webCtx.webServer.getOrigin()).replace(/\/+$/, '')
        } catch {
          return ''
        }
      })()
      const flow = new AuthFlow({
        authFile,
        // Resolved once, lazily: a machine with no Trae install still starts and
        // simply gets the hashed fallback identity.
        device: deviceIdentity(dshHome).catch(() => fallbackIdentity(dshHome)),
        origin,
        log: (line) => ctx.logger?.info?.(line),
      })
      disposeRoutes = registerRoutes(webCtx, flow, () => origin)
      disposeFlow = () => flow.cancel('插件已停用。')
      // The page's "refresh models" action needs the roster, and the roster needs
      // the flow's own file — one owner, so the button cannot refresh a stale one.
      flow.refreshRoster = refreshRoster
      flow.rosterSummary = () => ({ count: roster.models.length })
      flow.settingsSnapshot = settingsSnapshot
      flow.settingsAction = settingsAction
      flow.usageSnapshot = usageSnapshot
      flow.checkinAction = checkinAction
      flow.testAccount = testAccount
    })

    return () => {
      try {
        disposeRoutes?.()
      } catch {}
      try {
        disposeFlow?.()
      } catch {}
    }
  }, 'dsh-trae-suite: authorization routes')

  /**
   * Restore the opt-in features when the plugin activates.
   *
   * Read from the preference file rather than the config, so a change takes
   * effect without a restart: toggling the draw-image switch registers or
   * removes the tool right away.
   */
  ctx.effect(() => {
    let active = true
    void (async () => {
      const prefs = await prefsOf()
      if (!active) return
      syncDrawImageTool(prefs.drawImageEnabled)
      syncCheckinTimer(prefs.autoCheckin)
    })()
    return () => {
      active = false
      disposeDrawImage?.()
      disposeDrawImage = undefined
      if (checkinTimer !== undefined) {
        clearTimeout(checkinTimer)
        checkinTimer = undefined
      }
    }
  }, 'dsh-trae-suite: opt-in features')
}
