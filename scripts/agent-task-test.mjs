import assert from 'node:assert/strict'
import { createDecipheriv, createHash } from 'node:crypto'
import { createAdapter } from '../lib/adapter.js'
import { buildTaskRequestBody, deriveTaskDeviceId, openAgentTaskStream } from '../lib/agent-task.js'

const credential = { accessToken: 'test-token', userId: 'u1' }
const identity = { deviceId: 'd1', machineId: 'machine1', platform: 'win32', appVersion: '3.4.42' }
function cliDeviceId(userId) {
  const bytes = []
  for (let counter = 0; bytes.length < 15; counter++) {
    const index = Buffer.alloc(4)
    index.writeUInt32BE(counter >>> 0)
    const digest = createHash('sha256').update(`devid:${String(userId)}`, 'utf8').update(index).digest()
    for (const byte of digest) {
      bytes.push(byte)
      if (bytes.length === 15) break
    }
  }
  return bytes.map((byte) => String(byte % 10)).join('')
}
const messages = [
  { role: 'user', content: [{ type: 'text', text: '第一问' }] },
  { role: 'assistant', content: [{ type: 'text', text: '第一答' }] },
  { role: 'user', content: '第二问' },
]

const body = buildTaskRequestBody({ credential, identity, model: 'glm-5.3-flash', messages, system: '简洁回答', effort: 'high' })
assert.equal(body.agent_type, 'solo_agent')
assert.equal(body.function, 'solo_agent')
assert.equal(body.config_name, 'glm-5.3-flash')
assert.equal(body.model_name, 'glm-5.3-flash')
assert.equal(body.user_id, 'u1')
assert.equal(body.device_id, deriveTaskDeviceId('u1'))
assert.equal(body.device_id, cliDeviceId('u1'))
assert.match(body.device_id, /^\d{15}$/)
assert.equal(body.extra.auth_token, 'test-token')
assert.equal(body.reasoning_effort_level, 'high')
assert.equal(body.user_input.query, body.query)
assert.equal(JSON.parse(body.query)[0].data.content, 'User: 第一问\n\nAssistant: 第一答\n\nUser: 第二问')
assert.equal(body.available_tool_list.length, 16)
assert.equal(JSON.parse(body.render_context.variables).custom_agent_prompt, '简洁回答')
assert.deepEqual(body.raw_rules, [{ file_path: 'SYSTEM_INSTRUCTIONS.md', content: '简洁回答', rule_type: 'always_apply' }])

const baseKey = Buffer.from('6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955', 'hex')
function decryptTask(init) {
  const salt = Buffer.from(init.headers['X-Request-Pin'], 'hex')
  const key = Buffer.from(baseKey)
  for (let index = 0; index < salt.length; index++) key[index] ^= salt[index]
  const packed = Buffer.from(init.body, 'base64')
  const nonce = packed.subarray(0, 12)
  const tag = packed.subarray(packed.length - 16)
  const ciphertext = packed.subarray(12, packed.length - 16)
  const decipher = createDecipheriv('aes-256-gcm', key, nonce)
  decipher.setAAD(Buffer.from(init.headers['X-Requested-At'], 'ascii'))
  decipher.setAuthTag(tag)
  return JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8'))
}

let sent
const response = await openAgentTaskStream({
  credential,
  identity,
  model: 'glm-5.3-flash',
  messages: [{ role: 'user', content: 'hi' }],
  fetchImpl: async (url, init) => {
    sent = { url, init }
    return new Response('event:message\ndata:{"response":"ok"}\n\nevent:turn_completion\ndata:{"finish_reason":"stop"}\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
  },
})
assert.equal(response.status, 200)
assert.equal(new URL(sent.url).pathname, '/api/agent/v3/create_agent_task')
assert.equal(sent.init.method, 'POST')
assert.equal(sent.init.headers.Accept, 'text/event-stream')
assert.match(sent.init.headers['X-Helios'], /^1:00-/)
assert.match(sent.init.headers['X-Medusa'], /^mreq_/)
assert.equal(sent.init.headers['X-App-Version'], '3.4.42')
const sentBody = decryptTask(sent.init)
assert.equal(sentBody.model_name, 'glm-5.3-flash')
assert.equal(sent.init.headers['X-Device-Id'], sentBody.device_id)

const adapter = createAdapter({
  roster: { models: [{ id: 'glm-5.3-flash', function: 'solo_work_remote' }] },
  credentialOf: async () => credential,
  identityOf: async () => identity,
  fetchImpl: async () => new Response([
    'event:thought\ndata:{"reasoning_content":"analysis","thought":"think"}',
    'event:message\ndata:{"response":"hello"}',
    'event:token_usage\ndata:{"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}',
    'event:turn_completion\ndata:{"finish_reason":"stop"}',
  ].map((frame) => `${frame}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  }),
})
const chunks = []
for await (const chunk of adapter.stream({
  provider: 'trae', model: 'glm-5.3-flash', messages: [{ role: 'user', content: 'ping' }],
})) chunks.push(chunk)
assert.equal(chunks.filter((chunk) => chunk.type === 'reasoning-delta').map((chunk) => chunk.text).join(''), 'analysis')
assert.equal(chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join(''), 'thinkhello')
assert.deepEqual(chunks.find((chunk) => chunk.type === 'usage').usage, { inputTokens: 3, outputTokens: 2, totalTokens: 5 })
assert.deepEqual(chunks.at(-1).reason, { kind: 'stop' })

const nested = new (await import('../lib/protocol-solo.js')).StreamFolder()
assert.equal(nested.fold('message', { data: { content: 'nested-ok' } }).chunks[0].content, 'nested-ok')
assert.equal(nested.fold('turn_completion', { result: { response: 'final-ok' }, finish_reason: 'stop' }).chunks[0].content, 'final-ok')
const thoughtWithAnswer = new (await import('../lib/protocol-solo.js')).StreamFolder()
const thoughtChunks = thoughtWithAnswer.fold('thought', { reasoning_content: 'internal', thought: 'visible' }).chunks
assert.deepEqual(thoughtChunks, [{ reasoning_content: 'internal' }, { content: 'visible' }])
const bareThought = new (await import('../lib/protocol-solo.js')).StreamFolder()
assert.deepEqual(bareThought.fold('thought', { thought: 'visible-only' }).chunks, [{ content: 'visible-only' }])

console.log('PASS: encrypted create_agent_task request, required headers, multi-turn shaping, and task SSE events')
