/**
 * This machine's Trae identity.
 *
 * WHY THIS FILE EXISTS AT ALL
 * The SOLO gateway's risk control binds a request to a device. Get the device id
 * wrong and the answer is `4011` "your requests have exceeded the rate limit" —
 * a throttling message for what is really "this device is not the one on the
 * account". That cost hours to find, so the selection rule is written down here
 * and tested, rather than inlined at the call site.
 *
 * THE RULE, AND WHY IT IS NOT "telemetry.devDeviceId"
 * A real Trae install carries TWO `iCubeAuthInfo://icube-dc:` entries: a numeric
 * `did`/`rdid` and an `aha-`-prefixed `ldid`. Upstream judges the NUMERIC one;
 * sending the `aha` value is refused, and so is the telemetry UUID. The order
 * below is therefore:
 *
 *   1. exactly one NUMERIC entry  -> use it (the did/rdid; an `aha` beside it is ignored)
 *   2. otherwise, exactly one entry of ANY shape -> use it (a machine carrying
 *      only an `aha` entry keeps its identity)
 *   3. zero or several with no single numeric winner -> `telemetry.devDeviceId`
 *   4. nothing readable -> a stable hash of this machine
 *
 * Steps 1-3 are the connector's own `canonicalDeviceCenterEntry` rule, kept
 * identical on purpose: a browser authorization and a desktop sign-in must look
 * like the same device to the gateway, or the account works in one place and is
 * throttled in the other.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { cpus, homedir, release, userInfo } from 'node:os'
import { dirname, join } from 'node:path'

/** The `iCubeAuthInfo` key prefix carrying a device-center identity. */
const ICUBE_DC_PREFIX = 'iCubeAuthInfo://icube-dc:'

/** Every Trae install that stores a sign-in, newest generation first. */
const APP_NAMES = {
  cn: ['Trae CN'],
  solo: ['TRAE SOLO CN'],
}

/**
 * The `storage.json` candidates for this platform.
 *
 * Only the CN and SOLO CN builds are listed: those are the ones whose accounts
 * this plugin can serve, and a candidate that does not exist is skipped rather
 * than guessed at.
 */
export function storageCandidates(platform = process.platform, home = homedir(), env = process.env) {
  const candidates = []
  if (platform === 'win32') {
    const roaming = env.APPDATA || join(home, 'AppData', 'Roaming')
    for (const [edition, names] of Object.entries(APP_NAMES))
      for (const name of names) candidates.push({ edition, path: join(roaming, name, 'User', 'globalStorage', 'storage.json') })
  } else if (platform === 'darwin') {
    const support = join(home, 'Library', 'Application Support')
    for (const [edition, names] of Object.entries(APP_NAMES))
      for (const name of names) candidates.push({ edition, path: join(support, name, 'User', 'globalStorage', 'storage.json') })
  } else {
    const config = env.XDG_CONFIG_HOME || join(home, '.config')
    for (const [edition, names] of Object.entries(APP_NAMES))
      for (const name of names) candidates.push({ edition, path: join(config, name, 'User', 'globalStorage', 'storage.json') })
  }
  return candidates
}

/** A non-empty trimmed string, or `undefined`. */
const nonEmpty = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined)

/**
 * The one canonical device-center entry of an install.
 *
 * Returns the entry whose suffix upstream actually judges, or `undefined` when
 * no single entry can be identified. See the header comment for the order and
 * the reason for each step.
 */
export function canonicalDeviceCenterEntry(storage) {
  const entries = Object.keys(storage)
    .filter((key) => key.startsWith(ICUBE_DC_PREFIX))
    .map((key) => key.slice(ICUBE_DC_PREFIX.length))
    .filter((suffix) => suffix !== '')
  const numeric = entries.filter((suffix) => /^\d+$/.test(suffix))
  if (numeric.length === 1) return numeric[0]
  if (entries.length === 1) return entries[0]
  return undefined
}

/**
 * The persisted build version, normalised to what the gateway binds.
 *
 * `iCubeLastVersion` is a dotted build string (this machine stores
 * `2.3.113839`), and the gateway binds `x-app-version-code` as a NUMBER: sending
 * the dotted form is refused with `4001 ... parameter type does not match
 * binding data`. A non-numeric value therefore falls back to a fixed numeric
 * code, which is the only thing that binds.
 */
export const VERSION_CODE_FALLBACK = '20260716'
export function normalizeVersionCode(buildVersion) {
  const trimmed = nonEmpty(buildVersion)
  if (trimmed === undefined) return VERSION_CODE_FALLBACK
  return /^\d+$/.test(trimmed) ? trimmed : VERSION_CODE_FALLBACK
}

/** Read the app version from the install's own `product.json`, if present. */
async function readAppVersion(platform, edition, home, env) {
  const paths = []
  if (platform === 'win32') {
    const roots = [env.LOCALAPPDATA, join(home, 'AppData', 'Local')].filter((value) => typeof value === 'string' && value !== '')
    for (const root of roots)
      for (const name of APP_NAMES[edition] ?? [])
        paths.push(join(root, 'Programs', name, 'resources', 'app', 'product.json'))
  } else if (platform === 'darwin') {
    for (const name of APP_NAMES[edition] ?? [])
      paths.push(join('/Applications', `${name}.app`, 'Contents', 'Resources', 'app', 'product.json'))
  }
  for (const path of paths) {
    try {
      const product = JSON.parse(await readFile(path, 'utf8'))
      const version = nonEmpty(product['appVersion'])
      if (version !== undefined) return version
    } catch {}
  }
  return undefined
}

/**
 * Read one install's identity.
 *
 * Throws when the file exists but carries no stable machine identity: a request
 * without one is throttled, and failing loudly here is better than sending a
 * request that will be refused for a reason that looks unrelated.
 */
export async function readIdentity(candidate, options = {}) {
  const platform = options.platform ?? process.platform
  const home = options.home ?? homedir()
  const env = options.env ?? process.env
  const storage = JSON.parse(await readFile(candidate.path, 'utf8'))
  const telemetryMachine = nonEmpty(storage['telemetry.machineId'])
  const machineId = telemetryMachine
  if (machineId === undefined) throw new Error(`Trae ${candidate.edition} has no stable machine identity`)

  const deviceId =
    canonicalDeviceCenterEntry(storage) ??
    nonEmpty(storage['telemetry.devDeviceId']) ??
    createHash('sha256').update(machineId).digest('hex').slice(0, 32)

  const buildVersion = nonEmpty(storage['iCubeLastVersion'])
  const appVersion = await readAppVersion(platform, candidate.edition, home, env)
  let username
  try {
    username = nonEmpty(userInfo().username)
  } catch {}
  const cpu = cpus()[0]?.model?.split(' ')[0]

  return {
    edition: candidate.edition,
    machineId,
    deviceId,
    ...(appVersion === undefined ? {} : { appVersion }),
    ...(buildVersion === undefined ? {} : { buildVersion }),
    platform,
    ...(username === undefined ? {} : { deviceName: username }),
    ...(cpu === undefined ? {} : { deviceCpu: cpu }),
    deviceBrand: platform === 'darwin' ? nonEmpty(env.TRAE_DEVICE_BRAND) : undefined,
    osVersion: `${platform === 'darwin' ? 'macOS' : platform === 'win32' ? 'Windows' : platform} ${release()}`,
  }
}

/**
 * The identity for this machine, or a stable fallback.
 *
 * The fallback exists so the plugin still starts on a machine with no readable
 * Trae install — authorization does not need the desktop app. A fallback
 * identity will be throttled for chat, which is the honest outcome: it is not
 * the device on any account.
 */
export async function resolveIdentity(options = {}) {
  const candidates = storageCandidates(options.platform, options.home, options.env)
  const failures = []
  for (const candidate of candidates) {
    try {
      return { identity: await readIdentity(candidate, options), source: candidate.path }
    } catch (error) {
      const code = error?.code
      failures.push({ path: candidate.path, reason: code === 'ENOENT' ? 'missing' : String(error?.message ?? error) })
    }
  }
  const seed = createHash('sha256').update(`${options.home ?? homedir()}\0${process.env.DSH_HOME ?? ''}`).digest('hex')
  return {
    identity: {
      edition: 'cn',
      machineId: seed,
      deviceId: createHash('sha256').update(`device\0${seed}`).digest('hex').slice(0, 32),
      platform: options.platform ?? process.platform,
    },
    source: undefined,
    failures,
    fallback: true,
  }
}

/**
 * The headers every Trae request carries.
 *
 * Both `Authorization` and `X-Ide-Token` are bound: a request carrying only the
 * first is answered 500, which reads as a server fault. `x-machine-id` and
 * `x-device-id` are the risk-control binding, and the version codes must be
 * numeric (see {@link normalizeVersionCode}).
 */
export function buildHeaders(credential, identity, options = {}) {
  const trace = (options.requestId ?? randomHex()).replaceAll('-', '').slice(0, 32)
  const versionCode = normalizeVersionCode(identity.buildVersion)
  return {
    Authorization: `Cloud-IDE-JWT ${credential.accessToken}`,
    'X-Ide-Token': credential.accessToken,
    'x-plugin-channel': 'icube-ai',
    'User-Agent': `Trae/${identity.appVersion ?? identity.buildVersion ?? 'unknown'}`,
    'x-app-id': options.appId ?? '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8',
    'x-machine-id': identity.machineId,
    'x-device-id': identity.deviceId,
    'x-device-type': identity.platform === 'darwin' ? 'mac' : identity.platform === 'win32' ? 'windows' : identity.platform,
    ...(identity.deviceBrand === undefined ? {} : { 'x-device-brand': identity.deviceBrand }),
    ...(identity.deviceCpu === undefined ? {} : { 'x-device-cpu': identity.deviceCpu }),
    ...(identity.osVersion === undefined ? {} : { 'x-os-version': identity.osVersion }),
    ...(identity.appVersion === undefined ? {} : { 'x-app-version': identity.appVersion, 'x-ide-version': identity.appVersion }),
    'x-app-version-code': versionCode,
    'x-ide-version-code': versionCode,
    'x-ide-version-type': 'stable',
    'x-custom-trace-id': trace,
    'x-flow-traceparent': `04-${trace}-${trace.slice(0, 16)}-01`,
    'request-traffic-type': 'prod',
    'Content-Type': 'application/json',
    ...(options.accept === undefined ? {} : { Accept: options.accept }),
  }
}

/** A random hex string, without pulling in a UUID format where none is needed. */
function randomHex() {
  return createHash('sha256')
    .update(`${Date.now()}\0${Math.random()}\0${process.pid}`)
    .digest('hex')
    .slice(0, 32)
}
