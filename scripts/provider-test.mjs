#!/usr/bin/env node
/**
 * Unit tests for the provider half: identity selection, request shaping, SSE
 * decoding, and the adapter's stream contract.
 *
 * Every case here is a bug that was actually hit while building this, written
 * down so it cannot come back:
 *
 *  - the device id must be the NUMERIC `icube-dc` entry (a telemetry UUID gets
 *    `4011` on every model, which looks like throttling),
 *  - `content` must be an array (a plain string is `4001 ... cannot unmarshal`),
 *  - a refusal arrives as HTTP 200 with an `event:error` frame, so a status check
 *    alone reports an empty answer instead of the refusal,
 *  - a stream that ends with nothing must be an error, not a success.
 *
 *   node scripts/provider-test.mjs
 */
import assert from 'node:assert/strict'

import { canonicalDeviceCenterEntry, normalizeVersionCode, VERSION_CODE_FALLBACK, buildHeaders } from '../lib/identity.js'
import { decodeFrame, FrameSplitter, StreamFolder, TraeStreamError, refusalOf, ACCOUNT_FAILURES } from '../lib/protocol-solo.js'
import { toModel, isChatModel } from '../lib/directory.js'
import { createAdapter } from '../lib/adapter.js'

//#region identity
{
  // The numeric entry wins even when an `aha-` entry sits beside it. This is the
  // exact shape of a real install, and picking the wrong one cost hours.
  const storage = {
    'iCubeAuthInfo://icube-dc:aha-198051ec6594ee414fa052577bbab0e0': 'x',
    'iCubeAuthInfo://icube-dc:662368565596612': 'y',
    'telemetry.machineId': 'm',
    'telemetry.devDeviceId': 'uuid-should-not-win',
  }
  assert.equal(canonicalDeviceCenterEntry(storage), '662368565596612')

  // A machine with only the `aha` entry keeps its identity rather than losing it.
  assert.equal(canonicalDeviceCenterEntry({ 'iCubeAuthInfo://icube-dc:aha-1': 'x' }), 'aha-1')

  // Nothing usable: undefined, so the caller falls back deliberately.
  assert.equal(canonicalDeviceCenterEntry({}), undefined)

  // Two numeric entries are ambiguous: neither is guessed at.
  assert.equal(
    canonicalDeviceCenterEntry({ 'iCubeAuthInfo://icube-dc:111': 'a', 'iCubeAuthInfo://icube-dc:222': 'b' }),
    undefined,
  )

  // A dotted build version cannot bind; the gateway wants an integer.
  assert.equal(normalizeVersionCode('2.3.113839'), VERSION_CODE_FALLBACK)
  assert.equal(normalizeVersionCode('20260716'), '20260716')
  assert.equal(normalizeVersionCode(''), VERSION_CODE_FALLBACK)
  assert.equal(normalizeVersionCode(undefined), VERSION_CODE_FALLBACK)

  // Both auth headers must be present: the gateway binds the pair.
  const headers = buildHeaders(
    { accessToken: 'tok' },
    { machineId: 'm', deviceId: 'd', platform: 'win32', buildVersion: '2.3.1', appVersion: '3.3.65' },
  )
  assert.equal(headers.Authorization, 'Cloud-IDE-JWT tok')
  assert.equal(headers['X-Ide-Token'], 'tok')
  assert.equal(headers['x-machine-id'], 'm')
  assert.equal(headers['x-device-id'], 'd')
  assert.equal(headers['x-app-version-code'], VERSION_CODE_FALLBACK)
  assert.match(headers['x-flow-traceparent'], /^04-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
}
//#endregion

//#region frames and folding
{
  // A frame split anywhere must still decode; the splitter owns that.
  const splitter = new FrameSplitter()
  assert.deepEqual(splitter.push('event:output\ndata:{"response":"你'), [])
  const rest = splitter.push('好"}\n\n')
  assert.equal(rest.length, 1)
  const decoded = decodeFrame(rest[0])
  assert.equal(decoded.event, 'output')
  assert.deepEqual(decoded.data, { response: '你好' })

  // CRLF streams are normalised rather than silently producing no frames.
  const crlf = new FrameSplitter()
  const frames = crlf.push('event:output\r\ndata:{"response":"a"}\r\n\r\n')
  assert.equal(frames.length, 1)
  assert.equal(decodeFrame(frames[0]).data.response, 'a')

  // `[DONE]` and a body-less frame are both terminal, not parse failures.
  assert.equal(decodeFrame('event:done\ndata:[DONE]').event, 'done')
  assert.equal(decodeFrame('event:output').data, undefined)

  // Folding: one word per frame becomes one delta per word, and the whole turn is
  // accumulated so an empty answer can be told apart from a real one.
  const folder = new StreamFolder()
  assert.deepEqual(folder.fold('metadata', { session_id: 's1', model: 'm' }).chunks, [])
  assert.deepEqual(folder.fold('timing_cost', { name: 'x' }).chunks, [])
  assert.deepEqual(folder.fold('output', { response: '你', reasoning_content: '' }).chunks, [{ content: '你' }])
  assert.deepEqual(folder.fold('output', { response: '好', reasoning_content: '' }).chunks, [{ content: '好' }])
  assert.equal(folder.content, '你好')
  assert.equal(folder.empty, false)
  const done = folder.fold('done', { finish_reason: 'stop' })
  assert.equal(done.done, true)
  assert.equal(folder.finishReason, 'stop')

  // A refusal inside a 200 body must throw, with the code preserved.
  const refusing = new StreamFolder()
  assert.throws(() => refusing.fold('error', { code: 4011, message: 'private detail' }), (error) => {
    assert.ok(error instanceof TraeStreamError)
    assert.equal(error.code, 4011)
    assert.doesNotMatch(error.message, /private detail/)
    assert.match(error.message, /rate limit/)
    return true
  })

  // Which codes are worth another account, and which are about the request.
  assert.ok(ACCOUNT_FAILURES.has(4011))
  assert.ok(ACCOUNT_FAILURES.has(4008))
  assert.ok(ACCOUNT_FAILURES.has(1001))
  assert.ok(!ACCOUNT_FAILURES.has(4001), 'a channel mismatch must not be retried on another account')

  // An unknown code still identifies the failure without including a raw body.
  const unknown = refusalOf({ code: 9999, message: 'weird' })
  assert.match(unknown.message, /9999/)
  assert.doesNotMatch(unknown.message, /weird/)

  // Tool-call fragments accumulate under one index, which is how a client
  // reassembles a streamed call.
  const tools = new StreamFolder()
  const first = tools.fold('output', { tool_calls: [{ id: 'c1', function: { name: 'read' } }] }).chunks
  assert.equal(first[0].tool_calls[0].index, 0)
  assert.equal(first[0].tool_calls[0].function.name, 'read')
  const second = tools.fold('output', { tool_calls: [{ id: 'c1', function: { arguments: '{"p":' } }] }).chunks
  assert.equal(second[0].tool_calls[0].index, 0)
  assert.equal(tools.toolCalls[0].arguments, '{"p":')
  assert.equal(tools.toolCalls[0].name, 'read')

  // Candidate envelope fixture only; the reference Trae client does not
  // confirm that a generic SSE event may carry this body-level kind.
  const wrapped = new StreamFolder()
  wrapped.fold('message', {
    type: 'tool_call',
    tool_call: { id: 'wrapped-1', function_call: { name: 'read', arguments: '{}' } },
  })
  assert.equal(wrapped.toolCalls[0].name, 'read')
  assert.equal(wrapped.incompleteToolCall, false)

  // Candidate shape fixture only: not captured from a live Trae response.
  // It exercises the incremental function_call case without asserting Trae's
  // actual wire contract.
  const candidateShape = new StreamFolder()
  const frame1 = candidateShape.fold('output', {
    response: '',
    tool_calls: [
      { index: 0, id: 'call_f082675fb2b84645812977de', type: 'function', function_call: { name: 'get_weather', arguments: '{"' } },
    ],
  }).chunks
  assert.equal(frame1[0].tool_calls[0].function.name, 'get_weather')
  const frame2 = candidateShape.fold('output', {
    response: '',
    tool_calls: [
      { index: 0, id: '', type: 'function', function_call: { name: '', arguments: 'city":"上海"}' } },
    ],
  }).chunks
  // The name from frame 1 survives; the empty string in frame 2 is "absent".
  assert.equal(candidateShape.toolCalls[0].name, 'get_weather')
  assert.equal(candidateShape.toolCalls[0].id, 'call_f082675fb2b84645812977de')
  assert.equal(candidateShape.toolCalls[0].arguments, '{"city":"上海"}')
  assert.match(candidateShape.toolCallDiagnostic, /name=yes\(string@function_call\.name\)/)
  assert.match(candidateShape.toolCallDiagnostic, /arg=string@function_call\.arguments,fragments=2/)
  assert.match(candidateShape.toolCallDiagnostic, /keys=index,id,type,function_call/)
  // Only the first fragment carries a name, so the delta must not repeat one.
  assert.equal(frame2[0].tool_calls[0].function.name, undefined)
  assert.equal(frame2[0].tool_calls[0].index, 0)
  assert.equal(frame2[0].tool_calls[0].id, frame1[0].tool_calls[0].id)

  // The same name is not a reason to combine calls with distinct wire keys.
  for (const keys of [[{ id: 'a' }, { id: 'b' }], [{ index: 0 }, { index: 1 }]]) {
    const parallel = new StreamFolder()
    for (const key of keys) parallel.foldToolCall({ ...key, function_call: { name: 'read', arguments: '{}' } })
    assert.equal(parallel.toolCalls.length, 2)
    assert.equal(parallel.incompleteToolCall, false)
  }

  // Trae task tool calls arrive as `tool_call` events wrapped in run_mcp, with
  // argument pieces replaced whole-so-far or appended incrementally.
  const taskTools = new StreamFolder([{ name: 'get_weather' }])
  assert.deepEqual(taskTools.fold('tool_call', {
    toolcall_id: 'call-weather',
    tool_name: 'run_mcp',
    arguments: { server_name: 'client', tool_name: 'get_weather', args: { city: '上' } },
  }).chunks, [])
  assert.deepEqual(taskTools.fold('tool_call', {
    toolcall_id: 'call-weather',
    arguments: { args: { city: '上海' } },
  }).chunks, [])
  const taskDone = taskTools.fold('turn_completion', { finish_reason: 'tool_calls' })
  assert.equal(taskDone.done, true)
  assert.equal(taskTools.toolCalls[0].id, 'call-weather')
  assert.equal(taskTools.toolCalls[0].name, 'get_weather')
  assert.equal(taskTools.toolCalls[0].arguments, '{"city":"上海"}')
  assert.equal(taskTools.incompleteToolCall, false)
  assert.equal(taskDone.chunks.find((chunk) => chunk.tool_calls).tool_calls[0].function.name, 'get_weather')

  // A deferred tool executed through DeferExecuteTool unwraps to the same call.
  const deferred = new StreamFolder([{ name: 'skill' }])
  deferred.fold('tool_call', {
    toolcall_id: 'call-skill',
    tool_name: 'DeferExecuteTool',
    arguments: { tool_name: 'skill', args: { name: 'dsh-doc' } },
  })
  const deferredDone = deferred.fold('turn_completion', { finish_reason: 'tool_calls' })
  assert.equal(deferred.toolCalls[0].name, 'skill')
  assert.equal(deferred.toolCalls[0].arguments, '{"name":"dsh-doc"}')
  assert.equal(deferredDone.chunks.find((chunk) => chunk.tool_calls).tool_calls[0].function.name, 'skill')

  // Trae's own discovery/cloud calls are not DSH tools.
  const filtered = new StreamFolder([{ name: 'read' }])
  filtered.fold('tool_call', { toolcall_id: 'search-1', tool_name: 'ToolSearch', arguments: { query: 'read' } })
  filtered.fold('tool_call', { toolcall_id: 'cloud-1', tool_name: 'run_mcp', require_local_execution: false, arguments: {} })
  filtered.fold('tool_call', { toolcall_id: 'child-1', tool_name: 'read', parent_agent_run_id: 'parent', arguments: {} })
  assert.equal(filtered.fold('turn_completion', { finish_reason: 'stop' }).chunks.length, 0)
  assert.equal(filtered.toolCalls.length, 0)

  // Native JSON may arrive in fragments or as a snapshot of all bytes so far.
  for (const tail of ['"a.txt"}', '{"path":"a.txt"}']) {
    const streamed = new StreamFolder(['read'])
    streamed.fold('tool_call', { toolcall_id: 'r', tool_name: 'read', arguments: '{"path":' })
    streamed.fold('tool_call', { toolcall_id: 'r', arguments: tail })
    const result = streamed.fold('turn_completion', { finish_reason: 'tool_calls' })
    assert.equal(result.chunks[0].tool_calls[0].function.arguments, '{"path":"a.txt"}')
    assert.equal(streamed.incompleteToolCall, false)
  }

  // The failure diagnostic exposes only field shape and fragment sizes, never
  // the tool id or argument text itself.
  const malformed = new StreamFolder()
  malformed.fold('tool_call', {
    id: 'private-id',
    arguments: '{"private":"value"',
    'customer-secret-991': 'opaque',
  })
  assert.match(malformed.toolCallDiagnostic, /name=no\(missing@-\)/)
  assert.match(malformed.toolCallDiagnostic, /arg=string@arguments,fragments=1/)
  assert.doesNotMatch(malformed.toolCallDiagnostic, /private-id|private|value|customer-secret-991/)
}
//#endregion

//#region directory rows
{
  const row = {
    config_name: 'glm-5.3-flash',
    display_config: { display_name: 'GLM-5.3-Flash', multimodal: true },
    context_window_tokens: { dev: 200000 },
    reasoning_effort_config: { support_thinking: true, options: ['light', 'high', 'extra_high'], default_level: 'extra_high' },
    display_contact_config: JSON.stringify({ consumption_rate: { enable: true, data: { rate: 0.08 } } }),
  }
  const model = toModel(row, 'solo_work_remote')
  assert.equal(model.id, 'glm-5.3-flash')
  assert.equal(model.name, 'GLM-5.3-Flash')
  assert.equal(model.function, 'solo_work_remote')
  assert.equal(model.contextWindow, 200000)
  assert.equal(model.creditMultiplier, 0.08)
  assert.equal(model.multimodal, true)
  assert.deepEqual(model.reasoning, { options: ['light', 'high', 'extra_high'], default: 'extra_high' })
  const infoAdapter = createAdapter({ roster: { models: [model] }, credentialOf: async () => ({ accessToken: 't', userId: 'u' }), identityOf: async () => ({ machineId: 'm', platform: 'win32' }) })
  const info = await infoAdapter.resolveModel('trae', 'glm-5.3-flash')
  assert.deepEqual(info.reasoning.efforts.map((effort) => effort.id), ['light', 'high', 'extra_high'])
  assert.equal(info.reasoning.defaultEffort, 'extra_high')

  // A row with no display name falls back to its id rather than rendering blank.
  assert.equal(toModel({ config_name: 'x' }, 'f').name, 'x')
  // A row with no id is not a model.
  assert.equal(toModel({}, 'f'), undefined)

  // The row-level signals, not a name blocklist. On a real account 18 of 55
  // rows were helpers or custom models; a blocklist passes every helper upstream
  // adds tomorrow, which is how 28 non-models reached the picker.
  const chatRow = (overrides = {}) => ({
    config_name: 'glm-5.3-flash',
    usage: 'chat_completion',
    config_source: 1,
    display_config: { display_name: 'GLM-5.3-Flash' },
    ...overrides,
  })
  assert.equal(isChatModel(chatRow()), true)
  // usage is the definitive test: a helper or a custom-endpoint config is not a model.
  assert.equal(isChatModel(chatRow({ usage: 'custom_model' })), false)
  assert.equal(isChatModel(chatRow({ usage: 'summary' })), false)
  // config_source 3 carries the user's own endpoint and key: not billable here.
  assert.equal(isChatModel(chatRow({ config_source: 3 })), false)
  // A name identical to the id is a red flag ONLY when the id is a bare CONFIG
  // IDENTIFIER. `DeepSeek-V4-Pro` naming itself is a fine display name — the old
  // "display === id" rule dropped real models while keeping their `-Official`
  // twins. The underscore test below is what catches `computer_use_subagent`.
  assert.equal(isChatModel(chatRow({ config_name: 'DeepSeek-V4-Pro', display_config: { display_name: 'DeepSeek-V4-Pro' } })), true)
  assert.equal(isChatModel(chatRow({ config_name: 'deepseek_v4_pro', display_config: { display_name: 'deepseek_v4_pro' } })), false)
  assert.equal(isChatModel(chatRow({ display_config: { display_name: 'glm-5.3-flash' } })), true)
  assert.equal(isChatModel(chatRow({ display_config: { display_name: '-' } })), false)
  assert.equal(isChatModel(chatRow({ display_config: { display_name: '' } })), false)
  assert.equal(isChatModel(chatRow({ display_config: { display_name: 'computer_use_subagent' } })), false)
  // A tenant-configured row (2) may publish its own id as the name and still pass.
  assert.equal(isChatModel(chatRow({ config_source: 2, display_config: { display_name: 'custom_1M' } })), true)
  assert.equal(isChatModel({}), false)
  assert.equal(isChatModel(null), false)
}
//#endregion

//#region adapter stream contract
{
  /** A fetch that answers with the given SSE frames. */
  const sseFetch = (frames) =>
    async () =>
      new Response(frames.map((frame) => `${frame}\n\n`).join(''), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })

  const roster = {
    models: [
      { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', function: 'solo_work_remote', contextWindow: 200000 },
      // Both ids are in the curated common set, so an unconfigured selection
      // offers them: the two-row assertion below is about the ADAPTER, not about
      // the selection filter (which has its own cases).
      { id: 'kimi-k2.5', name: 'Kimi-K2.5', function: 'solo_work_remote' },
    ],
  }
  const credential = { accessToken: 'tok', accountName: 'a', userId: 'u' }
  const identity = { machineId: 'm', deviceId: 'd', platform: 'win32', buildVersion: '2.3.1' }

  /** Collect every chunk of one stream. */
  const collect = async (adapter, options) => {
    const chunks = []
    const withPrompt = options.messages?.length ? options : { ...options, messages: [{ role: 'user', content: 'test' }] }
    for await (const chunk of adapter.stream(withPrompt)) chunks.push(chunk)
    return chunks
  }

  // A normal turn: block-start, deltas, block-end, finish stop.
  {
    const adapter = createAdapter({
      roster,
      credentialOf: async () => credential,
      identityOf: async () => identity,
      fetchImpl: sseFetch([
        'event:metadata\ndata:{"session_id":"s"}',
        'event:output\ndata:{"response":"你","reasoning_content":""}',
        'event:output\ndata:{"response":"好","reasoning_content":""}',
        'event:done\ndata:{"finish_reason":"stop"}',
      ]),
    })
    const chunks = await collect(adapter, { provider: 'trae', model: 'glm-5.3-flash', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
    const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
    assert.equal(text, '你好')
    assert.ok(chunks.some((chunk) => chunk.type === 'block-start' && chunk.blockType === 'text'))
    const end = chunks.find((chunk) => chunk.type === 'block-end')
    assert.deepEqual(end.block, { type: 'text', text: '你好' })
    const finish = chunks.at(-1)
    assert.deepEqual(finish.reason, { kind: 'stop' })
  }

  // A refusal inside HTTP 200 must surface as an error finish, not an empty turn.
  {
    const adapter = createAdapter({
      roster,
      credentialOf: async () => credential,
      identityOf: async () => identity,
      fetchImpl: sseFetch(['event:error\ndata:{"code":4011,"message":"throttled"}', 'event:done\ndata:{"finish_reason":"stop"}']),
    })
    const chunks = await collect(adapter, { provider: 'trae', model: 'glm-5.3-flash', messages: [] })
    const finish = chunks.at(-1)
    assert.equal(finish.reason.kind, 'error')
    assert.equal(finish.reason.failure.code, 'trae-4011')
    assert.equal(finish.reason.failure.retryable, true, 'a rate limit is worth another account')
  }

  // A channel mismatch is NOT retryable: replaying it burns a healthy account.
  {
    const adapter = createAdapter({
      roster,
      credentialOf: async () => credential,
      identityOf: async () => identity,
      fetchImpl: sseFetch(['event:error\ndata:{"code":4001,"message":"bad channel"}']),
    })
    const chunks = await collect(adapter, { provider: 'trae', model: 'glm-5.3-flash', messages: [] })
    const finish = chunks.at(-1)
    assert.equal(finish.reason.failure.code, 'trae-4001')
    assert.equal(finish.reason.failure.retryable, undefined)
  }

  // No credential is a clear instruction, not a transport error.
  {
    const adapter = createAdapter({ roster, credentialOf: async () => undefined, identityOf: async () => identity })
    const chunks = await collect(adapter, { provider: 'trae', model: 'glm-5.3-flash', messages: [] })
    assert.equal(chunks.at(-1).reason.failure.code, 'no-credential')
  }

  // An unknown model says to refresh, rather than calling the wrong channel.
  {
    const adapter = createAdapter({ roster, credentialOf: async () => credential, identityOf: async () => identity })
    const chunks = await collect(adapter, { provider: 'trae', model: 'not-in-roster', messages: [] })
    assert.equal(chunks.at(-1).reason.failure.code, 'unknown-model')
  }

  // A stream that ends with nothing is an error: reporting success is what makes
  // a throttled account look like a broken model.
  {
    const adapter = createAdapter({
      roster,
      credentialOf: async () => credential,
      identityOf: async () => identity,
      fetchImpl: sseFetch(['event:metadata\ndata:{"session_id":"s"}']),
    })
    const chunks = await collect(adapter, { provider: 'trae', model: 'glm-5.3-flash', messages: [] })
    assert.equal(chunks.at(-1).reason.failure.code, 'empty')
  }

  // HTTP failures keep the status and expose only a short diagnostic reason.
  {
    const adapter = createAdapter({
      roster,
      credentialOf: async () => credential,
      identityOf: async () => identity,
      fetchImpl: async () => new Response('nope', { status: 500 }),
    })
    const chunks = await collect(adapter, { provider: 'trae', model: 'glm-5.3-flash', messages: [] })
    assert.equal(chunks.at(-1).reason.failure.code, 'http')
    assert.equal(chunks.at(-1).reason.failure.status, 500)
    assert.match(JSON.stringify(chunks), /nope/)
  }

  // An admission refusal (403) is retried on the SAME account once and then
  // proceeds without rotating or surfacing an error.
  {
    let calls = 0
    const adapter = createAdapter({
      roster,
      credentialOf: async () => credential,
      identityOf: async () => identity,
      admissionRetryDelayMs: 1,
      fetchImpl: async () => (++calls === 1
        ? new Response('{"code":"U002","message":"access_rejected (U002)"}', { status: 403 })
        : sseFetch(['event:output\ndata:{"response":"ok"}', 'event:done\ndata:{"finish_reason":"stop"}'])()),
      nextCredential: () => assert.fail('a 403 retry must not rotate'),
    })
    const chunks = await collect(adapter, { provider: 'trae', model: 'glm-5.3-flash', messages: [] })
    assert.equal(calls, 2)
    assert.equal(chunks.at(-1).reason.kind, 'stop')
  }

  // An account-level HTTP refusal (dead token, admission/risk or throttling)
  // rotates to another account and is remembered; a request-level status stays
  // a plain failure so one bad prompt cannot burn the whole pool.
  for (const [status, outcome, rotations] of [
    [401, 'credential-rejected', 1],
    [403, undefined, 0],
    [429, 'rate-limited', 1],
    [400, undefined, 0],
    [500, undefined, 0],
  ]) {
    let switches = 0
    const failures = []
    const adapter = createAdapter({
      roster,
      credentialOf: async () => credential,
      identityOf: async () => identity,
      fetchImpl: async () => new Response('{"code":1001,"message":"access_rejected (U002)"}', { status }),
      nextCredential: async () => {
        if (switches === 0) {
          switches = 1
          return { ...credential, userId: 'v' }
        }
        return undefined
      },
      rememberFailure: (...args) => failures.push(args),
    })
    const chunks = await collect(adapter, { provider: 'trae', model: 'glm-5.3-flash', messages: [] })
    assert.equal(chunks.at(-1).reason.failure.code, 'http', `status ${status}`)
    assert.equal(chunks.at(-1).reason.failure.status, status)
    assert.equal(switches, rotations, `status ${status}`)
    if (outcome === undefined) assert.deepEqual(failures, [])
    else {
      assert.deepEqual(failures[0], ['u', outcome, 'glm-5.3-flash'])
      assert.equal(failures.length, 2)
    }
  }

  // The adapter advertises every roster row, and none without a channel.
  {
    const adapter = createAdapter({ roster, credentialOf: async () => credential, identityOf: async () => identity })
    const models = await adapter.listModels()
    assert.equal(models.length, 2)
    assert.ok(models.every((model) => adapter.channelOf(model.id) !== undefined))
    assert.equal(adapter.providerInfo().id, 'trae')

    // Multimodal rows advertise image input; text-only rows advertise text only.
    const visual = createAdapter({
      roster: {
        models: [
          { id: 'v', name: 'V', function: 'f', multimodal: true },
          { id: 't', name: 'T', function: 'f', multimodal: false },
        ],
      },
      credentialOf: async () => credential,
      identityOf: async () => identity,
    })
    assert.deepEqual((await visual.listModels())[0].inputModalities, ['text', 'image'])
    assert.deepEqual((await visual.resolveModel('trae', 'v')).inputModalities, ['text', 'image'])
    assert.deepEqual((await visual.resolveModel('trae', 't')).inputModalities, ['text'])
    assert.equal(visual.providerRetryPolicy('trae'), undefined)

    // prepareCall answers for the model it was ASKED about, not a fixed default:
    // DSH sizes the context and exposes reasoning controls from this.
    const prepared = await adapter.prepareCall('trae', 'kimi-k2.5')
    assert.equal(prepared.model.id, 'kimi-k2.5')
    assert.equal(prepared.model.name, 'Kimi-K2.5')
    assert.equal(typeof prepared.stream, 'function')
  }

  // Reasoning deltas are their own block, and both blocks close in order.
  {
    const adapter = createAdapter({
      roster,
      credentialOf: async () => credential,
      identityOf: async () => identity,
      fetchImpl: sseFetch([
        'event:output\ndata:{"response":"","reasoning_content":"think"}',
        'event:output\ndata:{"response":"answer","reasoning_content":""}',
        'event:done\ndata:{"finish_reason":"stop"}',
      ]),
    })
    const chunks = await collect(adapter, { provider: 'trae', model: 'glm-5.3-flash', messages: [] })
    assert.ok(chunks.some((chunk) => chunk.type === 'reasoning-delta' && chunk.text === 'think'))
    const ends = chunks.filter((chunk) => chunk.type === 'block-end')
    assert.equal(ends.length, 2)
    assert.equal(ends[0].block.type, 'reasoning')
    assert.equal(ends[1].block.type, 'text')
  }

  const opts = { provider: 'trae', model: 'glm-5.3-flash', messages: [{ role: 'user', content: 'test' }] }
  const text = 'event:output\ndata:{"response":"ok"}'
  const done = 'event:done\ndata:{"finish_reason":"stop"}'
  const refusal = 'event:error\ndata:{"code":4011,"message":"private detail"}'
  const usage = 'event:token_usage\ndata:{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}'
  const tool = (...tool_calls) => `event:output\ndata:${JSON.stringify({ tool_calls })}`
  const first = tool({ id: 'a', index: 0, function_call: { name: 'read', arguments: '{' } })
  const second = tool({ index: 0, function_call: { arguments: '}' } })
  const toolDone = 'event:done\ndata:{"finish_reason":"tool_calls"}'
  const nativeCall = (toolcall_id, tool_name, args) =>
    `event:tool_call\ndata:${JSON.stringify({ toolcall_id, tool_name, arguments: args })}`
  const adapterFor = (frames, overrides) => createAdapter({
    roster,
    credentialOf: async () => credential,
    identityOf: async () => identity,
    fetchImpl: sseFetch(frames),
    ...overrides,
  })

  // Listing models must not refresh a credential or otherwise start a request.
  for (const available of [false, true]) {
    const adapter = adapterFor([], {
      credentialOf: () => assert.fail('credential refresh'),
      hasCredential: async () => available,
    })
    assert.equal((await adapter.listModels()).length, available ? 2 : 0)
  }

  for (const [frames, code] of [
    [[done], 'empty'],
    [[text], 'truncated'],
    [[first, second], 'truncated'],
    [[first, toolDone], 'incomplete-tool-call'],
    [[text, toolDone], 'incomplete-tool-call'],
    [[tool({ id: 'a', function_call: { arguments: '{}' } }), done], 'incomplete-tool-call'],
  ]) {
    const diagnostics = []
    const chunks = await collect(adapterFor(frames, { log: (line) => diagnostics.push(line) }), opts)
    assert.equal(chunks.at(-1).reason.failure.code, code)
    assert.equal(chunks.filter((c) => c.type === 'finish').length, 1)
    if (code === 'empty') {
      const failure = chunks.at(-1).reason.failure.message
      assert.match(failure, /transport=agent-task status=200 content-type=text\/event-stream bytes=\d+ frames=1 events=done:1 output=false/)
      assert.equal(diagnostics.length, 1)
      assert.equal(diagnostics[0], `[stream] empty ${failure.match(/\[(.*)\]$/)?.[1]}`)
      assert.doesNotMatch(failure, /tok|private detail/)
    }
  }
  // No dispatch on malformed direct or wrapped arguments, even in a mixed batch.
  const partial = '{"path":"private-detail'
  for (const frames of [
    [nativeCall('a', 'read', partial), toolDone],
    [nativeCall('a', 'run_mcp', { tool_name: 'read', args: partial }), done],
    [nativeCall('a', 'read', {}), nativeCall('b', 'read', partial), toolDone],
    [nativeCall('a', 'read', '{"path":"ok"}'), nativeCall('a', 'read', partial), done],
    [nativeCall('a', 'DeferExecuteTool', { tool_name: 'read', args: '[]' }), done],
  ]) {
    const chunks = await collect(adapterFor(frames), opts)
    assert.equal(chunks.at(-1).reason.failure.code, 'incomplete-tool-call')
    assert.equal(chunks.some((chunk) => chunk.type === 'tool-call-delta'), false)
    assert.doesNotMatch(JSON.stringify(chunks), /private-detail/)
  }
  for (const reason of ['length', 'max_tokens', 'max-tokens']) {
    const chunks = await collect(adapterFor([first, `event:done\ndata:{"finish_reason":"${reason}"}`]), opts)
    assert.equal(chunks.at(-1).reason.kind, 'max-tokens')
  }
  {
    // Synthetic candidate event: verify the adapter emits DSH deltas with the
    // expected incremental name/argument fields. This does not prove Trae uses
    // this upstream envelope.
    const chunks = await collect(adapterFor([first, second, toolDone]), opts)
    const deltas = chunks.filter((chunk) => chunk.type === 'tool-call-delta')
    assert.equal(deltas.length, 2)
    assert.deepEqual(deltas[0], {
      type: 'tool-call-delta', index: 0, id: 'a', name: 'read', argumentsDelta: '{',
    })
    assert.deepEqual(deltas[1], {
      type: 'tool-call-delta', index: 0, id: 'a', argumentsDelta: '}',
    })
    assert.equal(chunks.at(-1).reason.kind, 'tool-calls')
  }

  // Raw credential rows can lack accountId. The same canonical key must drive
  // failures, the exclusion set, and the ledger, even on a break at finish.
  {
    const failures = [], exclusions = [], ledger = []
    let attempts = 0
    const adapter = adapterFor([], {
      fetchImpl: async () => sseFetch(++attempts === 1 ? [refusal] : [text, usage, done])(),
      credentialIdOf: (row) => `cn:${row.userId}`,
      nextCredential: async (tried) => {
        exclusions.push([...tried])
        return { ...credential, userId: 'v' }
      },
      rememberFailure: (...args) => failures.push(args),
      recordUsage: async (entry) => ledger.push(entry),
    })
    const types = []
    for await (const chunk of adapter.stream(opts)) {
      types.push(chunk.type)
      if (chunk.type === 'finish') break
    }
    assert.deepEqual(types.slice(-2), ['usage', 'finish'])
    assert.equal(attempts, 2)
    assert.deepEqual(failures, [['cn:u', 'rate-limited', 'glm-5.3-flash']])
    assert.deepEqual(exclusions, [['cn:u']])
    assert.deepEqual(ledger, [{ accountId: 'cn:v', accountName: 'a', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } }])
  }

  // A broken selector cannot loop, resubmit on an unidentifiable row, or
  // switch accounts after even one visible delta.
  for (const [ids, prefix, attempts, selections] of [
    [['a', 'b', 'c', 'd'], [], 3, 2],
    [['a', 'b', 'a'], [], 2, 2],
    [['a', undefined], [], 1, 1],
    [[undefined, 'b'], [], 1, 0],
    [['a', 'b'], [text], 1, 0],
    [['a', 'b'], [first], 1, 0],
    [['a', 'b'], [usage], 1, 0],
    [['a', 'b'], ['event:output\ndata:{"reasoning_content":"think"}'], 1, 0],
  ]) {
    let sent = 0, asked = 0
    const adapter = adapterFor([], {
      credentialIdOf: (row) => row.accountId,
      credentialOf: () => ({ ...credential, accountId: ids[0] }),
      nextCredential: () => ({ ...credential, accountId: ids[++asked] }),
      fetchImpl: async () => { sent++; return sseFetch([...prefix, refusal])() },
    })
    const chunks = await collect(adapter, opts)
    assert.equal(sent, attempts)
    assert.equal(asked, selections)
    assert.equal(chunks.at(-1).reason.failure.code, 'trae-4011')
    assert.doesNotMatch(JSON.stringify(chunks), /private detail/)
  }

  // A lost response may already have been billed; restrictions aren't throttling.
  for (const [code, fetchImpl] of [
    ['transport', async () => { throw new TypeError('private detail') }],
    ['trae-4017', sseFetch(['event:error\ndata:{"code":4017}'])],
  ]) {
    let switches = 0
    const adapter = adapterFor([], { fetchImpl, nextCredential: () => { switches++ } })
    const chunks = await collect(adapter, opts)
    const failure = chunks.at(-1).reason.failure
    assert.equal(failure.code, code)
    assert.equal(failure.retryable, undefined)
    assert.doesNotMatch(failure.message, /private detail/)
    assert.equal(switches, 0)
  }

  // Cancel before starting, during a request, or when the peer falls silent.
  for (const mode of ['before', 'during', 'timeout']) {
    const controller = new AbortController()
    let fetched = 0, switched = 0
    if (mode === 'before') controller.abort()
    const adapter = adapterFor([], {
      idleTimeoutMs: 15,
      fetchImpl: async (_, { signal }) => {
        fetched++
        if (mode === 'during') controller.abort(new Error('private detail'))
        signal.throwIfAborted()
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      },
      nextCredential: () => { switched++ },
    })
    const chunks = await collect(adapter, { ...opts, signal: controller.signal })
    const { reason } = chunks.at(-1)
    assert.equal(reason.kind, mode === 'timeout' ? 'error' : 'aborted')
    assert.equal(reason.failure.code, mode === 'timeout' ? 'timeout' : 'aborted')
    assert.doesNotMatch(JSON.stringify(chunks), /private detail/)
    assert.equal(fetched, mode === 'before' ? 0 : 1)
    assert.equal(switched, 0)
  }

  // Both early return and a timeout after headers must release a detached body.
  for (const earlyReturn of [true, false]) {
    let cancelled = false, requestSignal
    const adapter = adapterFor([], {
      idleTimeoutMs: 15,
      fetchImpl: async (_, { signal }) => {
        requestSignal = signal
        return new Response(new ReadableStream({
          start(stream) { stream.enqueue(new TextEncoder().encode(`${text}\n\n`)) },
          cancel() { cancelled = true },
        }), { headers: { 'content-type': 'text/event-stream' } })
      },
    })
    for await (const chunk of adapter.stream(opts)) {
      if (earlyReturn) {
        assert.equal(chunk.type, 'block-start')
        break
      }
      if (chunk.type === 'finish') assert.equal(chunk.reason.failure.code, 'timeout')
    }
    assert.equal(cancelled, true)
    assert.equal(requestSignal.aborted, true)
  }
}
//#endregion

console.log('PASS: device-id selection (numeric entry wins), version-code binding, shared gateway headers,')
console.log('      frame splitting across chunk and CRLF boundaries, task refusal codes and retryability,')
console.log('      directory, bounded retries, accounting, stream termination, tool IDs, cancellation and timeout.')
