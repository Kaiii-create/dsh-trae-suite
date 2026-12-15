/**
 * The Trae provider: a DSH `LlmAdapter` that talks the SOLO protocol directly.
 *
 * WHY NOT GO THROUGH AN OPENAI SHIM
 * The connector this replaces runs a loopback HTTP server and lets pi-ai speak
 * OpenAI to it. That is two extra layers whose only job is to change the shape
 * of a stream this file already has to parse. Speaking `StreamChunk` directly
 * means one translation instead of three, no random port, no second bearer, and
 * no "shim not ready yet" state to reason about.
 *
 * WHAT THIS FILE OWNS
 * - turning DSH's `GenerateOptions` into a SOLO request body,
 * - reading the SSE stream and emitting `StreamChunk`s,
 * - deciding whether a failure is worth another ACCOUNT (a rate limit or a
 *   drained quota) or is about the request itself (a channel mismatch).
 */
import { buildHeaders, normalizeVersionCode } from './identity.js'
import { CHAT_PATH, CN_CHAT_HOST } from './directory.js'
import { selectModels } from './catalog.js'
import { outcomeOfCode } from './pool.js'
import {
  ACCOUNT_FAILURES,
  FrameSplitter,
  StreamFolder,
  TraeStreamError,
  buildRequestBody,
  chunkOf,
  decodeFrame,
  refusalOf,
} from './protocol-solo.js'

/** How long the stream may stay silent before the call is abandoned. */
const IDLE_TIMEOUT_MS = 120_000
/** A model id used when a request names none; the selector always names one. */
const DEFAULT_MODEL = 'glm-5.2'

/**
 * The DSH `LlmAdapter` surface, implemented without importing the abstract class.
 *
 * The class is structural: `llm.registerAdapter` only calls these methods, so a
 * plain object with the same shape works and keeps this module importable from a
 * bare Node process (which is what makes it testable). `stream` is the only
 * abstract member in the original, so it is the only one that MUST exist.
 */
export function createAdapter({
  roster,
  credentialOf,
  identityOf,
  fetchImpl = fetch,
  log = () => {},
  provider = 'trae',
  /**
   * The current selection config (`enabledModelIds`, ...).
   *
   * Read on every call rather than captured: the settings page changes it while
   * the picker may already be open, and a cached selection would keep offering
   * models the user just turned off.
   */
  selectionOf = () => ({}),
  /** Ask the pool for the next account in THIS request, or `undefined`. */
  nextCredential = async () => undefined,
  /** Remember that one account could not serve, so ranking skips it briefly. */
  rememberFailure = () => {},
  /**
   * Record one completed turn's token counts against the account that served it.
   *
   * Called only when the upstream actually reported a `token_usage` frame: the
   * plugin's own counter must not invent a number the provider never sent.
   */
  recordUsage = () => {},
  /** The stable id of one credential row, so usage is filed under the right account. */
  credentialIdOf = (credential) => credential?.accountId ?? credential?.userId,
}) {
  /**
   * The channel that serves a model.
   *
   * Read from the live roster rather than assumed: a model is only callable
   * through the function that listed it, and guessing `solo_work_lite` for
   * everything is exactly the `4001`/`4011` trap.
   */
  const channelOf = (model) => {
    const found = roster.models.find((entry) => entry.id === model)
    return found?.function
  }

  /** The model rows this provider advertises right now. */
  const listModels = async () => {
    const credential = await credentialOf()
    if (credential === undefined) return []
    return selectModels(roster.models, selectionOf()).map((model) => ({
      provider,
      id: model.id,
      name: model.name,
      // Images are NOT advertised. The directory marks some rows `multimodal`,
      // but this adapter forwards text parts only, so telling DSH a row accepts
      // an image would make the user attach one and have it silently dropped
      // from the request — a wrong answer with no error. Advertising text alone
      // is the honest shape until the image part is implemented and measured.
      inputModalities: ['text'],
      ...(model.creditMultiplier === undefined
        ? {}
        : { badge: { text: `×${model.creditMultiplier}`, tone: model.creditMultiplier <= 0.1 ? 'success' : 'neutral' } }),
    }))
  }

  /** One exact model's metadata. */
  const resolveModel = async (model) => {
    const found = roster.models.find((entry) => entry.id === model)
    const contextWindow = found?.contextWindow ?? 200_000
    return {
      provider,
      id: model,
      name: found?.name ?? model,
      // See listModels: text only, on purpose, until images are forwarded.
      inputModalities: ['text'],
      context: { contextWindow },
      // Reasoning is offered on every row: the gateway accepts
      // `reasoning_effort` and the stream reports `reasoning_content`. A row that
      // does not reason simply returns none, which is a better failure than
      // withholding the control from a row that does.
      reasoning: {
        efforts: [
          { id: 'low', name: 'Low' },
          { id: 'medium', name: 'Medium' },
          { id: 'high', name: 'High' },
        ],
        defaultEffort: 'high',
      },
    }
  }

  /**
   * One attempt against ONE account.
   *
   * Yields chunks and returns a small verdict. The caller reads the verdict from
   * the generator's return value (`for await` drops it, so the pool loop drives
   * it manually): only an ACCOUNT-level refusal is worth another account, and a
   * channel mismatch is not. Nothing is yielded before the verdict is known —
   * a stream that has already produced output cannot be retried, so a refusal
   * that arrives after the first delta is reported as a failure, not replayed.
   */
  async function* attempt(options, credential, identity, body) {
    const controller = new AbortController()
    const abort = () => controller.abort()
    options.signal?.addEventListener('abort', abort, { once: true })
    let timer
    const resetIdle = () => {
      if (timer !== undefined) clearTimeout(timer)
      timer = setTimeout(() => controller.abort(), IDLE_TIMEOUT_MS)
    }
    resetIdle()

    let response
    try {
      response = await fetchImpl(`${CN_CHAT_HOST}${CHAT_PATH}`, {
        method: 'POST',
        headers: buildHeaders(credential, identity, { accept: 'text/event-stream' }),
        body: JSON.stringify(body),
        signal: controller.signal,
      })
    } catch (error) {
      if (timer !== undefined) clearTimeout(timer)
      options.signal?.removeEventListener?.('abort', abort)
      return { kind: 'retryable', code: 'transport', message: `连接 Trae 失败：${String(error?.message ?? error)}` }
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '')
      if (timer !== undefined) clearTimeout(timer)
      options.signal?.removeEventListener?.('abort', abort)
      return {
        kind: 'fatal',
        failure: {
          message: `Trae 返回 HTTP ${response.status}${text === '' ? '' : `：${text.slice(0, 300)}`}`,
          code: 'http',
          status: response.status,
        },
      }
    }

    const folder = new StreamFolder()
    const splitter = new FrameSplitter()
    const decoder = new TextDecoder()
    const openBlocks = new Set()
    let finished = false
    let nextIndex = 0
    const blockIndex = {}
    const toolBlockIndex = new Map()
    const toolIndex = (wireIndex) => {
      if (!toolBlockIndex.has(wireIndex)) toolBlockIndex.set(wireIndex, nextIndex++)
      return toolBlockIndex.get(wireIndex)
    }

    try {
      for await (const bytes of response.body) {
        resetIdle()
        for (const frame of splitter.push(decoder.decode(bytes, { stream: true }))) {
          const { event, data } = decodeFrame(frame)
          const { chunks, done } = folder.fold(event, data)
          for (const delta of chunks) {
            if (delta.reasoning_content !== undefined) {
              if (!openBlocks.has('reasoning')) {
                openBlocks.add('reasoning')
                blockIndex.reasoning = nextIndex
                yield { type: 'block-start', index: nextIndex++, blockType: 'reasoning' }
              }
              yield { type: 'reasoning-delta', index: blockIndex.reasoning, text: delta.reasoning_content }
            }
            if (delta.content !== undefined) {
              if (!openBlocks.has('text')) {
                openBlocks.add('text')
                blockIndex.text = nextIndex
                yield { type: 'block-start', index: nextIndex++, blockType: 'text' }
              }
              yield { type: 'text-delta', index: blockIndex.text, text: delta.content }
            }
            if (delta.tool_calls !== undefined) {
              for (const call of delta.tool_calls) {
                const index = toolIndex(call.index)
                yield {
                  type: 'tool-call-delta',
                  index,
                  id: call.id ?? `call_${call.index}`,
                  ...(call.function?.name === undefined ? {} : { name: call.function.name }),
                  argumentsDelta: call.function?.arguments ?? '',
                }
              }
            }
          }
          if (done) {
            finished = true
            break
          }
        }
        if (finished) break
      }
    } catch (error) {
      if (timer !== undefined) clearTimeout(timer)
      options.signal?.removeEventListener?.('abort', abort)
      if (error instanceof TraeStreamError) {
        const failure = {
          message: error.message,
          code: `trae-${error.code}`,
          ...(ACCOUNT_FAILURES.has(error.code) ? { retryable: true } : {}),
        }
        // Retryable only when NOTHING has been emitted yet: a stream that has
        // already produced output cannot be replayed on another account without
        // the consumer seeing two answers.
        if (ACCOUNT_FAILURES.has(error.code) && !folder.sawOutput) return { kind: 'retryable', code: `trae-${error.code}`, message: failure.message }
        return { kind: 'fatal', failure }
      }
      return { kind: 'fatal', failure: { message: `Trae 流中断：${String(error?.message ?? error)}`, code: 'stream' } }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      options.signal?.removeEventListener?.('abort', abort)
    }

    if (folder.empty && !finished) {
      return { kind: 'fatal', failure: { message: 'Trae 没有返回任何内容（可能被限流或该模型当前不可用）。', code: 'empty' } }
    }

    if (openBlocks.has('reasoning'))
      yield { type: 'block-end', index: blockIndex.reasoning, block: { type: 'reasoning', text: folder.reasoning } }
    if (openBlocks.has('text'))
      yield { type: 'block-end', index: blockIndex.text, block: { type: 'text', text: folder.content } }

    /**
     * The provider's own token counts, emitted BEFORE the finish chunk.
     *
     * DSH's meter records a `usage` chunk against the turn, and this is the only
     * EXACT accounting available: without it the Trae provider's usage reads as
     * an estimate (or zero) even though the model answered. Only emitted when
     * the upstream actually reported a frame — "no usage reported" and "used
     * zero tokens" are different facts.
     */
    if (folder.usage !== undefined) yield { type: 'usage', usage: folder.usage }

    yield {
      type: 'finish',
      reason: folder.finishReason === 'tool_calls' || folder.toolCalls.length > 0 ? { kind: 'tool-calls' } : { kind: 'stop' },
    }
    return { kind: 'ok', usage: folder.usage }
  }

  /**
   * Stream one call, switching accounts when the pool says a failure is the
   * account's fault.
   *
   * The loop is bounded by the pool's own `next()` and by the codes
   * `ACCOUNT_FAILURES` allows: a rate limit, an exhausted quota or a rejected
   * credential may be worth another account, a channel mismatch is not (replaying
   * it would burn a healthy account on the same error).
   */
  async function* stream(options) {
    const model = options.model ?? DEFAULT_MODEL
    const identity = await identityOf()
    const channel = channelOf(model)
    if (channel === undefined) {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { message: `模型 ${model} 不在当前 Trae 目录里；请在设置页刷新模型列表。`, code: 'unknown-model' },
        },
      }
      return
    }

    let body
    try {
      body = buildRequestBody({
        model,
        function: channel,
        messages: toWireMessages(options),
        ...(options.tools === undefined ? {} : { tools: options.tools.map(toWireTool) }),
        ...(options.reasoningEffort === undefined ? {} : { reasoning_effort: String(options.reasoningEffort) }),
      })
    } catch (error) {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: String(error?.message ?? error), code: 'bad-request' } } }
      return
    }

    const tried = new Set()
    let credential = await credentialOf()
    if (credential === undefined) {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: '没有可用的 Trae 凭据，请先在设置页授权账号。', code: 'no-credential' } } }
      return
    }

    for (;;) {
      const generator = attempt(options, credential, identity, body)
      let verdict
      try {
        for (;;) {
          const step = await generator.next()
          if (step.done === true) {
            verdict = step.value
            break
          }
          yield step.value
        }
      } catch (error) {
        // A consumer-side error (including an abort) must not be retried.
        yield { type: 'finish', reason: { kind: 'error', failure: { message: String(error?.message ?? error), code: 'stream' } } }
        return
      }

      if (verdict?.kind !== 'retryable') {
        if (verdict?.kind === 'fatal') yield { type: 'finish', reason: { kind: 'error', failure: verdict.failure } }
        else if (verdict?.kind === 'ok' && verdict.usage !== undefined) {
          // File the turn's real token counts under the account that served it.
          // Awaited so the settings page cannot read a ledger that is still
          // one turn behind; the write is one small file replace.
          try {
            await recordUsage({
              accountId: credentialIdOf(credential),
              accountName: credential.accountName,
              usage: verdict.usage,
            })
          } catch (error) {
            log(`[usage] could not record: ${String(error?.message ?? error)}`)
          }
        }
        return
      }

      // This account could not serve: remember why, then ask the pool for the
      // next member. `next` is absent when the pool is off, so a pool-less
      // machine reports the refusal instead of silently trying another account.
      const accountId = credential.accountId ?? undefined
      if (accountId !== undefined) rememberFailure?.(accountId, outcomeOfCode(Number(String(verdict.code).replace('trae-', ''))))
      if (accountId !== undefined) tried.add(accountId)
      if (options.signal?.aborted === true) {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: '已取消。', code: 'aborted' } } }
        return
      }
      const next = await nextCredential?.(tried)
      if (next === undefined) {
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: { message: verdict.message, code: verdict.code, ...(ACCOUNT_FAILURES.has(Number(String(verdict.code).replace('trae-', ''))) ? { retryable: true } : {}) },
          },
        }
        return
      }
      credential = next
    }
  }

  return {
    provider,
    providerInfo: () => ({ id: provider, name: 'Trae' }),
    listModels,
    resolveModel,
    /**
     * Prepare one call for an EXACT model.
     *
     * The model is a parameter, not a default: DSH reads the returned metadata to
     * size the context and expose reasoning controls, and answering with another
     * model's facts (the old `DEFAULT_MODEL` fallback) presents one route's
     * capabilities under another route's name.
     */
    prepareCall: async (_provider, model) => ({ model: await resolveModel(model ?? DEFAULT_MODEL), stream }),
    stream,
    /** The channel for a model, exposed so the UI can explain a refusal. */
    channelOf,
  }
}

/**
 * DSH messages to the SOLO `messages` array.
 *
 * DSH keeps a message's content as typed blocks; SOLO wants text parts and a
 * `tool_call_id` on tool results. Anything without a text projection is dropped
 * rather than sent as an empty part the gateway would reject.
 */
function toWireMessages(options) {
  const out = []
  if (typeof options.system === 'string' && options.system !== '') out.push({ role: 'system', content: options.system })
  for (const message of options.messages ?? []) {
    if (message === null || typeof message !== 'object') continue
    const role = message.role
    const text = textOf(message)
    if (role === 'tool') {
      out.push({ role: 'tool', tool_call_id: String(message.toolCallId ?? message.source?.callId ?? ''), content: text })
      continue
    }
    if (role === 'assistant') {
      const calls = (message.content ?? [])
        .filter((block) => block?.type === 'tool-call')
        .map((block) => ({ id: block.id, type: 'function', function: { name: block.name, arguments: block.arguments } }))
      out.push({ role: 'assistant', content: text, ...(calls.length === 0 ? {} : { tool_calls: calls }) })
      continue
    }
    if (role === 'user' || role === 'system' || role === 'developer') out.push({ role, content: text })
  }
  return out
}

/** The plain text of one DSH message. */
function textOf(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
}

/** One DSH tool schema to the SOLO `tools` entry. */
function toWireTool(tool) {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description ?? '',
      parameters: tool.parameters ?? { type: 'object', properties: {} },
    },
  }
}

export { normalizeVersionCode }
