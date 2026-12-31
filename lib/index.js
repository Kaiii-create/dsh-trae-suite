/**
 * Trae Suite — CN provider, in-app authorization and opt-in tools for DSH.
 * A confirmed browser authorization merges one account into the same v2 file
 * as the original connector. The provider can renew credentials independently.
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
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { AuthFlow, registerRoutes } from './flow.js'
import { fail, publicError, resolveAuthFile } from './vault.js'
import { CredentialStore } from './credentials.js'
import { createAdapter } from './adapter.js'
import { readRoster } from './directory.js'
import { buildHeaders, resolveIdentity } from './identity.js'
import { catalogPathOf, prefsPathOf, readCatalogCache, readPrefs, toggleModel, updatePrefs, writeCatalogCache } from './prefs.js'
import { catalogForPage, selectModels } from './catalog.js'
import { claimCheckin, readCheckin, readUsage, toCredits } from './usage.js'
import { ImageError, cooldownAfter, extensionOf, generateImage } from './image.js'
import { StatsStore, statsPathOf, statsTable } from './stats.js'

export const name = 'dsh-trae-suite'

/**
 * Configuration.
 *
 * `authFile` is the loader override. Older keys are accepted for compatibility;
 * live model, billing and automation preferences belong to the settings page.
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
 * Activate the bundle.
 *
 * The webserver is an optional dependency: a profile without it (a CLI-only
 * run) keeps the plugin loaded and inert rather than failing the fiber.
 */
export function apply(ctx, config = {}) {
  const authFile = resolveAuthFile(config.authFile)
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const prefsFile = prefsPathOf(dshHome)
  const catalogFile = catalogPathOf(dshHome)
  /**
   * The token ledger: per-account real token counts reported by Trae.
   *
   * Kept in its own file because it is written on EVERY completed turn and read
   * by the settings page; the preference file is for user choices that change
   * rarely. One writer, serialised inside the store, so two concurrent streams
   * cannot lose each other's increment.
   */
  const stats = new StatsStore({ filename: statsPathOf(dshHome), log: (line) => ctx.logger?.info?.(line) })

  // Only model selection is cached. A stale billing pin can charge the wrong
  // account: pass a fresh, consistent pool snapshot to each selection instead.
  const prefsOf = () => readPrefs(prefsFile)
  const lifetime = new AbortController()
  const { signal } = lifetime
  let providerState = 'waiting'
  let catalogState = 'loading'
  let selectionCache = { enabledModelIds: [] }
  const mirror = (prefs) => {
    selectionCache = { enabledModelIds: prefs.enabledModelIds }
    return prefs
  }
  const ready = prefsOf().then(mirror).catch(() => {
    ctx.logger?.warn?.('[dsh-trae-suite] failed to load preferences; billing paused')
  })
  const changePrefs = async (change) => {
    await ready
    return mirror(await updatePrefs(prefsFile, change))
  }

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
    creditsOf: (accountId) => liveCache?.byId?.[accountId]?.credits,
  })
  const credentialOf = async (_unused, modelId) => store.current((await prefsOf()).pool, modelId)
  const unavailableReasonOf = async (modelId) => store.unavailableReason((await prefsOf()).pool, modelId)
  const roster = { models: [] }
  // Browser login, chat, and check-in must agree about the local device.
  let identity
  const identityOf = () => identity ??= resolveIdentity().then((resolved) => {
    if (resolved.fallback) ctx.logger?.info?.('[dsh-trae-suite] no local Trae identity; chat may be unavailable')
    return resolved.identity
  })

  const adapter = createAdapter({
    roster,
    lifetime: signal,
    credentialOf,
    unavailableReasonOf,
    // Listing cached models is local-only, even if a token is about to expire.
    hasCredential: async () => {
      await hydrated
      return (await store.cnRows()).length > 0
    },
    identityOf,
    provider: 'trae',
    log: (line) => ctx.logger?.info?.(line),
    selectionOf: () => selectionCache,
    nextCredential: async (tried, modelId) => {
      const next = await store.next(tried, (await prefsOf()).pool, modelId)
      return next?.row
    },
    rememberFailure: (accountId, outcome, modelId) => store.rememberFailure(accountId, outcome, modelId),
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
    /** Resolve DSH image attachments for multimodal models. */
    resolveAttachments: () => ctx.get?.('attachments'),
  })

  /** Tell the DSH model picker to re-read `listModels('trae')`. */
  const announceModels = () => {
    if (signal.aborted || providerState !== 'ready') return
    try {
      ctx.emit?.('llm/models-updated', 'trae')
    } catch {}
  }

  // Hydration never waits for a network call or for a service to mount.
  const hydrated = Promise.all([ready, readCatalogCache(catalogFile)]).then(([, cached]) => {
    roster.models = cached.models
    if (roster.models.length) announceModels()
  })
  let refreshJob
  const loadRoster = async (job) => {
    try {
      await hydrated
      job.signal.throwIfAborted()
      const credential = await credentialOf()
      job.signal.throwIfAborted()
      if (!credential) {
        catalogState = 'noAccount'
        return { models: roster.models.length, error: '没有可用账号，请检查授权或账号池绑定。' }
      }
      const next = await readRoster({ credential, identity: await identityOf(), signal: job.signal, previous: roster.models, ...selectionCache })
      job.signal.throwIfAborted()
      if (!next.models.length) throw new Error('empty roster')
      roster.models = next.models
      catalogState = next.failures.length ? 'partial' : 'ready'
      announceModels()
      await writeCatalogCache(catalogFile, next.models).catch(() => ctx.logger?.warn?.('[dsh-trae-suite] catalog cache not written'))
      return { models: next.models.length, failures: next.failures }
    } catch {
      if (!job.signal.aborted) catalogState = 'failed'
      return { models: roster.models.length, error: '未获取有效模型目录，已保留上次结果。' }
    } finally {
      if (refreshJob === job) refreshJob = undefined
    }
  }
  const refreshRoster = (restart = false) => {
    if (restart === true && refreshJob) {
      refreshJob.controller.abort()
      refreshJob = undefined
    }
    if (refreshJob) return refreshJob.promise
    catalogState = 'loading'
    const controller = new AbortController()
    refreshJob = { controller, signal: AbortSignal.any([signal, controller.signal]) }
    refreshJob.promise = loadRoster(refreshJob)
    return refreshJob.promise
  }
  void refreshRoster()

  /**
   * Per-account live facts: credits and today's check-in state.
   *
   * Cached for a short while because the accounts tab asks for them on every
   * settings read and each account costs two upstream round-trips. A minute is
   * short enough that a claim shows up on the next look; the usage tab's own
   * button bypasses the cache entirely.
   */
  let liveCache, liveJob
  const invalidateLive = () => {
    liveCache = liveJob = undefined
  }
  const readLive = async () => {
    const identity = await identityOf()
    const accounts = await store.cnRows()
    const byId = {}
    const readOne = async (account) => {
      const row = byId[store.idOf(account)] = {}
      try {
        const credential = await store.usable(account)
        const [balance, status] = await Promise.allSettled([
          readUsage(credential, { signal }), readCheckin(credential, { identity, signal }),
        ])
        if (status.status === 'fulfilled') row.checkin = status.value
        if (balance.status === 'fulfilled') row.credits = toCredits(balance.value)
        else row.error = publicError(balance.reason)
      } catch (error) {
        row.error = publicError(error)
      }
    }
    // A pool is a billing filter, not a visibility filter. Bound concurrency for
    // large account lists; an unavailable balance does not hide check-in state.
    for (let i = 0; i < accounts.length; i += 3) {
      signal.throwIfAborted()
      await Promise.all(accounts.slice(i, i + 3).map(readOne))
    }
    return byId
  }
  const liveFacts = async (force = false) => {
    if (liveJob) return liveJob
    if (!force && liveCache && Date.now() - liveCache.atMs < 60_000) return liveCache.byId
    const job = liveJob = readLive()
    try {
      const byId = await job
      if (job === liveJob) liveCache = { atMs: Date.now(), byId }
      return byId
    } finally {
      if (liveJob === job) liveJob = undefined
    }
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
    await hydrated
    const live = await liveFacts()
    const prefs = await prefsOf()
    const ledger = await stats.snapshot()
    const tokens = statsTable(ledger)
    const tokenById = new Map(tokens.rows.map((row) => [row.accountId, row]))
    const accounts = (await store.table(prefs.pool)).map((account) => {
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
      providerState, catalogState,
      models: catalogForPage(roster.models, prefs),
      offeredCount: selectModels(roster.models, prefs).length,
      pool: prefs.pool,
      accounts,
      flags: {
        autoCheckin: prefs.autoCheckin,
        drawImageEnabled: prefs.drawImageEnabled,
        showPoints: prefs.showPoints,
        creditPosition: prefs.creditPosition,
      },
    }
  }

  /** Compact live credits + account pool snapshot for the composer bar and popover. */
  const composerSnapshot = async (force = false) => {
    const prefs = await prefsOf()
    if (!prefs.showPoints) return { showPoints: false, creditPosition: prefs.creditPosition, accounts: [] }
    const live = await liveFacts(force)
    const table = await store.table(prefs.pool)
    const accounts = table.map((account) => {
      const facts = live[account.accountId] ?? {}
      return {
        accountId: account.accountId,
        accountName: account.accountName,
        inPool: account.inPool,
        bound: account.bound,
        ...(account.excluded === undefined ? {} : { excluded: account.excluded }),
        ...(facts.credits === undefined ? {} : { credits: facts.credits, total: facts.credits.total }),
        ...(facts.error === undefined ? {} : { error: facts.error }),
      }
    })
    const activeAccountId = (await store.selected(prefs.pool))?.account.accountId ?? null
    const activeAccount = accounts.find((a) => a.accountId === activeAccountId)
    const activeCredits = typeof activeAccount?.total === 'number' ? activeAccount.total : null
    const basis = prefs.pool.enabled ? accounts.filter((a) => a.inPool) : accounts
    const totalCredits = basis.reduce((sum, account) => sum + (typeof account.total === 'number' ? account.total : 0), 0)
    const hasCredits = basis.some((account) => typeof account.total === 'number')
    return {
      showPoints: prefs.showPoints,
      creditPosition: prefs.creditPosition,
      pool: prefs.pool,
      accounts,
      activeAccountId,
      activeCredits,
      totalCredits: hasCredits ? totalCredits : null,
      atMs: liveCache?.atMs ?? Date.now(),
    }
  }

  /** Toggle one model, or set the whole selection. */
  const modelsAction = async (action) => {
    const allowed = new Set(roster.models.map((model) => model.id))
    if (action.kind === 'toggle') {
      if (!allowed.has(action.id)) return { ok: false, error: '目录中没有此模型。' }
      const written = await changePrefs((value) => {
        const offered = selectModels(roster.models, value).map((model) => model.id)
        const next = toggleModel(value, action.id, offered)
        if (!next.enabledModelIds.some((id) => allowed.has(id))) fail('请至少保留一个已启用的模型。')
        return next
      })
      return { ok: true, enabledModelIds: written.enabledModelIds }
    }
    if (action.kind === 'set') {
      if (!Array.isArray(action.ids) || !action.ids.every((id) => allowed.has(id))) return { ok: false, error: '模型选择无效。' }
      const written = await changePrefs((value) => ({ ...value, enabledModelIds: action.ids }))
      return { ok: true, enabledModelIds: written.enabledModelIds }
    }
    if (action.kind === 'reset') {
      const written = await changePrefs((value) => ({ ...value, enabledModelIds: [] }))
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

  /** The device's daily claim must never race another manual/scheduled claim. */
  let claiming = false
  const checkinAction = async (accountId) => {
    if (claiming) return { ok: false, error: '已有签到请求正在处理。' }
    claiming = true
    try {
      const row = (await store.cnRows()).find((account) => store.idOf(account) === accountId)
      if (!row) return { ok: false, error: '没有这个账号。' }
      const result = await claimCheckin(await store.usable(row), { identity: await identityOf(), signal })
      return { ok: true, ...result }
    } catch (error) {
      return { ok: false, error: publicError(error) }
    } finally {
      claiming = false
      invalidateLive()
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
    const row = (await store.cnRows()).find((entry) => store.idOf(entry) === accountId)
    if (row === undefined) return { ok: false, error: '没有这个账号。' }
    const prefs = await prefsOf()
    const offered = selectModels(roster.models, prefs)
    const model = (offered.find((entry) => entry.creditMultiplier === 0) ?? offered[0])?.id
    if (model === undefined) return { ok: false, error: '模型目录为空，请先刷新模型目录。' }
    const started = Date.now()
    // Use the real parser, but never fall back to a different account. A mere
    // HTTP 200, empty tool list, or truncated response doesn't prove success.
    const probe = createAdapter({
      roster, identityOf, credentialOf: () => store.usable(row), credentialIdOf: () => accountId,
      recordUsage: (sample) => stats.record(sample),
    })
    let answered = false, tested = false
    let message = '未收到完整的文本回复。'
    try {
      for await (const chunk of probe.stream({
        provider: 'trae', model, signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
      })) {
        if (chunk.type === 'text-delta' && chunk.text?.trim()) answered = true
        if (chunk.type === 'finish') {
          tested = answered && chunk.reason.kind === 'stop'
          const code = chunk.reason.failure?.code
          if (code) message = `Trae 请求失败（${code}）。`
        }
      }
    } catch (error) {
      message = publicError(error)
    }
    store.rememberProbe(accountId, tested, tested ? '' : message)
    invalidateLive()
    return { ok: true, tested, model, ...(!tested && { message }), elapsedMs: Date.now() - started }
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
      if (result.ok) announceModels()
      return result
    }
    if (action === 'pool') {
      const patch = {}
      if (typeof body.enabled === 'boolean') patch.enabled = body.enabled
      if (typeof body.autoSelect === 'boolean') patch.autoSelect = body.autoSelect
      const known = (await store.cnRows()).map((row) => store.idOf(row))
      if (Array.isArray(body.memberAccountIds)) {
        if (!body.memberAccountIds.every((id) => known.includes(id))) return { ok: false, error: '账号池成员不存在。' }
        patch.memberAccountIds = body.memberAccountIds
      }
      if (typeof body.accountId === 'string' && body.accountId !== '') patch.accountId = body.accountId
      const toggle = body.toggleMemberId
      if (toggle !== undefined && !known.includes(toggle)) return { ok: false, error: '账号不存在。' }
      if (Object.keys(patch).length === 0 && !toggle) return { ok: false, error: '没有可应用的账号池设置。' }
      const written = await changePrefs((value) => {
        const pool = { ...value.pool, ...patch }
        if (toggle) {
          // [] is the legacy "all accounts" policy. Expand before subtracting.
          const ids = known.filter((id) => !pool.memberAccountIds.length || pool.memberAccountIds.includes(id))
          pool.memberAccountIds = ids.includes(toggle) ? ids.filter((id) => id !== toggle) : [...ids, toggle]
          if (!pool.memberAccountIds.length) fail('账号池至少要保留一个成员；如不使用，请关闭账号池。')
        }
        if (patch.accountId && !known.includes(patch.accountId)) fail('绑定的账号不存在。')
        if (pool.enabled && pool.memberAccountIds.length && pool.accountId && !pool.memberAccountIds.includes(pool.accountId)) {
          if (!pool.autoSelect || patch.accountId) fail('绑定账号必须是池内成员，请先调整账号池或切换绑定。')
        }
        return { ...value, pool }
      })
      if (catalogState === 'noAccount' && !refreshJob) void refreshRoster()
      return { ok: true, pool: written.pool }
    }
    if (action === 'flag') {
      const name = body.name
      if (name === 'creditPosition') {
        const position = body.value === 'stats' ? 'stats' : 'composer'
        const written = await changePrefs((value) => ({ ...value, creditPosition: position }))
        return {
          ok: true,
          flags: {
            autoCheckin: written.autoCheckin,
            drawImageEnabled: written.drawImageEnabled,
            showPoints: written.showPoints,
            creditPosition: written.creditPosition,
          },
        }
      }
      if (!['autoCheckin', 'drawImageEnabled', 'showPoints'].includes(name)) return { ok: false, error: '未知开关。' }
      const written = await changePrefs((value) => ({ ...value, [name]: body.value === true }))
      if (name === 'drawImageEnabled') syncDrawImageTool(written.drawImageEnabled)
      if (name === 'autoCheckin') syncCheckinTimer(written.autoCheckin)
      return {
        ok: true,
        flags: {
          autoCheckin: written.autoCheckin,
          drawImageEnabled: written.drawImageEnabled,
          showPoints: written.showPoints,
          creditPosition: written.creditPosition,
        },
      }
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
  let disposeDrawImageInject
  let cooldownUntil = 0
  let drawing = false
  let workingDirectory
  ctx.inject(['workingDirectory'], (directoryCtx) => {
    workingDirectory = directoryCtx.workingDirectory
    directoryCtx.effect(() => () => { workingDirectory = undefined })
  })
  const syncDrawImageTool = (enabled) => {
    if (enabled !== true || signal.aborted) {
      try {
        disposeDrawImage?.()
      } catch {}
      disposeDrawImage = undefined
      try {
        disposeDrawImageInject?.dispose?.()
      } catch {}
      disposeDrawImageInject = undefined
      return
    }
    if (disposeDrawImage !== undefined || disposeDrawImageInject !== undefined) return
    // `ctx.inject`, not `ctx.get`: the tools service may mount after this bundle
    // activates, and a `get` at that moment returns undefined — the switch would
    // look on while the tool never registered. `inject` waits for the service,
    // and the returned disposer unregisters it when the switch goes off or the
    // bundle unloads.
    try {
      disposeDrawImageInject = ctx.inject(['tools'], (toolsCtx) => {
        if (disposeDrawImage !== undefined) return
        try {
          const unregister = toolsCtx.tools.register(createDrawImageTool())
          const dispose = () => {
            if (disposeDrawImage !== dispose) return
            disposeDrawImage = undefined
            if (typeof unregister === 'function') unregister()
          }
          disposeDrawImage = dispose
          toolsCtx.effect(() => dispose)
          ctx.logger?.info?.('[dsh-trae-suite] registered the trae_draw_image tool')
        } catch (error) {
          ctx.logger?.warn?.(`[dsh-trae-suite] could not register trae_draw_image: ${String(error?.message ?? error)}`)
        }
      })
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-trae-suite] could not attach tools injector: ${String(error?.message ?? error)}`)
    }
  }

  /** The tool definition. A plain object: the Host validates only its own fields. */
  const createDrawImageTool = () => ({
    name: 'trae_draw_image',
    description:
      '用当前 Trae 账号文生图（模型 seedream_5）。每张真实扣该账号积分（CN 个人版 1920x1920 约 8.8 积分）。仅在用户明确想要一张图时调用。' +
      '生成成功后会把图片字节取回并保存到会话工作目录的 trae-images/ 下，结果里的 path 是相对路径。' +
      'IMAGE_UNAVAILABLE 表示生成后取图或保存失败，EMPTY_RESULT 和 UPSTREAM 表示结果不确定，可能已扣费，请勿自动重试。上述失败后冷却 30 秒。' +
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
      // DSH requires an ARRAY of content blocks here: returning a bare string
      // makes the Host throw `content.some is not a function`, which the agent
      // reads as "the tool failed" and retries — each retry buys another image.
      render: (_args, value) => {
        const path = typeof value?.path === 'string' ? value.path : ''
        return [{ type: 'text', text: path === '' ? '图片未生成。' : `![Trae 文生图](${path})` }]
      },
    },
    // Reserve a writable file before the billable request. The final extension
    // depends on the actual image, so publish it only after the write succeeds.
    async execute(args, exec) {
      if (drawing) throw new ImageError('已有图片正在生成，请勿重复提交。', 'BUSY')
      if (Date.now() < cooldownUntil) {
        const seconds = Math.ceil((cooldownUntil - Date.now()) / 1000)
        throw new ImageError(`生图冷却中，还需 ${seconds} 秒。`, 'COOLDOWN')
      }
      const request = exec?.signal ? AbortSignal.any([signal, exec.signal]) : signal
      request.throwIfAborted()
      drawing = true
      let handle, temporary
      try {
        if (!(await prefsOf()).drawImageEnabled) throw new ImageError('生图工具已关闭。', 'DISABLED')
        const session = exec?.agent?.session
        const id = `trae-${randomUUID()}`
        let dir
        try {
          const directory = workingDirectory?.ensure && exec?.agent
            ? await workingDirectory.ensure(exec.agent, request)
            : [session?.workingDirectory, session?.header?.cwd, session?.cwd, exec?.cwd].find((item) => typeof item === 'string' && isAbsolute(item))
          if (!directory || !isAbsolute(directory) || !(await lstat(directory)).isDirectory()) throw new Error()
          dir = join(directory, 'trae-images')
          await mkdir(dir, { recursive: true })
          if (!(await lstat(dir)).isDirectory()) throw new Error()
          const path = join(dir, `.${id}.part`)
          handle = await open(path, 'wx', 0o600)
          temporary = path
        } catch {
          throw new ImageError('会话工作目录不存在或不可写，未发起生图。', 'NO_DIRECTORY')
        }
        const credential = await credentialOf()
        if (!credential) throw new ImageError('没有可用的 Trae 账号，请检查授权和绑定。', 'NO_CREDENTIAL')
        const image = await generateImage({
          prompt: args?.prompt,
          size: args?.size,
          credential,
          identity: await identityOf(),
          buildHeaders,
          signal: request,
        })
        const name = `${id}.${extensionOf(image.mimeType)}`
        try {
          await handle.writeFile(image.bytes)
          await handle.close()
          handle = undefined
          await rename(temporary, join(dir, name))
          temporary = undefined
        } catch {
          throw new ImageError('图片已生成但未能保存，可能已扣费，请勿重复提交。', 'IMAGE_UNAVAILABLE')
        }
        invalidateLive()
        return {
          path: `trae-images/${name}`,
          size: image.size,
          prompt: image.prompt,
          model: image.model,
        }
      } catch (error) {
        const code = error instanceof ImageError ? error.code : undefined
        const wait = code === undefined ? 0 : cooldownAfter(code)
        if (wait > 0) {
          cooldownUntil = Date.now() + wait
          invalidateLive()
        }
        throw error
      } finally {
        if (handle) await handle.close().catch(() => {})
        if (temporary) await unlink(temporary).catch(() => {})
        drawing = false
      }
    },
  })
  //#endregion

  //#region auto check-in
  // Claim at most once per run, on the selected account only. Check the device
  // allowance on startup too: DSH may not have been open at midnight.
  let checkinTimer
  const runCheckin = async (timer) => {
    if (claiming || signal.aborted) return
    claiming = true
    try {
      const credential = await credentialOf()
      if (!credential) return
      const options = { identity: await identityOf(), signal }
      const status = await readCheckin(credential, options)
      if (timer !== checkinTimer || !status.enabled || status.checkedIn || status.didCheckedIn) return
      const result = await claimCheckin(credential, options)
      if (!result.claimed) ctx.logger?.info?.('[dsh-trae-suite] daily check-in declined')
    } catch {
      if (!signal.aborted) ctx.logger?.warn?.('[dsh-trae-suite] daily check-in unavailable')
    } finally {
      claiming = false
      invalidateLive()
    }
  }
  const syncCheckinTimer = (enabled) => {
    clearTimeout(checkinTimer)
    checkinTimer = undefined
    if (enabled !== true || signal.aborted) return
    const schedule = (initial) => {
      const next = new Date()
      next.setHours(24, 0, 0, 0)
      const spread = Math.floor(Math.random() * 20 * 60_000)
      const timer = checkinTimer = setTimeout(async () => {
        await runCheckin(timer)
        if (timer === checkinTimer && !signal.aborted) schedule(false)
      }, (initial ? 30_000 : next.getTime() - Date.now()) + spread)
      checkinTimer.unref?.()
    }
    schedule(true)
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
    llmCtx.effect(() => () => { providerState = 'waiting' })
    try {
      llmCtx.llm.registerAdapter(['trae'], adapter)
      providerState = 'ready'
      ctx.logger?.info?.('[dsh-trae-suite] registered the "trae" provider adapter')
      if (roster.models.length > 0) announceModels()
    } catch (error) {
      providerState = error?.code === 'DUPLICATE_ADAPTER' ? 'conflict' : 'failed'
      ctx.logger?.warn?.(`[dsh-trae-suite] trae registration: ${providerState}`)
    }
  })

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
      device: identityOf(),
      origin,
      log: (line) => ctx.logger?.info?.(line),
    })
    // DSH's own Host fence trusts the authorities given to `--trusted-host`;
    // the plugin's Origin fence must accept the same pages or every API call
    // made through a reverse proxy is refused. Read the service lazily so the
    // check never depends on startup ordering and degrades to loopback-only
    // when the Host does not provide it.
    const trustedHostsOf = () => {
      try {
        const startup = webCtx.get('webStartup')
        return Array.isArray(startup?.trustedHosts) ? startup.trustedHosts : []
      } catch {
        return []
      }
    }
    const disposeRoutes = registerRoutes(webCtx, flow, () => origin, trustedHostsOf)
    // The page's "refresh models" action needs the roster, and the roster needs
    // the flow's own file — one owner, so the button cannot refresh a stale one.
    flow.refreshRoster = refreshRoster
    flow.onSaved = (saved) => {
      if (signal.aborted) return
      store.reauthorized(saved.account.accountId)
      invalidateLive()
      announceModels()
      void refreshRoster(true)
    }
    flow.rosterSummary = () => ({ count: roster.models.length, catalogState, providerState })
    flow.settingsSnapshot = settingsSnapshot
    flow.settingsAction = settingsAction
    flow.usageSnapshot = usageSnapshot
    flow.composerSnapshot = composerSnapshot
    flow.checkinAction = checkinAction
    flow.testAccount = testAccount

    webCtx.effect(() => () => {
      try {
        disposeRoutes?.()
      } catch {}
    }, 'dsh-trae-suite: authorization routes')
  })

  /**
   * Restore the opt-in features when the plugin activates.
   *
   * Read from the preference file rather than the config, so a change takes
   * effect without a restart: toggling the draw-image switch registers or
   * removes the tool right away.
   */
  ctx.effect(() => {
    void (async () => {
      try {
        const prefs = await prefsOf()
        if (signal.aborted) return
        syncDrawImageTool(prefs.drawImageEnabled)
        syncCheckinTimer(prefs.autoCheckin)
      } catch (error) {
        ctx.logger?.warn?.(`[dsh-trae-suite] failed to restore opt-in features: ${publicError(error)}`)
      }
    })()
    return () => {
      lifetime.abort()
      syncDrawImageTool(false)
      syncCheckinTimer(false)
    }
  }, 'dsh-trae-suite: opt-in features')
}
