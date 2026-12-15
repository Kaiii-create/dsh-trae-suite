/**
 * Token usage, accumulated per account and per day.
 *
 * WHY THIS EXISTS
 * Trae reports the REAL token counts per turn in a `token_usage` SSE frame
 * (`prompt_tokens`, `completion_tokens`, `total_tokens`, `reasoning_tokens`,
 * `cache_read_input_tokens`). DSH's own meter already records it per session,
 * but that does not answer "how many tokens did THIS Trae account spend", which
 * is what the settings page has to show when several accounts share one pool.
 *
 * WHERE IT LIVES
 * `$DSH_HOME/.trae-stats.cn.json` beside the credential file. No token ever
 * enters it: only account ids, counts and timestamps.
 *
 * WHAT HAPPENS WHEN IT IS CORRUPT
 * A file that cannot be parsed is moved aside and an empty ledger is used, the
 * same rule as the preferences: a broken counter must not keep the plugin from
 * starting.
 */
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

/** Today's date in the machine's own timezone, as `YYYY-MM-DD`. */
export function dayOf(ms = Date.now()) {
  const date = new Date(ms)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/** The statistics file beside the credential copy. */
export function statsPathOf(dshHome) {
  return join(dshHome, '.trae-stats.cn.json')
}

/** An empty ledger. */
export function emptyStats() {
  return { version: 1, accounts: {} }
}

const num = (value) => {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
}

/** One bucket with every counter the page shows. */
function emptyBucket() {
  return { requests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, totalTokens: 0 }
}

/** Add one usage sample to a bucket, in place. */
function addTo(bucket, usage) {
  bucket.requests += 1
  bucket.inputTokens += num(usage.inputTokens)
  bucket.outputTokens += num(usage.outputTokens)
  bucket.reasoningTokens += num(usage.reasoningTokens)
  bucket.cacheReadTokens += num(usage.cacheReadTokens)
  // Prefer the provider's total; fall back to the parts when it omitted one.
  bucket.totalTokens += num(usage.totalTokens) || num(usage.inputTokens) + num(usage.outputTokens)
}

/** Normalise a stored document defensively. */
function normalize(raw) {
  const value = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const accounts = value.accounts !== null && typeof value.accounts === 'object' && !Array.isArray(value.accounts) ? value.accounts : {}
  const out = emptyStats()
  for (const [id, row] of Object.entries(accounts)) {
    if (row === null || typeof row !== 'object') continue
    out.accounts[id] = {
      // The id travels INSIDE the row, so `statsTable` can carry it to the page
      // without knowing which ledger key it came from.
      accountId: id,
      accountName: typeof row.accountName === 'string' ? row.accountName : '',
      ...emptyBucket(),
      ...Object.fromEntries(Object.keys(emptyBucket()).map((key) => [key, num(row[key])])),
      lastAtMs: num(row.lastAtMs),
      byDay: row.byDay !== null && typeof row.byDay === 'object' && !Array.isArray(row.byDay) ? row.byDay : {},
    }
  }
  return out
}

/** Read the ledger; a corrupt file is set aside and an empty one returned. */
export async function readStats(filename) {
  let text
  try {
    text = await readFile(filename, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return emptyStats()
    throw error
  }
  try {
    return normalize(JSON.parse(text))
  } catch {
    try {
      await rename(filename, `${filename}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`)
    } catch {}
    return emptyStats()
  }
}

/** Write the ledger, replacing the file atomically. */
export async function writeStats(filename, stats) {
  await mkdir(dirname(filename), { recursive: true, mode: 0o700 })
  const temp = `${filename}.stats-${process.pid}-${Date.now()}.tmp`
  const handle = await open(temp, 'wx', 0o600)
  try {
    await handle.writeFile(`${JSON.stringify(stats, null, 2)}\n`, 'utf8')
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
  return stats
}

/**
 * Record one completed call.
 *
 * Serialised through a promise chain so two concurrent streams cannot both
 * read the same file and lose one increment. The write is a full replace of a
 * few hundred bytes, which is cheaper than the locking a shared store would
 * need and cannot interleave.
 */
export class StatsStore {
  constructor({ filename, log = () => {} }) {
    this.filename = filename
    this.log = log
    /** The serial queue: every update waits for the previous one. */
    this.queue = Promise.resolve()
  }

  /** Add one usage sample for one account. */
  record({ accountId, accountName, usage, atMs = Date.now() }) {
    const task = this.queue.then(async () => {
      if (accountId === undefined || usage === undefined) return
      const stats = await readStats(this.filename)
      const entry = stats.accounts[accountId] ?? {
        accountName: accountName ?? '',
        ...emptyBucket(),
        lastAtMs: 0,
        byDay: {},
      }
      if (accountName !== undefined && accountName !== '') entry.accountName = accountName
      addTo(entry, usage)
      entry.lastAtMs = atMs
      const day = dayOf(atMs)
      const bucket = entry.byDay[day] ?? emptyBucket()
      addTo(bucket, usage)
      entry.byDay[day] = bucket
      stats.accounts[accountId] = entry
      await writeStats(this.filename, stats)
    })
    // A failed write must not poison the queue for every later call.
    this.queue = task.catch((error) => this.log(`[stats] ${String(error?.message ?? error)}`))
    return this.queue
  }

  /** The whole ledger, for the settings page. */
  async snapshot() {
    await this.queue
    return readStats(this.filename)
  }
}

/** A page-shaped view of the ledger: per-account today and total. */
export function statsTable(stats, nowMs = Date.now()) {
  const today = dayOf(nowMs)
  const rows = Object.values(stats.accounts).map((row) => {
    const todayBucket = row.byDay?.[today] ?? emptyBucket()
    return {
      accountId: row.accountId,
      accountName: row.accountName,
      requests: row.requests,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      reasoningTokens: row.reasoningTokens,
      cacheReadTokens: row.cacheReadTokens,
      totalTokens: row.totalTokens,
      today: {
        requests: todayBucket.requests ?? 0,
        inputTokens: todayBucket.inputTokens ?? 0,
        outputTokens: todayBucket.outputTokens ?? 0,
        totalTokens: todayBucket.totalTokens ?? 0,
      },
      lastAtMs: row.lastAtMs,
    }
  })
  rows.sort((a, b) => b.totalTokens - a.totalTokens)
  return { day: today, rows }
}

export { writeFile }
