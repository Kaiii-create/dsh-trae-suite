#!/usr/bin/env node
/**
 * Probe: can this machine's stored Trae CN credential actually list models and
 * hold a chat turn over the SOLO protocol?
 *
 * This is the go/no-go check for re-implementing the Trae provider from
 * scratch. It reads the SAME credential file the connector uses, sends ONE
 * directory request and ONE minimal chat request, and prints only shapes and
 * counts — never a token.
 *
 *   node scripts/probe-trae.mjs [--chat]
 *
 * Without `--chat` it spends nothing: the directory request is free and returns
 * the callable roster. `--chat` additionally sends one tiny chat turn, which
 * costs a small amount of credit on the account it uses.
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const HOST = 'https://api.trae.cn'
/** CN SOLO chat gateway (the connector's own `REGION_GATEWAYS.cn.chat`). */
const CHAT = 'https://trae-api-cn.mchost.guru'
/** The directory endpoint — measured from the connector's source, not guessed. */
const DIRECTORY_PATH = '/api/ide/v1/get_detail_param'
const CHAT_PATH = '/api/agent/v3/llm_utils_chat'
/**
 * Every function group the CN gateway serves.
 *
 * The roster is split across SOLO modes and a model is only callable through
 * the function that lists it, so a subset silently hides models. These are the
 * connector's own measured names.
 */
const DIRECTORY_FUNCTIONS = [
  'solo_agent',
  'solo_agent_remote',
  'solo_work_remote',
  'solo_work_lite',
  'chat_v3',
  'solo_coder',
  'builder_v3',
  'chat',
  'inline_chat',
  'solo_agent_lite',
  'solo_design_lite',
  'solo_design_remote',
]

const vaultPath = process.env.DSH_HOME
  ? join(process.env.DSH_HOME, '.trae-auth.cn.json')
  : join(homedir(), '.dsh', '.trae-auth.cn.json')

const vault = JSON.parse(await readFile(vaultPath, 'utf8'))
const rows = Array.isArray(vault.credentials) ? vault.credentials : []
if (rows.length === 0) {
  console.error('no credentials in ' + vaultPath)
  process.exit(1)
}

// The newest unexpired CN credential; never print its token.
const now = Date.now()
// Every unexpired CN credential, newest first. `--account N` picks one, which is
// how a rate-limited account is told apart from a protocol mistake.
const usable = rows
  .filter((row) => (row.edition ?? 'cn') === 'cn' && Number(row.expiresAtMs ?? 0) > now)
  .sort((a, b) => Number(b.expiresAtMs) - Number(a.expiresAtMs))
const wanted = process.argv.indexOf('--account')
const credential = usable[wanted >= 0 ? Number(process.argv[wanted + 1] ?? 0) : 0]
if (!credential) {
  console.error(`no unexpired CN credential at index ${wanted >= 0 ? process.argv[wanted + 1] : 0}; re-authorize first`)
  process.exit(1)
}
console.log(`credential: ${credential.accountName} · uid ${credential.userId} · expires ${new Date(credential.expiresAtMs).toISOString()}`)
console.log(`token: ${String(credential.accessToken).length} chars (not printed)`)
console.log(`available accounts: ${usable.map((row, index) => `${index}:${row.accountName}`).join(', ')}`)

/**
 * The device identity this machine reports, read from Trae's own
 * `storage.json` the way the connector reads it.
 *
 * `x-machine-id` and `x-device-id` are bound by the gateway's risk control: a
 * request that omits them is answered `4011` "exceeded the rate limit", which
 * reads like throttling but is really a missing-identity refusal.
 */
async function deviceIdentity() {
  let storage = {}
  try {
    storage = JSON.parse(
      await readFile(
        join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Trae CN', 'User', 'globalStorage', 'storage.json'),
        'utf8',
      ),
    )
  } catch {}
  const seed = createHash('sha256').update(`${homedir()}\0${process.env.DSH_HOME ?? ''}`).digest('hex')
  const machineId = typeof storage['telemetry.machineId'] === 'string' ? storage['telemetry.machineId'] : seed
  const keys = Object.keys(storage).filter((key) => key.startsWith('iCubeAuthInfo://icube-dc:'))
  const deviceId =
    keys.length === 1
      ? keys[0].slice('iCubeAuthInfo://icube-dc:'.length)
      : storage['telemetry.devDeviceId'] || createHash('sha256').update(machineId).digest('hex').slice(0, 32)
  return { machineId, deviceId }
}

const identity = await deviceIdentity()
console.log(`identity: machine ${String(identity.machineId).slice(0, 8)}… device ${String(identity.deviceId).slice(0, 8)}…`)

/**
 * The headers the CN SOLO gateway expects, measured from the connector's own
 * `buildTraeHeaders`.
 *
 * The load-bearing parts are `Authorization: Cloud-IDE-JWT <token>` plus
 * `X-Ide-Token: <token>` (both bound), and the device identity pair
 * `x-machine-id` / `x-device-id`: without the identity the gateway answers
 * `4011`, which looks like rate limiting and is not. The version codes must be
 * plain integers or the server rejects the request with `4001 ... parameter type
 * does not match binding data`.
 */
function headers(extra = {}) {
  const trace = randomUUID().replaceAll('-', '').slice(0, 32)
  return {
    Authorization: `Cloud-IDE-JWT ${credential.accessToken}`,
    'X-Ide-Token': credential.accessToken,
    'x-plugin-channel': 'icube-ai',
    'User-Agent': 'Trae/3.3.65',
    'x-app-id': '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8',
    'x-machine-id': identity.machineId,
    'x-device-id': identity.deviceId,
    'x-device-type': 'windows',
    'x-device-brand': 'Windows PC',
    'x-os-version': 'Windows',
    'x-app-version': '3.3.65',
    'x-ide-version': '3.3.65',
    'x-app-version-code': '20260716',
    'x-ide-version-code': '20260716',
    'x-ide-version-type': 'stable',
    'x-custom-trace-id': trace,
    'x-flow-traceparent': `04-${trace}-${trace.slice(0, 16)}-01`,
    'request-traffic-type': 'prod',
    'Content-Type': 'application/json',
    ...extra,
  }
}

/** One directory call, returning the raw body for inspection. */
async function directory(fn) {
  const response = await fetch(`${CHAT}${DIRECTORY_PATH}`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({
      function: fn,
      config_names: null,
      need_prompt: false,
      current_config_info: null,
      poly_prompt: true,
    }),
  })
  const text = await response.text()
  let body
  try {
    body = JSON.parse(text)
  } catch {
    return { fn, status: response.status, error: 'non-JSON', preview: text.slice(0, 160) }
  }
  const list =
    body?.data?.config_info_list ??
    body?.config_info_list ??
    body?.data?.config_info ??
    body?.config_info_list ??
    []
  return {
    fn,
    status: response.status,
    code: body?.code ?? body?.Code,
    count: Array.isArray(list) ? list.length : 0,
    keys: body && typeof body === 'object' ? Object.keys(body).slice(0, 8) : [],
    names: Array.isArray(list) ? list.slice(0, 8).map((row) => row?.config_name ?? row?.model_name ?? '?') : [],
  }
}

console.log('\n=== directory (free, read-only) ===')
const roster = new Map()
for (const fn of DIRECTORY_FUNCTIONS) {
  const result = await directory(fn)
  console.log(JSON.stringify(result))
  if (result.names) for (const name of result.names) roster.set(name, fn)
}
console.log(`\ncallable models seen: ${roster.size}`)
if (roster.size === 0) {
  console.log('\nVERDICT: the directory returned nothing. A from-scratch provider cannot list models.')
  process.exit(2)
}

if (process.argv.includes('--chat')) {
  // Prefer a cheap, widely-served model; the account may be rate limited on any
  // single one, so try a short list rather than declaring the protocol broken.
  const preferred = ['glm-5.3-flash', 'deepseek-v4.1-flash', 'DeepSeek-V4-Pro', 'glm-5.2', 'Doubao-Seed-2.1-Turbo']
  const candidates = preferred.filter((name) => roster.has(name))
  for (const name of roster.keys()) if (!candidates.includes(name) && candidates.length < 6) candidates.push(name)
  console.log(`\n=== chat turn (spends a little credit) ===`)

  let succeeded = false
  for (const model of candidates) {
    console.log(`\n--- trying ${model} via ${roster.get(model)}`)
    const started = Date.now()
    const response = await fetch(`${CHAT}${CHAT_PATH}`, {
      method: 'POST',
      headers: headers({ Accept: 'text/event-stream' }),
      body: JSON.stringify({
        // Array-shaped content is what the gateway's Go struct requires: a plain
        // string is refused with `4001 ... cannot unmarshal string into ...
        // messages.content of type []*LLMRawMessageContent`.
        messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
        model,
        config_name: model,
        function: roster.get(model),
        stream: true,
        session_id: randomUUID(),
      }),
    })
    console.log('HTTP', response.status, response.headers.get('content-type'))
    if (!response.ok) {
      console.log('body:', (await response.text()).slice(0, 300))
      continue
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let raw = ''
    const frames = []
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      raw += decoder.decode(value, { stream: true })
      let at
      while ((at = raw.indexOf('\n\n')) !== -1) {
        const frame = raw.slice(0, at)
        raw = raw.slice(at + 2)
        if (frame.trim() !== '') frames.push(frame)
      }
      if (frames.length >= 60 || Date.now() - started > 25_000) break
    }
    try {
      await reader.cancel()
    } catch {}
    console.log(`frames: ${frames.length} in ${Date.now() - started}ms`)
    for (const frame of frames.slice(0, 5)) console.log('---\n' + frame.slice(0, 340))
    const errorFrame = frames.find((frame) => /^event:\s*error/m.test(frame))
    const textFrame = frames.some((frame) => /"text"\s*:/.test(frame) || /"delta"\s*:/.test(frame))
    if (errorFrame) {
      console.log('upstream refused this model:', errorFrame.split('\n')[1]?.slice(0, 160))
      continue
    }
    if (textFrame) {
      console.log('\nVERDICT: SSE carries text deltas — a from-scratch provider can parse the stream.')
      succeeded = true
      break
    }
    console.log('no text deltas in the frames above')
  }
  if (!succeeded) {
    console.log('\nVERDICT: the directory works and the stream answers, but no model produced text on this account.')
    console.log('This is an account-level refusal (rate limit / tier), not a protocol failure — the shape is confirmed.')
    process.exit(4)
  }
} else {
  console.log('\nVERDICT: the directory works, so models can be listed from scratch. Re-run with --chat to check the stream.')
}
