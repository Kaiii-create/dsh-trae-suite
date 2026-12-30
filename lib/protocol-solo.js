/**
 * The Trae task stream: SSE frames and their DSH-compatible deltas.
 *
 * WHY A TRANSLATION LAYER AT ALL
 * Trae's task endpoint emits `thought`, `message`, `tool_call`, `token_usage`,
 * and `turn_completion` SSE events. Some gateway responses still use the older
 * `output` / `done` names, so the folder accepts both without guessing a route.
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
  constructor() {
    this.started = false
    this.content = ''
    this.reasoning = ''
    this.toolCalls = []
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
      this.finishReason = typeof data?.finish_reason === 'string' && data.finish_reason !== '' ? data.finish_reason : 'stop'
      return { chunks, done: true }
    }

    if (event === 'tool_call') {
      const calls = Array.isArray(data?.tool_calls) ? data.tool_calls : [data?.tool_call ?? data]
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
      if (Array.isArray(data?.tool_calls) && data.tool_calls.length > 0) {
        for (const call of data.tool_calls) chunks.push(...this.foldToolCall(call))
        if (chunks.length) this.sawOutput = true
      }
      return { chunks, done: false }
    }

    return { chunks: [], done: false }
  }

  /**
   * Fold one tool-call fragment.
   *
   * Trae streams a call in pieces: the first fragment carries `id` and the
   * function name, later ones only arguments text. They are appended under the
   * same index, which is what OpenAI's streaming contract expects a client to
   * reassemble.
   *
   * TWO WIRE FACTS, both measured, both load-bearing:
   *
   *  - The function is spelled `function_call` (not `function`) — the same
   *    spelling the REQUEST uses for an assistant tool call. Reading only
   *    `function` yields an empty name, and a call the agent cannot map stalls
   *    every task while the text looks fine.
   *  - Later fragments carry `name: ""` and `id: ""` rather than omitting them.
   *    Treating an empty string as a value OVERWRITES the name from the first
   *    fragment, which is exactly the same failure by another route. Empty is
   *    therefore "not present here", never "the name is empty".
   */
  foldToolCall(call) {
    if (call === null || typeof call !== 'object') return []
    const wireFunction = call.function ?? call.function_call
    const rawName = wireFunction?.name
    const name = typeof rawName === 'string' && rawName.trim() !== '' ? rawName : undefined
    const rawArgs = wireFunction?.arguments
    const args = typeof rawArgs === 'string' ? rawArgs : undefined
    const id = typeof call.id === 'string' && call.id.trim() !== '' ? call.id : undefined

    // `index` is what Trae itself uses to correlate fragments, and it is more
    // reliable than matching on a name only the first fragment carries.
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
        ...(wireIndex === undefined ? {} : { wireIndex }),
      })
      index = this.toolCalls.length - 1
    }
    const entry = this.toolCalls[index]
    if (wireIndex !== undefined) entry.wireIndex = wireIndex
    if (name !== undefined && entry.name === '') entry.name = name
    if (typeof args === 'string') entry.arguments += args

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
    if (!this.toolCalls.length) return this.finishReason === 'tool_calls'
    const ids = new Set()
    for (const call of this.toolCalls) {
      if (!call.name || ids.has(call.id)) return true
      ids.add(call.id)
      try {
        const args = JSON.parse(call.arguments)
        if (args === null || typeof args !== 'object' || Array.isArray(args)) return true
      } catch {
        return true
      }
    }
    return false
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
