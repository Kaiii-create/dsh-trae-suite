// Test one real account through the same code path the settings page uses.
// Spends a negligible amount of credit (one "ping" turn).
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { resolveIdentity, buildHeaders } from '../lib/identity.js'
import { CredentialStore } from '../lib/credentials.js'
import { readRoster } from '../lib/directory.js'
import { buildRequestBody, decodeFrame, FrameSplitter } from '../lib/protocol-solo.js'
import { CN_CHAT_HOST, CHAT_PATH } from '../lib/directory.js'

const home = process.env.DSH_HOME || join(homedir(), '.dsh')
const store = new CredentialStore({ authFile: join(home, '.trae-auth.cn.json') })
const credential = await store.current()
const { identity } = await resolveIdentity()
const roster = await readRoster({ credential, identity })
const model = ['glm-5.3-flash', 'glm-5.2'].find((name) => roster.models.some((row) => row.id === name)) ?? roster.models[0].id
const fn = roster.models.find((row) => row.id === model).function

const accountId = store.idOf(credential)
console.log(`testing: ${credential.accountName} (${accountId.slice(0, 8)}…) via ${model}`)
const started = Date.now()

const body = buildRequestBody({
  model,
  function: fn,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
})
const response = await fetch(`${CN_CHAT_HOST}${CHAT_PATH}`, {
  method: 'POST',
  headers: buildHeaders(credential, identity, { accept: 'text/event-stream' }),
  body: JSON.stringify(body),
})
console.log('HTTP', response.status)
let sawContent = false
let refusal
const splitter = new FrameSplitter()
const decoder = new TextDecoder()
for await (const bytes of response.body) {
  for (const frame of splitter.push(decoder.decode(bytes, { stream: true }))) {
    const { event, data } = decodeFrame(frame)
    if (event === 'error') refusal = data?.message ?? `code ${data?.code ?? '?'}`
    if (event === 'output' && (data?.response !== undefined || data?.tool_calls !== undefined)) sawContent = true
    if (event === 'done') break
  }
  if (refusal !== undefined || sawContent) break
}
const elapsed = Date.now() - started
if (refusal !== undefined) {
  console.log(`FAILED in ${elapsed}ms: ${refusal}`)
  process.exit(1)
}
console.log(`${sawContent ? 'PASSED' : 'EMPTY'} in ${elapsed}ms`)
console.log(`probe would record: ok=${sawContent}, atMs=Date.now()`)
void readFile
