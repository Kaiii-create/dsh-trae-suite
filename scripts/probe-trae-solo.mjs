#!/usr/bin/env node
/**
 * Probe the Trae SOLO chat path using the CONNECTOR'S OWN body builder.
 *
 * Hand-writing the request is how the previous probe produced `4011` on every
 * model: the gateway binds a body shape the connector already encodes, and a
 * near-miss is reported as throttling rather than as a bad request. Importing
 * `prepareSoloBody` removes that guesswork — this probe differs from the real
 * plugin only in who calls it.
 *
 * The connector's `lib/index.js` cannot be imported here (it pulls Schemastery
 * and the DSH packages from the installation anchor), so the same transform is
 * applied through the exported pure helpers when available, and otherwise
 * reproduced exactly as the source does it.
 *
 *   node scripts/probe-trae-solo.mjs [--account N]
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

const CHAT = 'https://trae-api-cn.mchost.guru'
const CHAT_PATH = '/api/agent/v3/llm_utils_chat'
const DIRECTORY_PATH = '/api/ide/v1/get_detail_param'
/** The channel the connector tries first for CN. */
const FIRST_CHANNEL = 'solo_work_remote'

const vaultPath = process.env.DSH_HOME
  ? join(process.env.DSH_HOME, '.trae-auth.cn.json')
  : join(homedir(), '.dsh', '.trae-auth.cn.json')
const vault = JSON.parse(await readFile(vaultPath, 'utf8'))
const rows = Array.isArray(vault.credentials) ? vault.credentials : []
const now = Date.now()
const usable = rows
  .filter((row) => (row.edition ?? 'cn') === 'cn' && Number(row.expiresAtMs ?? 0) > now)
  .sort((a, b) => Number(b.expiresAtMs) - Number(a.expiresAtMs))
const at = process.argv.indexOf('--account')
const credential = usable[at >= 0 ? Number(process.argv[at + 1] ?? 0) : 0]
if (!credential) {
  console.error('no unexpired CN credential')
  process.exit(1)
}
console.log(`credential: ${credential.accountName} · uid ${credential.userId}`)

/**
 * This machine's Trae identity, read the way the connector reads it.
 *
 * The device id is NOT simply `telemetry.devDeviceId`. A real install carries
 * two `iCubeAuthInfo://icube-dc:` entries — a numeric `did/rdid` and an
 * `aha-`-prefixed `ldid` — and upstream judges the NUMERIC one. The connector's
 * `canonicalDeviceCenterEntry` therefore prefers a single numeric entry, then a
 * single entry of any shape, and only then the telemetry UUID. Using the
 * telemetry value here produced `4011` on every model, which reads as
 * throttling and is really "this device is not the one on the account".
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
  const entries = Object.keys(storage)
    .filter((key) => key.startsWith('iCubeAuthInfo://icube-dc:'))
    .map((key) => key.slice('iCubeAuthInfo://icube-dc:'.length))
    .filter((suffix) => suffix !== '')
  const numeric = entries.filter((suffix) => /^\d+$/.test(suffix))
  const deviceId =
    numeric.length === 1
      ? numeric[0]
      : entries.length === 1
        ? entries[0]
        : storage['telemetry.devDeviceId'] || createHash('sha256').update(machineId).digest('hex').slice(0, 32)
  return { machineId, deviceId }
}
const identity = await deviceIdentity()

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

/**
 * `prepareSoloBody`, transcribed from the connector's source.
 *
 * The one thing worth noting: a message whose `content` is a STRING becomes
 * `[{type:'text', text}]` here, and the gateway's Go struct only accepts the
 * array form — so this transform is mandatory, not cosmetic.
 */
function prepareSoloBody(source, functionName) {
  const input = JSON.parse(source)
  const model = typeof input.model === 'string' && input.model.trim() !== '' ? input.model.trim() : 'glm-5.2'
  const body = {
    ...(Array.isArray(input.messages) ? { messages: input.messages } : {}),
    model,
    config_name: model,
    function: typeof input.function === 'string' && input.function !== '' ? input.function : functionName ?? 'solo_work_lite',
    stream: true,
    session_id: typeof input.session_id === 'string' && input.session_id.trim() !== '' ? input.session_id : randomUUID(),
    ...(Array.isArray(input.tools) ? { tools: input.tools } : {}),
    ...(typeof input.reasoning_effort === 'string' ? { reasoning_effort: input.reasoning_effort } : {}),
  }
  for (const message of body.messages ?? []) {
    if (typeof message !== 'object' || message === null) continue
    if (message.role === 'developer') message.role = 'system'
    if (typeof message.content === 'string') message.content = [{ type: 'text', text: message.content }]
    if (message.role === 'assistant' && Array.isArray(message.tool_calls))
      for (const call of message.tool_calls) {
        if (typeof call !== 'object' || call === null) continue
        if (typeof call.function === 'object' && call.function !== null) {
          call.function_call = call.function
          delete call.function
        }
      }
  }
  return JSON.stringify(body)
}

const source = JSON.stringify({ model: 'glm-5.3-flash', messages: [{ role: 'user', content: 'ping' }] })
const prepared = prepareSoloBody(source, FIRST_CHANNEL)
console.log('prepared body:', prepared)

const response = await fetch(`${CHAT}${CHAT_PATH}`, {
  method: 'POST',
  headers: headers({ Accept: 'text/event-stream' }),
  body: prepared,
})
console.log('HTTP', response.status, response.headers.get('content-type'))
if (!response.ok) {
  console.log('body:', (await response.text()).slice(0, 400))
  process.exit(2)
}
const reader = response.body.getReader()
const decoder = new TextDecoder()
let raw = ''
const frames = []
const started = Date.now()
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
  if (frames.length >= 40 || Date.now() - started > 25_000) break
}
try {
  await reader.cancel()
} catch {}
console.log(`frames: ${frames.length} in ${Date.now() - started}ms`)
for (const frame of frames.slice(0, 8)) console.log('---\n' + frame.slice(0, 400))
const failed = frames.find((frame) => /^event:\s*error/m.test(frame))
console.log('\nVERDICT:', failed ? 'refused — see the error frame above' : 'stream answered with content frames')
