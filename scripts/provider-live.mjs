#!/usr/bin/env node
/**
 * End-to-end test of the from-scratch provider against the real Trae service.
 *
 * This drives the ACTUAL modules (`identity`, `directory`, `protocol-solo`,
 * `adapter`) with this machine's own credential: read the roster, then stream one
 * short turn and print the `StreamChunk`s the adapter emits. It is the check that
 * the rewritten provider really works, not just that its parts parse.
 *
 * It costs a small amount of credit on the account it uses.
 *
 *   node scripts/provider-live.mjs [--account N] [--model NAME]
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { resolveIdentity } from '../lib/identity.js'
import { readRoster } from '../lib/directory.js'
import { createAdapter } from '../lib/adapter.js'

const vaultPath = process.env.DSH_HOME
  ? join(process.env.DSH_HOME, '.trae-auth.cn.json')
  : join(homedir(), '.dsh', '.trae-auth.cn.json')
const vault = JSON.parse(await readFile(vaultPath, 'utf8'))
const rows = Array.isArray(vault.credentials) ? vault.credentials : []
const usable = rows
  .filter((row) => (row.edition ?? 'cn') === 'cn' && Number(row.expiresAtMs ?? 0) > Date.now())
  .sort((a, b) => Number(b.expiresAtMs) - Number(a.expiresAtMs))
const at = process.argv.indexOf('--account')
const credential = usable[at >= 0 ? Number(process.argv[at + 1] ?? 0) : 0]
if (!credential) {
  console.error('no unexpired CN credential; authorize one first')
  process.exit(1)
}
console.log(`credential: ${credential.accountName} · uid ${credential.userId}`)

const { identity, source, fallback } = await resolveIdentity()
console.log(`identity: ${fallback ? 'FALLBACK (no Trae install found)' : source}`)
console.log(`  machine ${String(identity.machineId).slice(0, 10)}…  device ${identity.deviceId}`)
console.log(`  build ${identity.buildVersion ?? '(none)'}  app ${identity.appVersion ?? '(none)'}`)

// 1. The roster, through the real directory reader.
const roster = await readRoster({ credential, identity })
console.log(`\nroster: ${roster.models.length} models, ${roster.failures.length} function(s) failed`)
for (const failure of roster.failures) console.log(`  failed ${failure.fn}: ${failure.message}`)
const channels = new Map()
for (const model of roster.models) channels.set(model.function, (channels.get(model.function) ?? 0) + 1)
console.log(`  channels: ${[...channels.entries()].map(([fn, n]) => `${fn}=${n}`).join(' ')}`)

// 2. One streamed turn, through the real adapter.
const modelAt = process.argv.indexOf('--model')
const wanted = modelAt >= 0 ? process.argv[modelAt + 1] : undefined
const model =
  wanted ??
  ['glm-5.3-flash', 'DeepSeek-V4-Pro', 'glm-5.2', 'Doubao-Seed-2.1-Turbo'].find((name) => roster.models.some((entry) => entry.id === name)) ??
  roster.models[0]?.id
if (model === undefined) {
  console.error('the roster is empty; nothing to call')
  process.exit(2)
}
const entry = roster.models.find((row) => row.id === model)
console.log(`\n=== streaming ${model} via ${entry?.function} ===`)

const adapter = createAdapter({
  roster,
  credentialOf: async () => credential,
  identityOf: async () => identity,
  log: (line) => console.log('[adapter]', line),
})

const started = Date.now()
let text = ''
let reasoning = ''
let blocks = 0
let finish
const controller = new AbortController()
const timer = setTimeout(() => controller.abort(), 60_000)
try {
  for await (const chunk of adapter.stream({
    provider: 'trae',
    model,
    messages: [{ role: 'user', content: [{ type: 'text', text: '用一句中文回答：你好' }] }],
    signal: controller.signal,
  })) {
    if (chunk.type === 'text-delta') text += chunk.text
    else if (chunk.type === 'reasoning-delta') reasoning += chunk.text
    else if (chunk.type === 'block-start') blocks += 1
    else if (chunk.type === 'finish') {
      finish = chunk.reason
      break
    }
  }
} finally {
  clearTimeout(timer)
}

const elapsed = Date.now() - started
console.log(`\nblocks: ${blocks}  elapsed: ${elapsed}ms`)
console.log(`reasoning chars: ${reasoning.length}`)
console.log(`text chars: ${text.length}`)
console.log(`text: ${text.slice(0, 300)}`)
console.log(`finish: ${JSON.stringify(finish)}`)

if (finish?.kind === 'error') {
  console.log(`\nVERDICT: the provider reported a failure: ${finish.failure.message}`)
  process.exit(3)
}
if (text.length === 0) {
  console.log('\nVERDICT: the stream finished with no text — inspect the reasoning/output above')
  process.exit(4)
}
console.log('\nVERDICT: the from-scratch provider streamed a real answer through DSH StreamChunks.')
