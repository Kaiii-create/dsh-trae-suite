/**
 * The plugin's own preferences: enabled models, pool policy, the two opt-in
 * switches.
 *
 * WHY A SEPARATE FILE AND NOT THE PLUGIN CONFIG
 * The Loader reconciles a plugin's config by re-running `apply` for an ordinary
 * field, so writing "which models I enabled" through `configEditor.edit()` would
 * restart the provider every time the user ticked a checkbox — and a restart
 * drops the in-flight authorization flow and the cached model roster. These
 * preferences change often and are read on every call, so they live in a small
 * JSON file the plugin owns, read fresh on each use.
 *
 * WHERE IT LIVES AND WHY IT IS NOT A CREDENTIAL FILE
 * `$DSH_HOME/.trae-prefs.cn.json`, beside the credential copy the way the
 * connector keeps its own state. It holds NO token: only ids, booleans and a
 * bound account id. The credential file stays the single place a token lives.
 *
 * WHAT HAPPENS WHEN IT IS CORRUPT
 * Preserve a malformed file and pause billing. Falling back to defaults could
 * silently charge a different account. The host can still register the plugin.
 */
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { atomicReplace, fail, withVaultLock } from './vault.js'

/** The defaults a fresh install starts from. */
export const DEFAULT_PREFS = {
  version: 1,
  /** Empty = the curated common set (see catalog.js). */
  enabledModelIds: [],
  /** Off: switching accounts changes who is billed. */
  pool: { enabled: false, autoSelect: true, memberAccountIds: [] },
  /** Both opt-in: one spends no credit, the other changes account state. */
  autoCheckin: false,
  drawImageEnabled: false,
  /** Show live Trae CN credits in the composer row by default. */
  showPoints: true,
  /** Where the credits readout sits: 'composer' (input row) or 'stats' (bottom dock). */
  creditPosition: 'composer',
}

/** A shallow, defensive read of one preference document. */
function normalize(raw) {
  const value = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const pool = value.pool !== null && typeof value.pool === 'object' && !Array.isArray(value.pool) ? value.pool : {}
  return {
    version: 1,
    enabledModelIds: Array.isArray(value.enabledModelIds)
      ? [...new Set(value.enabledModelIds.filter((id) => typeof id === 'string'))]
      : [],
    pool: {
      enabled: pool.enabled === true,
      autoSelect: pool.autoSelect !== false,
      memberAccountIds: Array.isArray(pool.memberAccountIds)
        ? [...new Set(pool.memberAccountIds.filter((id) => typeof id === 'string'))]
        : [],
      ...(typeof pool.accountId === 'string' && pool.accountId !== '' ? { accountId: pool.accountId } : {}),
    },
    autoCheckin: value.autoCheckin === true,
    drawImageEnabled: value.drawImageEnabled === true,
    showPoints: value.showPoints !== false,
    creditPosition: value.creditPosition === 'stats' ? 'stats' : 'composer',
  }
}

/** Where the preferences live for one DSH home. */
export function prefsPathOf(dshHome) {
  return join(dshHome, '.trae-prefs.cn.json')
}

/** Where the local model catalog cache lives for one DSH home. */
export function catalogPathOf(dshHome) {
  return join(dshHome, '.trae-catalog.cn.json')
}

/** Read the cached CN model catalog, or empty when missing/corrupt. */
export async function readCatalogCache(filename) {
  try {
    const parsed = JSON.parse(await readFile(filename, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.models)) {
      return { models: [], updatedAtMs: 0 }
    }
    const seen = new Set()
    const models = parsed.models.filter(
      (entry) =>
        entry !== null &&
        typeof entry === 'object' &&
        typeof entry.id === 'string' &&
        entry.id !== '' &&
        typeof entry.name === 'string' &&
        entry.name !== '' &&
        typeof entry.function === 'string' &&
        entry.function !== '' && !seen.has(entry.id) && seen.add(entry.id),
    )
    const updatedAtMs = typeof parsed.updatedAtMs === 'number' && Number.isFinite(parsed.updatedAtMs) ? parsed.updatedAtMs : 0
    return { models, updatedAtMs }
  } catch {
    return { models: [], updatedAtMs: 0 }
  }
}

/** Persist the CN model catalog atomically so cold starts populate the picker immediately. */
export async function writeCatalogCache(filename, models) {
  const payload = {
    version: 1,
    updatedAtMs: Date.now(),
    models: (Array.isArray(models) ? models : []).map((model) => ({
      id: model.id,
      name: model.name,
      function: model.function,
      ...(typeof model.contextWindow === 'number' ? { contextWindow: model.contextWindow } : {}),
      ...(typeof model.creditMultiplier === 'number' ? { creditMultiplier: model.creditMultiplier } : {}),
      multimodal: model.multimodal === true,
    })),
  }
  await mkdir(dirname(filename), { recursive: true, mode: 0o700 })
  await atomicReplace(filename, `${JSON.stringify(payload, null, 2)}\n`)
  return payload
}

/**
 * The preferences, read fresh.
 *
 * Read on every call on purpose: the settings page writes this file while a
 * request may be in flight, and a cached copy would keep serving the old
 * selection until a restart. The file is tiny, so the cost is a single stat and
 * read.
 */
export async function readPrefs(filename) {
  let text
  try {
    text = await readFile(filename, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return normalize(DEFAULT_PREFS)
    throw error
  }
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || (parsed.version !== undefined && parsed.version !== 1)) throw new Error()
    const pool = parsed.pool
    if (pool !== undefined && (!pool || typeof pool !== 'object' || Array.isArray(pool) ||
      (pool.enabled !== undefined && typeof pool.enabled !== 'boolean') ||
      (pool.autoSelect !== undefined && typeof pool.autoSelect !== 'boolean') ||
      (pool.accountId !== undefined && typeof pool.accountId !== 'string') ||
      (pool.memberAccountIds !== undefined && (!Array.isArray(pool.memberAccountIds) || pool.memberAccountIds.some((id) => typeof id !== 'string' || !id))))) throw new Error()
    return normalize(parsed)
  } catch {
    fail('Trae 偏好设置无效，已暂停计费。请检查 .trae-prefs.cn.json 的版本、格式和账号池配置，原文件未改动。')
  }
}

/**
 * Update one preference atomically.
 *
 * Lock the entire read-modify-write; an atomic rename alone loses concurrent
 * updates from the composer and settings (including across processes).
 */
export async function updatePrefs(filename, change) {
  await mkdir(dirname(filename), { recursive: true, mode: 0o700 })
  return withVaultLock(filename, async () => {
    const next = normalize(change(await readPrefs(filename)))
    await atomicReplace(filename, `${JSON.stringify(next, null, 2)}\n`)
    return next
  })
}

/** Write the whole preference document. */
export async function writePrefs(filename, prefs) {
  return updatePrefs(filename, () => prefs)
}

/**
 * Toggle one model id.
 *
 * The first toggle on an unconfigured selection starts from the CURATED set
 * rather than from an empty list: the user is adjusting the default, not
 * choosing from 90 rows, so the box they tick sits beside the ones they were
 * already being offered.
 */
export function toggleModel(prefs, id, offeredIds) {
  const current =
    prefs.enabledModelIds.length > 0 ? prefs.enabledModelIds : offeredIds
  const next = current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id]
  return { ...prefs, enabledModelIds: next }
}

/** Set the model selection outright (the "enable these" action). */
export function setModels(prefs, ids) {
  return { ...prefs, enabledModelIds: [...new Set(ids.filter((id) => typeof id === 'string'))] }
}

/** Set the pool policy. */
export function setPool(prefs, patch) {
  return { ...prefs, pool: { ...prefs.pool, ...patch } }
}

/** Set one preference flag. */
export function setFlag(prefs, name, value) {
  if (name === 'creditPosition') return { ...prefs, creditPosition: value === 'stats' ? 'stats' : 'composer' }
  if (!['autoCheckin', 'drawImageEnabled', 'showPoints'].includes(name)) return prefs
  return { ...prefs, [name]: value === true }
}
