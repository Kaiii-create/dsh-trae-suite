import assert from 'node:assert/strict'
import { createDecipheriv, createHash } from 'node:crypto'
import { createAdapter } from '../lib/adapter.js'
import { buildTaskRequestBody, deriveTaskDeviceId, estimateTokens, openAgentTaskStream } from '../lib/agent-task.js'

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
assert.equal(JSON.parse(body.render_context.variables).should_obey_role, true)
assert.equal(body.user_input.query, body.query)
assert.equal(JSON.parse(body.query)[0].data.content, 'User: 第一问\n\nAssistant: 第一答\n\nUser: 第二问')
assert.deepEqual(body.available_tool_list, Array.from({ length: 16 }, (_, index) => `__trae_client_tool_slot_${index}`))
assert.deepEqual(body.mcp_tool_list, [])
assert.deepEqual(body.mcp_tool_name, {})
assert.deepEqual(body.extra_config, {
  disable_parallel_agent: true,
  enable_todo_list: true,
  enable_core_memory: false,
  enable_ask_user_question_tool_user_config: true,
  enable_init_command_user_config: false,
  enable_chat_memory_user_config: false,
  enable_cloud_memory_client_config: false,
  disable_exit_plan_mode_tool: true,
  visible_session_ids: null,
  hooks_configured: false,
})
assert.deepEqual(body.skill_list, [])
assert.equal(body.skill_list_changed, false)
assert.equal(body.access_type, 0)
assert.equal(body.is_remote_req, false)
assert.equal(body.mcp_folder_base_path, '')
assert.equal(body.enable_decouple_model_extra_config, true)
assert.equal(body.history_message_limit, 600)
assert.equal(JSON.parse(body.render_context.variables).custom_agent_prompt, '简洁回答')
assert.deepEqual(body.raw_rules, [{ file_path: 'SYSTEM_INSTRUCTIONS.md', content: '简洁回答', rule_type: 'always_apply' }])

const toolSchemas = [{
  name: 'mcp__demo__ping',
  description: 'Ping the demo MCP server.',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
}]
const toolBody = buildTaskRequestBody({ credential, identity, model: 'glm-5.3-flash', messages, tools: toolSchemas })
assert.equal(toolBody.tools, undefined)
assert.deepEqual(toolBody.available_tool_list, Array.from({ length: 16 }, (_, index) => `__trae_client_tool_slot_${index}`))
assert.equal(toolBody.mcp_tool_list.length, 1)
assert.deepEqual(toolBody.mcp_tool_name, { client: ['mcp__demo__ping'] })
assert.equal(toolBody.mcp_tool_list[0].server_name, 'client')
// Deferring the client toolset would make the model ask ToolSearch first, a
// round-trip this adapter cannot answer; the schemas are sent as callable.
assert.equal(toolBody.mcp_tool_list[0].defer_loading_server_name, undefined)
assert.match(JSON.parse(toolBody.render_context.variables).custom_agent_prompt, /already available and can be called directly by name/)
assert.equal(toolBody.mcp_tool_list[0].tools[0].name, 'mcp__demo__ping')
assert.deepEqual(JSON.parse(toolBody.mcp_tool_list[0].tools[0].input_schema), toolSchemas[0].parameters)

const toolHistoryBody = buildTaskRequestBody({
  credential,
  identity,
  model: 'glm-5.3-flash',
  messages: [
    { role: 'assistant', content: '', tool_calls: [{ id: 'call-weather', type: 'function', function: { name: 'get_weather', arguments: '{"city":"上海"}' } }] },
    { role: 'tool', tool_call_id: 'call-weather', content: '晴，21 度' },
  ],
})
assert.equal(
  JSON.parse(toolHistoryBody.query)[0].data.content,
  'Assistant: Tool call get_weather arguments: {"city":"上海"}\n\nTool result (get_weather): 晴，21 度',
)

// A large flattened history is trimmed to the request budget, newest first:
// a skill body of tens of KB used to push the whole task over Trae's admission
// limit and fail the turn with HTTP 403 access_rejected [U002].
{
  const huge = '技能说明文字。'.repeat(20000)
  const trimmed = buildTaskRequestBody({
    credential,
    identity,
    model: 'glm-5.3-flash',
    messages: [
      { role: 'user', content: '开头的问题' },
      { role: 'tool', tool_call_id: 'call-skill', content: huge },
      { role: 'user', content: '请继续' },
    ],
  })
  const prompt = JSON.parse(trimmed.query)[0].data.content
  assert.ok(prompt.length < huge.length / 4, 'the prompt must shrink to the budget')
  assert.match(prompt, /省略/)
  assert.match(prompt, /请继续/)
}

// WHAT MAY BE COMPRESSED DEPENDS ON WHO SAID IT.
// 12 large tool results must not push the user's instructions out: the body of
// an old tool result becomes a pointer, the user's words stay.
{
  const big = '文件内容'.repeat(6000)
  const messages = [
    { role: 'user', content: '第一句：请检查会员模块' },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c0', name: 'read', arguments: '{"path":"a"}' }] },
    { role: 'tool', toolCallId: 'c0', content: big },
    ...Array.from({ length: 10 }, (_, index) => [
      { role: 'assistant', content: [{ type: 'tool-call', id: `c${index + 1}`, name: 'read', arguments: `{"path":"f${index}"}` }] },
      { role: 'tool', toolCallId: `c${index + 1}`, content: big },
    ]).flat(),
    { role: 'user', content: '最后一句：只看复购率，别动订单表' },
  ]
  const body = buildTaskRequestBody({ credential, identity, model: 'glm-5.3-flash', messages, system: 'You are a coding agent.', tools: [] })
  const prompt = JSON.parse(body.query)[0].data.content
  assert.match(prompt, /第一句：请检查会员模块/, 'the first user instruction must survive')
  assert.match(prompt, /最后一句：只看复购率，别动订单表/, 'the latest user instruction must survive')
  assert.match(prompt, /已省略 \d+ 字；需要时可重新读取/, 'old tool bodies become pointers')
  assert.ok(prompt.length < big.length * 2, 'the total must stay bounded')
}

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

let toolHistoryRequest
const toolHistoryAdapter = createAdapter({
  roster: { models: [{ id: 'glm-5.3-flash', function: 'solo_work_remote' }] },
  credentialOf: async () => credential,
  identityOf: async () => identity,
  fetchImpl: async (_url, init) => {
    toolHistoryRequest = init
    return new Response('event:message\ndata:{"response":"ok"}\n\nevent:turn_completion\ndata:{"finish_reason":"stop"}\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
  },
})
for await (const _chunk of toolHistoryAdapter.stream({
  provider: 'trae',
  model: 'glm-5.3-flash',
  messages: [
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', id: 'call-read', name: 'read_file', arguments: '{"path":"notes.txt"}' },
        { type: 'tool-call', id: 'call-search', name: 'search', arguments: '{"query":"todo"}' },
      ],
    },
    { role: 'tool', toolCallId: 'call-read', content: [{ type: 'text', text: 'file contents' }] },
    { role: 'tool', source: { kind: 'tool', callId: 'call-search' }, content: [{ type: 'text', text: 'search results' }] },
    { role: 'tool', toolCallId: 'call-unmatched', content: [{ type: 'text', text: 'unmatched result' }] },
  ],
})) {}
const toolHistoryPrompt = JSON.parse(decryptTask(toolHistoryRequest).query)[0].data.content
assert.equal(
  toolHistoryPrompt,
  'Assistant: Tool call read_file arguments: {"path":"notes.txt"}\n'
    + 'Tool call search arguments: {"query":"todo"}\n\n'
    + 'Tool result (read_file): file contents\n\n'
    + 'Tool result (search): search results\n\n'
    + 'Tool result (call-unmatched): unmatched result',
)

// Exercise the same input shape as the DSH 0.4 agent loop, including the
// trailing user-role snapshots it appends after each human or tool message.
const textBlock = (text) => ({ type: 'text', text })
const user = (text) => ({ role: 'user', source: { kind: 'user' }, content: [textBlock(text)] })
const reminder = (kind, text) => ({
  role: 'user', source: { kind }, content: [textBlock('<system-reminder>\n' + text + '\n</system-reminder>')],
})
async function request(history, options = {}, failure) {
  toolHistoryRequest = undefined
  const chunks = []
  for await (const chunk of toolHistoryAdapter.stream({
    model: 'glm-5.3-flash', messages: history, ...options,
  })) chunks.push(chunk)
  const finish = chunks.at(-1).reason
  if (failure) {
    assert.equal(finish.kind, 'error')
    assert.equal(finish.failure.code, failure)
    assert.equal(toolHistoryRequest, undefined, 'invalid input must fail locally before fetch')
    return finish.failure.message
  }
  assert.equal(finish.kind, 'stop')
  const body = decryptTask(toolHistoryRequest)
  const prompt = JSON.parse(body.query)[0].data.content
  const variables = JSON.parse(body.render_context.variables)
  assert.equal(body.user_input.messages[0].text_content, prompt)
  assert.equal(variables.input, prompt)
  assert.equal(variables.raw_input, prompt)
  const system = variables.custom_agent_prompt ?? ''
  assert.ok(estimateTokens(prompt) + estimateTokens(system) <= 24_000)
  return { prompt, system }
}

{
  const history = [
    user('已结束的任务：写欢迎语'), { role: 'assistant', content: '欢迎！' },
    reminder('agent-instructions', '项目约定不能丢' + '甲'.repeat(2200)),
    reminder('runtime-context', '过期环境'),
    reminder('skill-catalog', '当前技能' + '乙'.repeat(2300)),
    reminder('runtime-context', '当前环境'),
    user('这次查订单重复的原因，不改文件'),
    ...Array.from({ length: 8 }, (_, i) => [
      reminder('time-context', '时间快照' + i),
      { role: 'assistant', content: [
        { type: 'reasoning', text: 'private-reasoning' },
        { type: 'tool-call', id: 'c' + i, name: 'read', arguments: JSON.stringify({ path: 'f' + i }) },
      ] },
      { role: 'tool', source: { kind: 'tool', callId: 'c' + i },
        content: [textBlock('读文件' + i + '测'.repeat(14000) + '返回值' + i)] },
    ]).flat(),
    reminder('time-context', '最新时间'),
  ]
  const { prompt, system } = await request(history, { system: 'SYS_MARKER', tools: toolSchemas })
  assert.equal(system.match(/SYS_MARKER/g).length, 1)
  assert.match(prompt, /User: 这次查订单重复的原因，不改文件/)
  assert.match(prompt, /Tool call read arguments: \{"path":"f7"\}/)
  assert.match(prompt, /Tool result \(read\): 读文件7/)
  assert.match(prompt, /返回值7/)
  assert.match(prompt, /项目约定不能丢/)
  assert.match(prompt, /当前技能/)
  assert.match(prompt, /当前环境/)
  assert.match(prompt, /最新时间/)
  assert.doesNotMatch(prompt, /时间快照|过期环境|private-reasoning|User: <system-reminder>/)
  assert.equal(history[6].content[0].text, '这次查订单重复的原因，不改文件')
}

{
  const reply = { role: 'assistant', content: '先做完第一步。' }
  const { prompt } = await request([user('继续'), reply, user('继续')])
  assert.equal(prompt, 'User: 继续\n\nAssistant: 先做完第一步。\n\nUser: 继续')
  const mixed = '<system-reminder>' + '内'.repeat(5200) + '</system-reminder>正文关键条件' + '尾'.repeat(3000)
  const large = await request([user(mixed), reminder('runtime-context', '环境'.repeat(1200))])
  assert.ok(large.prompt.includes('User: ' + mixed))
  const recent = await request([
    user('前一轮'), ...Array.from({ length: 9 }, (_, i) => ({ role: 'tool', content: '小结果' + i })),
    user('继续'),
  ])
  assert.match(recent.prompt, /小结果0/, 'no need to discard small tools within budget')
}

{
  const question = '甲'.repeat(5200) + '正文中的唯一要求' + '乙'.repeat(4200)
  const { prompt } = await request([
    ...Array.from({ length: 12 }, (_, i) => user('旧问题' + i + '丙'.repeat(4500))),
    user(question),
    { role: 'tool', content: '头部' + '📚目录'.repeat(24000) + '末尾' },
    reminder('time-context', '当前时间'),
  ], { system: '大系统提示'.repeat(1500), tools: toolSchemas })
  assert.ok(prompt.includes('User: ' + question))
  assert.match(prompt, /头部/)
  assert.match(prompt, /末尾/)
  assert.ok(prompt.isWellFormed())
  const message = await request([user('旧问题'), user('问'.repeat(36010))], {}, 'CONTEXT_WINDOW_EXCEEDED')
  assert.match(message, /超过/)
}

{
  const image = { type: 'image', attachment: { attachmentId: 'sha256:abcd1234' } }
  const url = { type: 'image_url', image_url: { url: 'data:image/png;base64,cHJpdmF0ZQ==' } }
  const projected = textBlock('[image omitted because this model accepts text only; attachment sha256:abcd1234]')
  for (const content of [[image], [textBlock('看图说话'), url], [textBlock('看图'), projected]]) {
    const message = await request([
      user('旧问题'), { role: 'user', content }, reminder('time-context', '新时间'),
    ], {}, 'UNSUPPORTED_CONTENT')
    assert.match(message, /图片/)
  }
  const { prompt } = await request([
    { role: 'user', content: [url, textBlock('上回的图')] },
    { role: 'tool', content: [image, textBlock('附带文字')] },
    user('只答这条纯文字'),
  ])
  assert.match(prompt, /图片未传给模型/)
  assert.match(prompt, /附带文字/)
  assert.match(prompt, /User: 只答这条纯文字$/)
  assert.doesNotMatch(prompt, /base64|cHJpdmF0ZQ==|abcd1234/)
}


// Dropping only the first message of an old turn used to leave orphaned
// answers or tool results whenever that single deletion freed enough space.
{
  const { prompt } = await request([
    user('第一回合'),
    user('删去本轮' + '字'.repeat(4000)),
    { role: 'assistant', content: [{ type: 'tool-call', name: 'old_read', id: 'old', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'old', content: '过期结果' },
    { role: 'assistant', content: '过期回答' },
    user('最近回合一'), user('最近回合二'), user('最新内容' + '甲'.repeat(32500)),
  ])
  assert.doesNotMatch(prompt, /删去本轮|old_read|过期结果|过期回答/)
  assert.match(prompt, /最近回合一/)
  assert.match(prompt, /最新内容/)
}


// Personal CN upload chain and the final sealed request, all on synthetic data.
{
  const attachment = { attachmentId: 'sha256:abcd1234', mediaType: 'image/png', width: 1, height: 1 }
  const picture = { type: 'image', attachment }
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+iFBoAAAAASUVORK5CYII=', 'base64')
  const photo = { ...user('这张图是什么？'), content: [picture, textBlock('这张图是什么？')] }
  const followUp = [photo, { role: 'assistant', content: '已看图' }, user('左边有什么？')]
  let reads = 0, uploads = 0, account = credential, refuse = '', uri
  const tasks = [], calls = []
  const host = 'tos-d-x-test.bytedancevod.com'
  const client = createAdapter({
    roster: { models: [{ id: 'vision', function: 'solo_agent', multimodal: true }] },
    credentialOf: async () => account, identityOf: async () => identity,
    resolveAttachments: () => ({
      async readImageRequest(ref, target, signal) {
        reads++
        assert.equal(ref, attachment)
        assert.ok(target.maxImageBytes > bytes.length && !signal.aborted)
        if (refuse === 'read') throw new Error('sensitive local path')
        return { ...attachment, data: new Uint8Array(bytes) }
      },
    }),
    fetchImpl: async (url, init) => {
      const { hostname, pathname, searchParams } = new URL(url)
      const action = searchParams.get('Action') ?? (init.method === 'PUT' ? 'upload' : pathname.split('/').at(-1))
      calls.push(action)
      assert.equal(init.redirect, 'error')
      if (hostname !== 'trae-api-cn.mchost.guru') {
        assert.ok(!JSON.stringify(init.headers).includes(credential.accessToken))
        assert.equal(init.headers['X-Ide-Token'], undefined)
      }
      if (action === 'get_resource_upload_token') {
        assert.equal(hostname, 'trae-api-cn.mchost.guru')
        return Response.json({ service_id: 'mock-service', session_token: 'mock-session', access_key_id: 'mock-id', secret_access_key: 'test-secret' })
      }
      if (action === 'ApplyImageUpload') {
        assert.equal(hostname, 'imagex.bytedanceapi.com')
        assert.equal(init.method, 'GET')
        assert.equal(init.headers['x-amz-security-token'], 'mock-session')
        assert.ok(searchParams.get('StoreKeys').startsWith('cn/' + account.userId + '/image/'))
        uri = 'tos-test/object-' + (uploads + 1)
        return Response.json({ Result: { UploadAddress: {
          UploadHosts: [refuse === 'host' ? host + '.invalid' : host],
          StoreInfos: [{ StoreUri: uri, Auth: 'object-grant' }], SessionKey: 'session',
        } } })
      }
      if (action === 'upload') {
        assert.equal(hostname, host)
        assert.equal(init.headers.Authorization, 'object-grant')
        assert.match(init.headers['Content-CRC32'], /^[0-9a-f]{8}$/)
        assert.deepEqual(init.body, bytes)
        uploads++
        return new Response('', { status: refuse === 'put' ? 403 : 200 })
      }
      if (action === 'CommitImageUpload') {
        assert.deepEqual(JSON.parse(init.body).SuccessOids, [uri])
        return Response.json({ Result: { Results: [{ Uri: refuse === 'commit' ? 'foreign' : uri }] } })
      }
      if (action === 'check_content') {
        assert.equal(JSON.parse(init.body).uri, uri)
        return Response.json({ pass: refuse !== 'content' })
      }
      assert.equal(action, 'create_agent_task')
      tasks.push(decryptTask(init))
      return new Response('event:message\ndata:{"response":"OK"}\n\nevent:turn_completion\ndata:{}\n\n',
        { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  async function run(history, sessionId = 'A', error) {
    const before = tasks.length
    let finish
    for await (const chunk of client.stream({ model: 'vision', sessionId, messages: history })) {
      if (chunk.type === 'finish') finish = chunk.reason
    }
    if (error) {
      assert.equal(finish.failure?.code, error)
      assert.equal(tasks.length, before)
      assert.doesNotMatch(finish.failure.message, /sensitive|test-secret|mock-session|object-grant/)
      return
    }
    assert.equal(finish.kind, 'stop')
    assert.equal(tasks.length, before + 1)
    const task = tasks.at(-1)
    assert.equal(task.query, task.user_input.query)
    const parts = JSON.parse(task.query)
    assert.deepEqual(task.user_input.messages, parts.map((part) => part.type === 'image'
      ? { type: 'image', image_id: part.data.image_id }
      : { type: 'text', text_content: part.data.content }))
    assert.doesNotMatch(JSON.stringify(task), /iVBOR|abcd1234|mock-session|object-grant|test-secret/)
    return parts
  }
  const first = await run([photo, reminder('time-context', 'now')])
  assert.deepEqual(calls, ['get_resource_upload_token', 'ApplyImageUpload', 'upload', 'CommitImageUpload', 'check_content', 'create_agent_task'])
  assert.deepEqual(first[1], { type: 'image', data: { image_id: 'tos-test/object-1' } })
  assert.deepEqual((await run(followUp))[1], first[1], 'a follow-up keeps the previous photo')
  const step = [photo, { role: 'assistant', content: [{ type: 'tool-call', id: 'c', name: 'read', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c', content: 'tool text' }]
  assert.deepEqual((await run(step))[1], first[1], 'a tool step keeps the current photo')
  assert.equal(uploads, 1)
  assert.equal(reads, 1)
  assert.equal((await run(followUp, 'B')).length, 1, 'no cross-session history reuse')
  account = { ...credential, userId: 'u2' }
  assert.equal((await run(followUp)).length, 1, 'no cross-account history reuse')
  assert.notDeepEqual((await run([photo]))[1], first[1])
  assert.equal(uploads, 2)
  const fromTool = await run([user('看最新工具截图'), { role: 'tool', content: [picture] }], 'C')
  assert.equal(fromTool[1].type, 'image')
  assert.equal(uploads, 3)
  const before = calls.length
  await run([{ role: 'user', content: Array(6).fill(picture) }], 'too-many', 'UNSUPPORTED_CONTENT')
  await run([{ role: 'user', content: [{ ...picture, offloaded: true }] }], 'offloaded', 'UNSUPPORTED_CONTENT')
  await run([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.invalid/file' } }] }], 'external', 'UNSUPPORTED_CONTENT')
  assert.equal(calls.length, before)
  for (refuse of ['read', 'host', 'put', 'commit', 'content']) {
    const count = uploads
    await run([photo], 'failure', 'IMAGE_UPLOAD_FAILED')
    if (refuse === 'host' || refuse === 'read') assert.equal(uploads, count)
  }
  refuse = ''
  const count = uploads
  await run([photo], 'failure')
  assert.equal(uploads, count + 1, 'failed uploads were not cached')
}


const nested = new (await import('../lib/protocol-solo.js')).StreamFolder()
assert.equal(nested.fold('message', { data: { content: 'nested-ok' } }).chunks[0].content, 'nested-ok')
assert.equal(nested.fold('turn_completion', { result: { response: 'final-ok' }, finish_reason: 'stop' }).chunks[0].content, 'final-ok')
const thoughtWithAnswer = new (await import('../lib/protocol-solo.js')).StreamFolder()
const thoughtChunks = thoughtWithAnswer.fold('thought', { reasoning_content: 'internal', thought: 'visible' }).chunks
assert.deepEqual(thoughtChunks, [{ reasoning_content: 'internal' }, { content: 'visible' }])
const bareThought = new (await import('../lib/protocol-solo.js')).StreamFolder()
assert.deepEqual(bareThought.fold('thought', { thought: 'visible-only' }).chunks, [{ content: 'visible-only' }])

console.log('PASS: encrypted create_agent_task request, required headers, multi-turn shaping, and task SSE events')
