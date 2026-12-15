#!/usr/bin/env node
/**
 * Does a real Trae model call a TOOL through this provider?
 *
 * Text was proven earlier. Tools are the part a chat turn does not exercise, and
 * an adapter that never emits a usable `tool-call-delta` leaves the agent unable
 * to do anything — the text looks fine and every task stalls. This sends a real
 * tool schema, checks the model calls it, and feeds the result back for a second
 * turn, which also proves the `tool` message round-trip.
 *
 *   node scripts/verify-tools.mjs
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { resolveIdentity } from '../lib/identity.js'
import { readRoster } from '../lib/directory.js'
import { createAdapter } from '../lib/adapter.js'
import { CredentialStore } from '../lib/credentials.js'

const authFile = process.env.DSH_HOME
  ? join(process.env.DSH_HOME, '.trae-auth.cn.json')
  : join(homedir(), '.dsh', '.trae-auth.cn.json')

const store = new CredentialStore({ authFile })
const { identity } = await resolveIdentity()
const credential = await store.current()
if (credential === undefined) {
  console.error('no usable credential')
  process.exit(1)
}
const roster = { models: [] }
roster.models = (await readRoster({ credential, identity })).models
const adapter = createAdapter({ roster, credentialOf: () => store.current(), identityOf: async () => identity })

const model =
  ['glm-5.3-flash', 'DeepSeek-V4-Pro', 'glm-5.2'].find((name) => roster.models.some((row) => row.id === name)) ??
  roster.models[0]?.id
if (model === undefined) {
  console.error('empty roster')
  process.exit(2)
}

/** One tool the model can call. */
const tools = [
  {
    name: 'get_weather',
    description: 'Get the current weather for a city.',
    parameters: {
      type: 'object',
      properties: { city: { type: 'string', description: 'City name' } },
      required: ['city'],
    },
  },
]

/** Collect one turn: text, tool calls, and the finish reason. */
async function turn(messages) {
  let text = ''
  const calls = new Map()
  let finish
  for await (const chunk of adapter.stream({ provider: 'trae', model, messages, tools })) {
    if (chunk.type === 'text-delta') text += chunk.text
    if (chunk.type === 'tool-call-delta') {
      const index = chunk.index
      const entry = calls.get(index) ?? { id: chunk.id, name: chunk.name ?? '', arguments: '' }
      if (chunk.name !== undefined) entry.name = chunk.name
      entry.arguments += chunk.argumentsDelta
      calls.set(index, entry)
    }
    if (chunk.type === 'finish') {
      finish = chunk.reason
      break
    }
  }
  return { text, calls: [...calls.values()], finish }
}

console.log(`model: ${model} (channel ${adapter.channelOf(model)})`)
console.log('\n=== turn 1: ask a question that needs the tool ===')
const first = await turn([{ role: 'user', content: [{ type: 'text', text: '上海现在的天气怎么样？请调用工具查询。' }] }])
console.log(`text: ${first.text.slice(0, 200)}`)
console.log(`tool calls: ${JSON.stringify(first.calls).slice(0, 400)}`)
console.log(`finish: ${JSON.stringify(first.finish)}`)

if (first.calls.length === 0) {
  console.log('\nVERDICT: the model did not call the tool. Either the prompt did not ask enough,')
  console.log('or tool schemas are not reaching the gateway in a shape it accepts.')
  process.exit(3)
}

const call = first.calls[0]
if (call.name !== 'get_weather' || call.id === '') {
  console.log('\nVERDICT: a tool call arrived but its name or id is wrong, which the agent cannot map.')
  process.exit(4)
}
console.log(`\ntool call parsed: name=${call.name} arguments=${call.arguments}`)

console.log('\n=== turn 2: feed the tool result back ===')
const second = await turn([
  { role: 'user', content: [{ type: 'text', text: '上海现在的天气怎么样？请调用工具查询。' }] },
  {
    role: 'assistant',
    content: [
      { type: 'text', text: first.text },
      { type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments },
    ],
  },
  { role: 'tool', toolCallId: call.id, content: '{"temperature": 21, "weather": "sunny"}' },
])
console.log(`text: ${second.text.slice(0, 300)}`)
console.log(`finish: ${JSON.stringify(second.finish)}`)
if (second.finish?.kind === 'error') {
  console.log(`\nVERDICT: the tool result round-trip failed: ${second.finish.failure.message}`)
  process.exit(5)
}
console.log('\nVERDICT: a real tool call streamed, its id/name parsed, and the tool result round-tripped.')
