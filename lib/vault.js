/**
 * The credential vault: reading, merging and atomically writing the file
 * `dsh-connect-trae` reads.
 *
 * Kept free of Cordis and of the Config schema so it can be exercised directly
 * by `scripts/self-test.mjs` against a temporary directory.
 */
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

/** The only host a CN credential may name. */
export const AUTH_HOST = 'https://api.trae.cn'

/** A refusal whose message is safe to show the user verbatim. */
export class UserError extends Error {}

export const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
export const fail = (message) => {
  throw new UserError(message)
}

/**
 * A thrown value, reduced to something safe to display.
 *
 * Only a `UserError` message is trusted: it was written by this code and never
 * carries a token. Anything else becomes a generic sentence plus an error code,
 * because an upstream body may echo the credential it rejected.
 */
export const publicError = (error) =>
  error instanceof UserError
    ? error.message
    : `操作失败${error?.code ? `（${String(error.code).replace(/[^A-Z0-9_]/g, '')}）` : ''}，未显示任何 Token。请重试。`

export const cleanName = (value) =>
  String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .slice(0, 120)

/** A timestamp in milliseconds from a number, a seconds number, or a date string. */
export function timeMs(value) {
  if (value === undefined || value === null || value === '') return 0
  const number = Number(value)
  const result = Number.isFinite(number) ? (number < 1e11 ? number * 1000 : number) : Date.parse(String(value))
  return Number.isFinite(result) && result > 0 ? result : 0
}

export function parseObject(text, label) {
  if (!text) return {}
  try {
    const parsed = JSON.parse(text)
    if (!object(parsed)) throw new Error()
    return parsed
  } catch {
    return fail(`${label}格式不正确；未写入账号文件。`)
  }
}

/**
 * The account id this credential is filed under.
 *
 * MUST stay byte-identical to `traeAccountId` in `dsh-connect-trae`
 * (`sha256('<edition>\0<userId>')` sliced to 24 hex characters). The merge is
 * keyed on it, so a different formula would append a second row for an account
 * that already exists instead of updating it, and the pool would then hold two
 * copies of one account with different expiry times.
 */
export function accountKey(row) {
  return createHash('sha256').update(`${row.edition ?? 'cn'}\0${row.userId || row.accountName || 'unknown'}`).digest('hex').slice(0, 24)
}

/** The token-free projection the settings page and the API return. */
export function accountSummary(row) {
  return {
    accountId: accountKey(row),
    accountName: cleanName(row.accountName || row.userId || '未命名账号'),
    userId: String(row.userId || ''),
    expiresAtMs: row.expiresAtMs || 0,
    ...(row.refreshExpiresAtMs ? { refreshExpiresAtMs: row.refreshExpiresAtMs } : {}),
  }
}

/**
 * The credential file this bundle writes.
 *
 * Resolved exactly the way `dsh-connect-trae` resolves its own copy, so the two
 * plugins cannot drift apart: `DSH_HOME` (else `~/.dsh`) plus
 * `.trae-auth.cn.json`.
 */
export function resolveAuthFile(configured) {
  const explicit = typeof configured === 'string' ? configured.trim() : ''
  if (explicit !== '') return resolve(explicit)
  const home = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== '' ? process.env.DSH_HOME : join(homedir(), '.dsh')
  return resolve(join(home, '.trae-auth.cn.json'))
}

/**
 * Read the credential file, accepting both layouts the sibling plugin accepts.
 *
 * A version-1 document (`credential: {...}`) is upgraded in memory to the
 * version-2 array shape on write, which is what the sibling does too. A file
 * this build cannot parse is a hard stop, never an empty base: merging onto
 * "empty" would erase every account the file already holds.
 */
export async function loadVault(filename) {
  let bytes
  try {
    bytes = await readFile(filename)
  } catch (error) {
    if (error.code === 'ENOENT') return { bytes: null, document: { version: 2, credentials: [] } }
    throw error
  }
  if (bytes.length > 16 * 1024 * 1024) fail('现有账号文件过大，已停止，未改动原文件。')
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
    fail('现有账号文件含 UTF-8 BOM，插件可能无法读取。为保护其他账号，本工具拒绝覆盖。')
  const document = parseObject(bytes.toString('utf8'), '现有账号文件')
  if (document.version === 1 && object(document.credential)) {
    const { credential, ...rest } = document
    return { bytes, document: { ...rest, version: 2, credentials: [credential] } }
  }
  if (document.version !== 2 || !Array.isArray(document.credentials) || document.credentials.some((row) => !object(row)))
    fail('现有账号文件结构无法安全合并；原文件未改动。')
  return { bytes, document }
}

/**
 * Run `operation` while holding the file's `.lock`, using the same `wx` + PID
 * protocol as `@deepseek-ai/dsh-atomic-write`.
 *
 * A leftover lock is never stolen: the sibling plugin may hold it, and stealing
 * would let two writers interleave and drop an account. The wait is bounded, and
 * a timeout is a refusal the user can retry rather than a corrupted file.
 */
export async function withVaultLock(filename, operation) {
  const lockPath = `${filename}.lock`
  const record = `${process.pid}\n`
  const deadline = Date.now() + 10_000
  for (;;) {
    let handle
    try {
      handle = await open(lockPath, 'wx', 0o600)
    } catch (error) {
      if (!['EEXIST', 'EPERM'].includes(error.code)) throw error
      if (Date.now() >= deadline) fail('账号文件正被其他程序锁定，未写入。请稍后重试。')
      await delay(80)
      continue
    }
    try {
      await handle.writeFile(record)
    } finally {
      await handle.close()
    }
    break
  }
  try {
    return await operation()
  } finally {
    if ((await readFile(lockPath, 'utf8').catch(() => '')) === record) await unlink(lockPath).catch(() => {})
  }
}

/** Replace a file atomically, retrying the Windows rename that antivirus delays. */
export async function atomicReplace(filename, text) {
  const target = resolve(filename)
  const temp = `${target}.auth-${process.pid}-${randomBytes(8).toString('hex')}.tmp`
  if (dirname(temp) !== dirname(target)) fail('临时文件路径校验失败。')
  let created = false
  try {
    const handle = await open(temp, 'wx', 0o600)
    created = true
    try {
      await handle.writeFile(text, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(temp, target)
        break
      } catch (error) {
        if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 8) throw error
        await delay(Math.min(20 * 2 ** attempt, 200))
      }
    }
  } finally {
    if (created)
      await unlink(temp).catch((error) => {
        if (error.code !== 'ENOENT') throw error
      })
  }
}

/**
 * Merge ONE credential into the file and verify the result.
 *
 * The backup is taken before the write and keeps the original bytes exactly, so
 * a wrong account is recoverable by copying it back. The read-back check exists
 * because a write that silently landed elsewhere (a redirected `DSH_HOME`, a
 * second profile) would otherwise look like success while the sibling plugin
 * keeps reading the old file.
 */
export async function mergeCredential(filename, credential, previous) {
  filename = resolve(filename)
  if (
    !credential?.accessToken ||
    !credential?.refreshToken ||
    credential.edition !== 'cn' ||
    credential.host !== AUTH_HOST ||
    !credential.userId
  )
    fail('待保存凭据不完整。')
  if (credential.expiresAtMs <= Date.now() + 30_000) fail('待保存凭据已过期，请重新授权。')
  await mkdir(dirname(filename), { recursive: true, mode: 0o700 })
  return withVaultLock(filename, async () => {
    const { bytes, document } = await loadVault(filename)
    const id = accountKey(credential)
    const index = document.credentials.findIndex((row) => accountKey(row) === id)
    const updated = index !== -1
    const existing = document.credentials[index]
    // A late refresh must not replace a new sign-in or resurrect a removed row.
    if (previous && (!existing || previous.accessToken !== existing.accessToken || previous.refreshToken !== existing.refreshToken))
      fail('账号已发生变化，请重新选择。')
    // Preserve the default (first) billing account when its token rotates.
    const credentials = document.credentials.filter((row) => accountKey(row) !== id)
    credentials.splice(updated ? index : credentials.length, 0, credential)
    const merged = { ...document, version: 2, credentials }
    const backup = bytes
      ? `${filename}.before-auth-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}`
      : null
    if (backup) {
      const handle = await open(backup, 'wx', 0o600)
      try {
        await handle.writeFile(bytes)
        await handle.sync()
      } finally {
        await handle.close()
      }
    }
    await atomicReplace(filename, `${JSON.stringify(merged, null, 2)}\n`)
    const result = await loadVault(filename)
    if (!result.document.credentials.some((row) => accountKey(row) === id && row.accessToken === credential.accessToken))
      fail('写入后的校验失败，请勿重复导入，先反馈此提示。')
    return { count: merged.credentials.length, updated, backup, account: accountSummary(credential) }
  })
}

/** Every account already in the file, as token-free rows. */
export async function listAccounts(filename) {
  const { document } = await loadVault(filename)
  return document.credentials.map((row) => ({
    ...accountSummary({ ...row, edition: row.edition ?? 'cn' }),
    expiresAtMs: timeMs(row.expiresAtMs ?? row.expiredAt),
  }))
}
