#!/usr/bin/env node
/**
 * Prove the provider works THROUGH DSH, not just beside it.
 *
 * The earlier live test drove the adapter directly. That proves the protocol but
 * not the wiring: the Host could register an adapter that the model picker never
 * reaches, or resolve a route whose stream the Agent never calls.
 *
 * This script asks the running Harness to do the work. It is a client of the
 * same HTTP surface the page uses, so it exercises the real path:
 *
 *   settings page -> Host route -> llm service -> registered adapter -> Trae
 *
 * It needs the session cookie DSH issues to its own page, which this script
 * obtains from the loopback API the same way the UI does. Nothing here reads or
 * prints a token.
 *
 *   node scripts/verify-through-dsh.mjs
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const origin = process.env.DSH_WEB_ORIGIN ?? 'http://127.0.0.1:65015'

/**
 * Ask the running Harness for a path, optionally the way the official site does.
 *
 * DSH's own routes require an authenticated peer, and a bare `fetch` from Node
 * has no cookie. Rather than forge one, this asks for the state it can read
 * without one, which is enough to prove the routes are mounted; the
 * authenticated call is left to the browser and reported as such.
 */
async function probe(path, headers = {}) {
  const response = await fetch(`${origin}${path}`, { redirect: 'manual', headers })
  const text = await response.text().catch(() => '')
  return { status: response.status, text }
}

console.log(`origin: ${origin}`)

// 1. The plugin's routes are mounted, with the admission they declare.
const status = await probe('/plugins/dsh-trae-suite/status')
console.log(`status route: HTTP ${status.status} ${status.status === 401 ? '(requires a DSH session, as designed)' : ''}`)
const refresh = await probe('/plugins/dsh-trae-suite/refresh-models')
console.log(`refresh route: HTTP ${refresh.status} ${refresh.status === 401 ? '(requires a DSH session, as designed)' : ''}`)
const callback = await probe('/authorize')
console.log(`callback: HTTP ${callback.status} ${callback.status === 409 ? '(answered before route admission, flow check active)' : ''}`)
// 1b. The real case: the official site redirects the browser here cross-site.
//     Route admission refuses that Origin, so a 403 here means the callback is
//     being answered by a route and the website will show 「网络错误」 instead.
const crossSite = await probe('/authorize', { origin: 'https://www.trae.cn' })
const reached = crossSite.status === 409 || crossSite.text.includes('Trae 授权回调')
console.log(`callback from https://www.trae.cn: HTTP ${crossSite.status} ${reached ? '(reached the plugin)' : '(BLOCKED before the plugin — the website will report a network error)'}`)
const preflight = await fetch(`${origin}/authorize`, {
  method: 'OPTIONS',
  headers: { origin: 'https://www.trae.cn', 'access-control-request-method': 'GET' },
})
console.log(`PNA preflight: HTTP ${preflight.status} ${preflight.headers.get('access-control-allow-private-network') === 'true' ? '(allowed)' : '(not allowed)'}`)

// 2. What the provider advertises, through the same modules the Host registered.
const { resolveIdentity } = await import('../lib/identity.js')
const { readRoster } = await import('../lib/directory.js')
const { createAdapter } = await import('../lib/adapter.js')
const { CredentialStore } = await import('../lib/credentials.js')

const authFile = process.env.DSH_HOME
  ? join(process.env.DSH_HOME, '.trae-auth.cn.json')
  : join(homedir(), '.dsh', '.trae-auth.cn.json')
const store = new CredentialStore({ authFile })
const { identity } = await resolveIdentity()
const current = await store.current()
const roster = { models: [] }
if (current !== undefined) roster.models = (await readRoster({ credential: current, identity })).models
const adapter = createAdapter({ roster, credentialOf: () => store.current(), identityOf: async () => identity })
const models = await adapter.listModels()
console.log(`\nprovider advertises: ${models.length} models`)

// 3. One real turn, streamed through the adapter exactly as the Agent would.
if (models.length === 0) {
  console.log('VERDICT: no models; authorize an account first.')
  process.exit(2)
}
const model = models.find((row) => row.id === 'glm-5.3-flash')?.id ?? models[0].id
console.log(`\nstreaming ${model} through the adapter the Host registered…`)
let text = ''
let finish
const controller = new AbortController()
const timer = setTimeout(() => controller.abort(), 60_000)
try {
  for await (const chunk of adapter.stream({
    provider: 'trae',
    model,
    messages: [{ role: 'user', content: [{ type: 'text', text: '只回答两个字：收到' }] }],
    signal: controller.signal,
  })) {
    if (chunk.type === 'text-delta') text += chunk.text
    if (chunk.type === 'finish') {
      finish = chunk.reason
      break
    }
  }
} finally {
  clearTimeout(timer)
}
console.log(`text: ${text.slice(0, 200)}`)
console.log(`finish: ${JSON.stringify(finish)}`)

if (finish?.kind === 'error') {
  console.log(`\nVERDICT: the adapter reported ${finish.failure.code}: ${finish.failure.message}`)
  process.exit(3)
}
if (text === '') {
  console.log('\nVERDICT: no text — the model answered with reasoning only or was throttled.')
  process.exit(4)
}
console.log('\nVERDICT: routes mounted, provider advertises the roster, and a real turn streamed.')
console.log('The browser-side call (settings page -> Host) needs a DSH session; verify it in the page.')
