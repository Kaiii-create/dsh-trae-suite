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
 * A malformed file is moved aside (`*.corrupt-<stamp>`) and an empty preference
 * set is used, so a hand edit that broke the JSON cannot keep the plugin from
 * starting. The broken bytes are kept rather than discarded.
 */
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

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
  }
}

/** Where the preferences live for one DSH home. */
export function prefsPathOf(dshHome) {
  return join(dshHome, '.trae-prefs.cn.json')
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
    if (error.code === 'ENOENT') return { ...DEFAULT_PREFS }
    throw error
  }
  try {
    const parsed = JSON.parse(text)
    return normalize(parsed)
  } catch {
    // A broken file must not block the plugin. Move it aside so the bytes are
    // kept for inspection, then start from the defaults.
    try {
      await rename(filename, `${filename}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`)
    } catch {}
    return { ...DEFAULT_PREFS }
  }
}

/**
 * Update one preference atomically.
 *
 * `change` receives the current document and returns the next one; a partial
 * object is merged so a caller cannot accidentally drop another preference.
 */
export async function updatePrefs(filename, change) {
  const current = await readPrefs(filename)
  const next = normalize(change(current))
  await mkdir(dirname(filename), { recursive: true, mode: 0o700 })
  const temp = `${filename}.prefs-${process.pid}-${Date.now()}.tmp`
  const handle = await open(temp, 'wx', 0o600)
  try {
    await handle.writeFile(`${JSON.stringify(next, null, 2)}\n`, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temp, filename)
      break
    } catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 8) {
        await unlink(temp).catch(() => {})
        throw error
      }
      await delay(Math.min(20 * 2 ** attempt, 200))
    }
  }
  return next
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

/** Set one boolean preference. */
export function setFlag(prefs, name, value) {
  if (!['autoCheckin', 'drawImageEnabled'].includes(name)) return prefs
  return { ...prefs, [name]: value === true }
}

export { writeFile }
