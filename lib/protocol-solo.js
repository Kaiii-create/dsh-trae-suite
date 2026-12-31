/**
 * The Trae task stream: SSE frames and their DSH-compatible deltas.
 *
 * WHY A TRANSLATION LAYER AT ALL
 * The reference client establishes `thought`, `message`, `output`,
 * `token_usage`, `turn_completion`/`done`/`chat_done`, and `error` events.
 * Tool-call parsing is retained as a guarded, unverified compatibility path
 * until a live event confirms it.
 *
 * WHAT IS MEASURED, NOT GUESSED
 * - A refusal can arrive as HTTP 200 whose first frame is `event:error` with a
 *   numeric `code`, so a caller that only checks the status reports an empty
 *   answer instead of the refusal. `4011` is a rate limit, `4008` exhausted
 *   quota, `1005` a paid-plan requirement, `4001` a request/channel mismatch.
 * - `event:done` carries `finish_reason`; `event:metadata` and
 *   `event:timing_cost` carry no user content and must be skipped.
 */

/**
 * One decoded SSE frame.
 *
 * Returns `{ event, data }` where `data` is the parsed JSON (or `undefined` when
 * the frame carried no parsable body). A frame with no `event:` line is treated
 * as `message`, which is the SSE default.
 */
export function decodeFrame(frame) {
  let event = 'message'
  const dataLines = []
  for (const line of frame.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
  }
  if (dataLines.length === 0) return { event, data: undefined }
  const raw = dataLines.join('\n')
  if (raw === '[DONE]') return { event: 'done', data: undefined }
  try {
    return { event, data: JSON.parse(raw) }
  } catch {
    return { event, data: undefined }
  }
}

/**
 * A refusal Trae reported inside an already-200 stream.
 *
 * Carries the numeric code so the caller can decide whether another ACCOUNT
 * might serve the request (a rate limit or a drained quota) or whether the
 * request itself is wrong (a channel mismatch), which must not be retried.
 */
export class TraeStreamError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'TraeStreamError'
    this.code = code
  }
}

/** Trae's numeric codes, in the words a user can act on. */
const CODE_HINTS = {
  1005: 'this model needs a paid plan on the account',
  3004: 'Trae throttled the shared request queue for this account',
  4001: 'Trae does not serve this model through the channel the request used',
  4008: 'the SOLO quota on this account is exhausted',
  4011: 'Trae throttled this account (a rate limit, not an exhausted balance)',
  4017: 'Trae restricted this account through risk control',
  1001: 'the credential was not accepted',
}

/** Explicit account refusals only. A risk restriction (4017) must stop the request. */
export const ACCOUNT_FAILURES = new Set([1001, 3004, 4008, 4011])

/** Keep the numeric code, never an upstream message that might echo a request. */
export function refusalOf(data) {
  const raw = Number(data?.code ?? data?.Code)
  const code = Number.isSafeInteger(raw) && raw >= 0 ? raw : 0
  return new TraeStreamError(code, CODE_HINTS[code] ?? `Trae refused the request (${code})`)
}

/**
 * Accumulate one model's output across frames.
 *
 * Trae sends ONE WORD PER FRAME in `response` and `reasoning_content`, plus
 * `tool_calls` fragments. This folds them into the deltas an OpenAI client
 * expects, and tracks whether anything at all was produced so a refusal can be
 * told apart from a legitimately empty answer.
 */
export class StreamFolder {
  constructor(tools = []) {
    this.started = false
    this.content = ''
    this.reasoning = ''
    this.toolCalls = []
    this.taskToolCalls = new Map()
    this.declaredTools = new Set((Array.isArray(tools) ? tools : [])
      .map((tool) => typeof tool === 'string' ? tool : tool?.name)
      .filter((name) => typeof name === 'string' && name.trim() !== ''))
    this.taskToolsFinalized = false
    this.invalidTaskCall = false
    this.finishReason = null
    this.model = ''
    this.sessionId = ''
    this.sawOutput = false
    /**
     * The provider's own token counts for this turn, when it reported them.
     *
     * Trae emits a `token_usage` frame near the end of the stream (measured
     * frame: `{prompt_tokens, completion_tokens, total_tokens,
     * cache_read_input_tokens, reasoning_tokens}`). This is the ONLY exact
     * accounting the upstream gives; everything else DSH shows is an estimate.
     * Left undefined until a frame arrives, because "no usage reported" and
     * "used zero tokens" are different facts.
     */
    this.usage = undefined
  }

  /**
   * Fold one frame into a list of OpenAI chunks.
   *
   * Returns `{ chunks, done }`. `done` is true on the frame carrying the finish
   * reason, so the caller can stop reading without waiting for the socket.
   */
  fold(event, data) {
    // Candidate envelope compatibility: some APIs put an event kind in the
    // JSON body while the SSE event name is generic. The reference Trae client
    // does not confirm this shape; retain only as an unverified fallback.
    const bodyEvent = typeof data?.event === 'string' ? data.event
      : typeof data?.type === 'string' ? data.type
        : typeof data?.kind === 'string' ? data.kind : ''
    if (['tool_call', 'tool_calls', 'tool_call_delta', 'function_call'].includes(bodyEvent)) event = bodyEvent

    if (event === 'metadata') {
      if (typeof data?.session_id === 'string') this.sessionId = data.session_id
      if (typeof data?.model === 'string' && data.model !== '') this.model = data.model
      return { chunks: [], done: false }
    }
    // `timing_cost` is telemetry with no user content.
    if (event === 'timing_cost') return { chunks: [], done: false }

    /**
     * Token accounting for this turn.
     *
     * No content and no delta: it becomes the `usage` StreamChunk, which is what
     * DSH's own meter reads. Dropping this frame (as this used to) is why the
     * Trae provider's usage read as zero while the model had obviously answered.
     */
    if (event === 'token_usage') {
      const usage = data?.usage !== null && typeof data?.usage === 'object' ? data.usage : data
      this.usage = {
        ...this.usage,
        inputTokens: numberOr(usage?.prompt_tokens ?? usage?.input_tokens, this.usage?.inputTokens ?? 0),
        outputTokens: numberOr(usage?.completion_tokens ?? usage?.output_tokens, this.usage?.outputTokens ?? 0),
        totalTokens: numberOr(usage?.total_tokens, this.usage?.totalTokens ?? 0),
        ...(numberOr(usage?.cache_read_input_tokens, 0) > 0
          ? { cacheReadTokens: numberOr(usage?.cache_read_input_tokens, 0) }
          : {}),
        ...(numberOr(usage?.reasoning_tokens, 0) > 0 ? { reasoningTokens: numberOr(usage?.reasoning_tokens, 0) } : {}),
      }
      return { chunks: [], done: false }
    }

    if (event === 'error') {
      throw refusalOf(data)
    }

    if (['done', 'response_done', 'stream_done', 'turn_completion', 'chat_done'].includes(event)) {
      const finalText = textFromEvent(data)
      const chunks = []
      if (finalText !== '') {
        this.content += finalText
        this.sawOutput = true
        chunks.push({ content: finalText })
      }
      const toolChunks = this.finalizeTaskToolCalls()
      if (toolChunks.length) {
        chunks.push(...toolChunks)
        this.sawOutput = true
      }
      this.finishReason = typeof data?.finish_reason === 'string' && data.finish_reason !== '' ? data.finish_reason : 'stop'
      return { chunks, done: true }
    }

    // Trae's task stream sends a real tool call as `event: tool_call` with
    // `toolcall_id`, `tool_name`, and argument pieces in `arguments`/`args`.
    // Each key's string may be whole-so-far or incremental, so wait for the
    // turn to finish before merging and handing one complete call to DSH.
    if (event === 'tool_call' && isTaskToolCall(data)) {
      if (data?.parent_agent_run_id || data?.require_local_execution === false) return { chunks: [], done: false }
      this.foldTaskToolCall(data)
      return { chunks: [], done: false }
    }

    if (['tool_call', 'tool_calls', 'tool_call_delta', 'function_call'].includes(event)) {
      const calls = Array.isArray(data?.tool_calls)
        ? data.tool_calls
        : [data?.tool_call ?? data?.function_call ?? data]
      const chunks = calls.flatMap((call) => this.foldToolCall(call))
      if (chunks.length) this.sawOutput = true
      return { chunks, done: false }
    }

    if (['thought', 'output', 'message', 'delta', 'content', 'text', 'answer', 'chunk', 'output_delta', 'message_delta'].includes(event)) {
      const chunks = []
      // Trae's `thought` frame can carry BOTH fields: `reasoning_content` is
      // analysis, while `thought`/`response` is visible answer text. Do not
      // classify the whole frame as reasoning or the final answer disappears.
      let reasoning = textFromEvent(data, { reasoningOnly: true })
      let content = textFromEvent(data, { thought: event === 'thought' && reasoning !== '' })
      // In the reference trae.js client, a bare `thought` is visible answer
      // text. Only an explicit reasoning_content/reasoning field belongs in the
      // analysis lane; otherwise the DSH composer would show analysis forever
      // and leave the answer empty.
      if (event === 'thought' && reasoning === '' && typeof data?.thought === 'string') content = data.thought
      if (reasoning !== '') {
        this.reasoning += reasoning
        this.sawOutput = true
        chunks.push({ reasoning_content: reasoning })
      }
      if (content !== '') {
        this.content += content
        this.sawOutput = true
        chunks.push({ content })
      }
      const nestedCalls = Array.isArray(data?.tool_calls) ? data.tool_calls
        : data?.tool_call !== undefined ? [data.tool_call]
          : data?.function_call !== undefined ? [data.function_call] : []
      if (nestedCalls.length > 0) {
        for (const call of nestedCalls) chunks.push(...this.foldToolCall(call))
        if (chunks.length) this.sawOutput = true
      }
      return { chunks, done: false }
    }

    return { chunks: [], done: false }
  }

  /** Accumulate one native Trae task tool-call fragment. */
  foldTaskToolCall(data) {
    const id = String(data?.toolcall_id ?? data?.tool_call_id ?? data?.toolCallId ?? '').trim()
    const name = String(data?.tool_name ?? data?.name ?? '').trim()
    if (!id && !name) return
    const key = id || `name:${name}`
    let entry = this.taskToolCalls.get(key)
    if (!entry) {
      entry = { id: id || `call_${this.taskToolCalls.size}`, name, pieces: [] }
      this.taskToolCalls.set(key, entry)
    }
    if (name) entry.name = name
    const args = data?.arguments ?? data?.args
    if (args !== undefined && args !== null && args !== '') entry.pieces.push(args)
  }

  /** Merge Trae's whole-so-far/incremental argument pieces into DSH deltas. */
  finalizeTaskToolCalls() {
    if (this.taskToolsFinalized) return []
    this.taskToolsFinalized = true
    const chunks = []
    const calls = []
    const usedIds = new Set(this.toolCalls.map((call) => call.id))
    let index = this.toolCalls.length
    for (const raw of this.taskToolCalls.values()) {
      const merged = mergeTaskArguments(raw.pieces)
      const unwrapped = merged && unwrapTaskCall(raw.name, merged, this.declaredTools)
      if (!unwrapped) {
        // Keep the batch atomic. A partial call must never become a call with {}.
        this.invalidTaskCall = true
        return []
      }
      const name = resolveTaskToolName(unwrapped.name, this.declaredTools)
      if (!name || (TRAE_OWN_TOOLS.has(name) && !this.declaredTools.has(name))) continue
      let callId = raw.id || `call_${index}`
      while (usedIds.has(callId)) callId = `${callId}_${index}`
      usedIds.add(callId)
      const serialized = JSON.stringify(unwrapped.args)
      calls.push({
        id: callId,
        name,
        arguments: serialized,
        argumentFragments: raw.pieces.length,
        argumentLengths: raw.pieces.map((piece) => typeof piece === 'string' ? piece.length : JSON.stringify(piece).length).slice(0, 8),
        namePath: 'tool_name',
        nameType: 'string',
        argumentPath: 'arguments',
        argumentType: 'object',
        shape: 'tool_call',
      })
      chunks.push({
        tool_calls: [{ index: index++, id: callId, type: 'function', function: { name, arguments: serialized } }],
      })
    }
    this.toolCalls.push(...calls)
    return chunks
  }

  /**
   * Fold a tool-call fragment using the currently supported candidate shapes.
   *
   * The reference Trae client does not expose this event contract. Keep the
   * parser guarded by incompleteToolCall and treat shape/merge rules as
   * unverified until a sanitized live event confirms them.
   */
  foldToolCall(call) {
    if (call === null || typeof call !== 'object') return []
    const wireFunction = call.function ?? call.function_call ?? call
    const functionPath = call.function !== undefined ? 'function' : call.function_call !== undefined ? 'function_call' : ''
    const prefix = functionPath === '' ? [] : [functionPath]
    const nameField = firstToolField(wireFunction, ['name', 'tool_name', 'toolName', 'function_name', 'functionName'], 0, prefix)
      ?? firstToolField(call, ['name', 'tool_name', 'toolName', 'function_name', 'functionName'])
    const rawName = nameField?.value
    const name = typeof rawName === 'string' && rawName.trim() !== '' ? rawName : undefined
    const argsField = firstToolField(wireFunction, ['arguments', 'args', 'input', 'parameters', 'params', 'tool_input', 'toolInput'], 0, prefix)
      ?? firstToolField(call, ['arguments', 'args', 'input', 'parameters', 'params', 'tool_input', 'toolInput'])
    const rawArgs = argsField?.value
    const args = normalizeArguments(rawArgs)
    const id = typeof call.id === 'string' && call.id.trim() !== '' ? call.id : undefined

    // When present, a wire index can correlate candidate fragments more
    // safely than a name that may be absent on continuations.
    const wireIndex = Number.isSafeInteger(call.index) && call.index >= 0 ? call.index : undefined
    // A name isn't a call id: parallel calls to the same tool are common. For
    // an anonymous continuation, only an unambiguous match is safe.
    const matches = (entry) => {
      if (wireIndex !== undefined && entry.wireIndex !== undefined && entry.wireIndex !== wireIndex) return false
      if (id !== undefined) return entry.id === id
      if (wireIndex !== undefined) return entry.wireIndex === wireIndex
      return name === undefined || name === entry.name
    }
    let index = this.toolCalls.findIndex(matches)
    if (index !== -1 && index !== this.toolCalls.findLastIndex(matches)) index = -1
    if (index === -1) {
      this.toolCalls.push({
        id: id ?? `call_${this.toolCalls.length}`,
        name: name ?? '',
        arguments: '',
        argumentFragments: 0,
        argumentLengths: [],
        namePath: nameField?.path,
        nameType: nameField ? typeof rawName : 'missing',
        argumentPath: argsField?.path,
        argumentType: argsField ? typeof rawArgs : 'missing',
        shape: safeShape(call),
        ...(wireIndex === undefined ? {} : { wireIndex }),
      })
      index = this.toolCalls.length - 1
    }
    const entry = this.toolCalls[index]
    if (wireIndex !== undefined) entry.wireIndex = wireIndex
    if (name !== undefined && entry.name === '') {
      entry.name = name
      entry.namePath = nameField?.path
      entry.nameType = typeof rawName
    }
    if (typeof args === 'string') {
      entry.arguments += args
      entry.argumentFragments++
      if (entry.argumentLengths.length < 8) entry.argumentLengths.push(args.length)
      if (entry.argumentPath === undefined) entry.argumentPath = argsField?.path
      if (entry.argumentType === 'missing' && argsField !== undefined) entry.argumentType = typeof rawArgs
    }

    return [
      {
        tool_calls: [
          {
            index,
            id: entry.id,
            type: 'function',
            function: {
              ...(name === undefined ? {} : { name }),
              ...(args === undefined ? {} : { arguments: args }),
            },
          },
        ],
      },
    ]
  }

  /** Never dispatch a missing or partially streamed call as a successful one. */
  get incompleteToolCall() {
    if (this.invalidTaskCall) return true
    if (!this.toolCalls.length) return this.finishReason === 'tool_calls'
    const ids = new Set()
    for (const call of this.toolCalls) {
      if (!call.name || ids.has(call.id)) return true
      ids.add(call.id)
      if (call.arguments.trim() === '') return true
      try { JSON.parse(call.arguments) } catch { return true }
    }
    return false
  }

  /** Safe diagnostics for a failed tool turn; never includes argument contents. */
  get toolCallDiagnostic() {
    if (this.invalidTaskCall) return 'invalid task tool arguments'
    if (!this.toolCalls.length) return `count=0 finish=${this.finishReason ?? 'none'}`
    const calls = this.toolCalls.map((call, index) => {
      let json = 'invalid'
      try { JSON.parse(call.arguments) ; json = 'valid' } catch {}
      return `${index}:name=${call.name ? 'yes' : 'no'}(${call.nameType}@${call.namePath ?? '-'})`
        + `,id=${call.id ? 'yes' : 'no'},args=${call.arguments.length},json=${json}`
        + `,arg=${call.argumentType}@${call.argumentPath ?? '-'},fragments=${call.argumentFragments}`
        + `,sizes=${call.argumentLengths.join(',') || '-'},keys=${call.shape}`
    })
    return `count=${this.toolCalls.length} ${calls.join(';')}`
  }

  /**
   * Whether this turn produced nothing a user can see.
   *
   * A stream that ends without content, reasoning or a tool call is an empty
   * answer, and reporting it as success is what makes a throttled account look
   * like a broken model.
   */
  get empty() {
    return !this.sawOutput
  }
}

const TRAE_DISPATCH_TOOLS = new Set(['ToolSearch', 'DeferExecuteTool', 'Agent', 'SendMessage', 'new_context', 'run_mcp'])
const TRAE_OWN_TOOLS = new Set(['ToolSearch', 'DeferExecuteTool', 'Agent', 'SendMessage', 'new_context'])

function isTaskToolCall(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false
  return typeof data.tool_name === 'string'
    || typeof data.toolcall_id === 'string'
    || typeof data.tool_call_id === 'string'
    || typeof data.toolCallId === 'string'
}

/** Merge Trae task argument pieces: a string is either the whole value so far or its next fragment. */
function mergeTaskArguments(pieces) {
  const keys = new Map()
  let pending = ''
  for (const piece of pieces) {
    let value = piece
    if (typeof value === 'string') {
      pending = value.startsWith(pending) ? value : pending + value
      try { value = JSON.parse(pending) } catch { continue }
      pending = ''
    }
    if (pending.trim() || !value || typeof value !== 'object' || Array.isArray(value)) return undefined
    for (const [key, field] of Object.entries(value)) {
      const entry = keys.get(key) ?? { text: '', raw: undefined, isText: false }
      keys.set(key, entry)
      if (typeof field === 'string') {
        entry.isText = true
        entry.text = entry.text && field.startsWith(entry.text) ? field : entry.text + field
      } else {
        entry.raw = field
      }
    }
  }
  if (pending.trim()) return undefined
  const merged = Object.create(null)
  for (const [key, entry] of keys) {
    if (entry.isText) merged[key] = entry.text
    else if (entry.raw !== undefined) merged[key] = entry.raw
  }
  return merged
}

function taskToolLabel(name, declared) {
  let label = name
  if (TRAE_DISPATCH_TOOLS.has(name)) while (declared.has(label)) label = `client_${label}`
  return label
}

function resolveTaskToolName(name, declared) {
  const raw = String(name ?? '').trim()
  if (declared.has(raw)) return raw
  for (const reserved of TRAE_DISPATCH_TOOLS) {
    if (declared.has(reserved) && raw === taskToolLabel(reserved, declared)) return reserved
  }
  if (raw.startsWith('client_') && declared.has(raw.slice(7))) return raw.slice(7)
  if (declared.size && raw) {
    const plain = raw.toLowerCase().replace(/[\s_.-]+/g, '')
    const same = [...declared].filter((entry) => entry.toLowerCase().replace(/[\s_.-]+/g, '') === plain)
    if (same.length === 1) return same[0]
  }
  return raw
}

/**
 * Trae's dispatch wrappers, unwrapped into the tool DSH actually owns.
 *
 * Trae marks every declared client tool as deferred, so its model reaches a
 * tool through `ToolSearch` (schema lookup, which only the client can answer)
 * or through one of these two wrappers. Dropping the wrappers silently — as
 * this used to — leaves a turn with a thought and no action, which reads as a
 * stalled agent that keeps repeating itself.
 */
const WRAPPER_TOOLS = new Set(['run_mcp', 'DeferExecuteTool'])

function unwrapTaskCall(name, args, declared) {
  const resolved = resolveTaskToolName(name, declared)
  if (!WRAPPER_TOOLS.has(resolved) || declared.has(resolved)) return { name: resolved, args }
  if (resolved === 'run_mcp' && args.server_name != null && !['', 'client'].includes(String(args.server_name)))
    return { name: '', args: {} }
  const inner = String(args.tool_name ?? args.name ?? '').trim()
  if (!inner) return { name: '', args: {} }
  let innerArgs = args.args ?? args.arguments ?? args.tool_args ?? args.input ?? {}
  if (typeof innerArgs === 'string') {
    try { innerArgs = JSON.parse(innerArgs) } catch { return undefined }
  }
  if (!innerArgs || typeof innerArgs !== 'object' || Array.isArray(innerArgs)) return undefined
  return { name: resolveTaskToolName(inner, declared), args: innerArgs }
}

function firstToolField(value, keys, depth = 0, path = []) {
  if (depth > 6 || value === null || typeof value !== 'object') return undefined
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(value, key) && value[key] !== '' && value[key] !== undefined && value[key] !== null)
      return { value: value[key], path: [...path, key].join('.') }
  }
  const knownPathKeys = new Set(['function', 'function_call', 'functionCall', 'tool', 'tool_call', 'data', 'payload', 'body', 'result', 'output', 'message'])
  for (const [key, child] of Object.entries(value)) {
    const found = firstToolField(child, keys, depth + 1, [...path, knownPathKeys.has(key) ? key : '*'])
    if (found !== undefined) return found
  }
  return undefined
}

/** Compact, value-free keys for diagnosing an unfamiliar upstream tool shape. */
function safeShape(value) {
  const safeKeys = new Set([
    'index', 'id', 'type', 'name', 'tool_name', 'toolName', 'function_name', 'functionName',
    'function', 'function_call', 'functionCall', 'tool_call', 'tool_calls', 'arguments', 'args',
    'input', 'parameters', 'params', 'tool_input', 'toolInput', 'event', 'data', 'payload', 'body',
    'result', 'output', 'message', 'role', 'content', 'finish_reason',
  ])
  const keys = Object.keys(value).slice(0, 12)
  return keys.map((key) => safeKeys.has(key) ? key : '*').join(',') || '-'
}

function normalizeArguments(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') return JSON.stringify(value)
  const text = value.trim()
  try { JSON.parse(text); return text } catch {}
  // Some gateway envelopes prefix/suffix the JSON with a label or markdown.
  const start = text.search(/[\[{]/)
  if (start < 0) return text
  for (let end = text.length; end > start; end--) {
    const candidate = text.slice(start, end).trim()
    try { JSON.parse(candidate); return candidate } catch {}
  }
  return text
}

/** A finite non-negative number, or the fallback. */
function numberOr(value, fallback) {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

/** Extract text from task-event envelopes, including nested data/payload/result fields. */
function textFromEvent(data, { thought = false, reasoningOnly = false } = {}) {
  const preferred = reasoningOnly
    ? ['reasoning_content', 'reasoning']
    : thought
    ? ['thought', 'response', 'content', 'text']
    : ['response', 'content', 'text', 'answer', 'delta', 'chunk']
  const visit = (value, depth) => {
    if (depth > 4 || value === null || value === undefined) return ''
    if (typeof value === 'string') return value
    if (Array.isArray(value)) return value.map((item) => visit(item, depth + 1)).filter(Boolean).join('')
    if (typeof value !== 'object') return ''
    for (const key of preferred) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        const text = visit(value[key], depth + 1)
        if (text) return text
      }
    }
    for (const key of ['data', 'payload', 'result', 'body', 'message', 'output']) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        const text = visit(value[key], depth + 1)
        if (text) return text
      }
    }
    return ''
  }
  return visit(data, 0)
}

/** Split a byte stream into SSE frames, tolerating a split anywhere. */
export class FrameSplitter {
  constructor() {
    this.buffer = ''
  }

  /** Feed decoded text, get back whole frames. */
  push(text) {
    // Normalise the line endings BEFORE splitting. A stream may use `\r\n\r\n`
    // between frames, and looking only for `\n\n` on the raw text finds nothing
    // in it — the frames would sit in the buffer until the connection closed,
    // which reads as "the model said nothing".
    this.buffer = (this.buffer + text).replace(/\r\n/g, '\n')
    const frames = []
    let at
    while ((at = this.buffer.indexOf('\n\n')) !== -1) {
      const frame = this.buffer.slice(0, at)
      this.buffer = this.buffer.slice(at + 2)
      if (frame.trim() !== '') frames.push(frame)
    }
    return frames
  }
}
