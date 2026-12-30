/**
 * The Trae provider: a DSH `LlmAdapter` that uses Trae's encrypted task API.
 *
 * WHY NOT GO THROUGH AN OPENAI SHIM
 * Chat goes directly to `create_agent_task`; no subprocess, loopback server,
 * OpenAI shim or second credential is needed. This file translates Trae's SSE
 * events into DSH `StreamChunk`s.
 *
 * WHAT THIS FILE OWNS
 * - turning DSH's `GenerateOptions` into a SOLO request body,
 * - reading the SSE stream and emitting `StreamChunk`s,
 * - deciding whether a failure is worth another ACCOUNT (a rate limit or a
 *   drained quota) or is about the request itself (a channel mismatch).
 */
import { normalizeVersionCode } from './identity.js'
import { openAgentTaskStream } from './agent-task.js'
import { selectModels } from './catalog.js'
import { outcomeOfCode } from './pool.js'
import {
  ACCOUNT_FAILURES,
  FrameSplitter,
  StreamFolder,
  TraeStreamError,
  decodeFrame,
} from './protocol-solo.js'

/** How long the stream may stay silent before the call is abandoned. */
const IDLE_TIMEOUT_MS = 120_000
const MAX_ATTEMPTS = 3
/** A model id used when a request names none; the selector always names one. */
const DEFAULT_MODEL = 'glm-5.2'

function abortedReason(error) {
  return error?.name === 'TimeoutError'
    ? { kind: 'error', failure: { code: 'timeout', message: '等待 Trae 响应超时。' } }
    : { kind: 'aborted', failure: { code: 'aborted', message: '已取消。' } }
}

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
  unavailableReasonOf = async () => undefined,
  hasCredential = async () => (await credentialOf()) != null,
  identityOf,
  lifetime,
  fetchImpl = fetch,
  idleTimeoutMs = IDLE_TIMEOUT_MS,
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
  /** Optional DSH attachments service resolver for multimodal image inputs. */
    resolveAttachments = () => undefined,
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
    if (!(await hasCredential())) return []
    return selectModels(roster.models, selectionOf()).map((model) => ({
      provider,
      id: model.id,
      name: model.name,
      inputModalities: model.multimodal === true ? ['text', 'image'] : ['text'],
      ...(model.creditMultiplier === undefined
        ? {}
        : { badge: { text: `×${model.creditMultiplier}`, tone: model.creditMultiplier <= 0.1 ? 'success' : 'neutral' } }),
    }))
  }

  /** One exact model's metadata. Accepts `(provider, model)` per DSH `LlmAdapter`, or `(model)` for direct callers. */
  const resolveModel = async (providerOrModel, maybeModel) => {
    const model = maybeModel ?? providerOrModel
    const found = roster.models.find((entry) => entry.id === model)
    const contextWindow = found?.contextWindow ?? 200_000
    const reasoningOptions = Array.isArray(found?.reasoning?.options) && found.reasoning.options.length
      ? found.reasoning.options
      : ['high']
    const defaultEffort = reasoningOptions.includes(found?.reasoning?.default)
      ? found.reasoning.default
      : reasoningOptions[0]
    return {
      provider,
      id: model,
      name: found?.name ?? model,
      inputModalities: found?.multimodal === true ? ['text', 'image'] : ['text'],
      context: { contextWindow },
      reasoning: {
        efforts: reasoningOptions.map((id) => ({ id, name: id.replaceAll('_', ' ') })),
        defaultEffort,
      },
    }
  }

  /** Yield deltas only. The caller settles accounting before emitting finish. */
  async function* attempt(options, credential, identity, body) {
    const controller = new AbortController()
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal
    const timer = setTimeout(() => controller.abort(new DOMException('Idle timeout', 'TimeoutError')), idleTimeoutMs)
    const folder = new StreamFolder()
    let receivedBytes = 0
    let frameCount = 0
    const eventCounts = new Map()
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

    let response, reader
    try {
      signal.throwIfAborted()
      response = await openAgentTaskStream({
        credential,
        identity,
        model: body.model,
        messages: body.messages,
        system: body.system,
        effort: body.effort,
        fetchImpl,
        signal,
      })
      if (signal.aborted || !response.ok) {
        response.body?.cancel?.()?.catch(() => {})
        signal.throwIfAborted()
        return { failure: { message: `Trae 返回 HTTP ${response.status}`, code: 'http', status: response.status } }
      }
      const responseType = response.headers?.get?.('content-type') ?? ''
      if (!/^text\/event-stream(?:\s*;|$)/i.test(responseType)) {
        response.body?.cancel?.()?.catch(() => {})
        return { failure: { message: 'Trae 返回了非流式响应。', code: 'content-type', status: response.status } }
      }
      // A fetch implementation may return a body detached from its signal.
      // Cancel the reader itself to unblock a pending read, even in that case.
      const stream = response.body.getReader ? response.body : ReadableStream.from(response.body)
      reader = stream.getReader()
      signal.addEventListener('abort', () => reader.cancel().catch(() => {}), { once: true })
      timer.refresh()
      while (!finished) {
        const { done: eof, value: bytes } = await reader.read()
        if (eof) break
        timer.refresh()
        receivedBytes += bytes?.byteLength ?? 0
        for (const frame of splitter.push(decoder.decode(bytes, { stream: true }))) {
          signal.throwIfAborted()
          frameCount++
          const { event, data } = decodeFrame(frame)
          const name = /^[A-Za-z0-9_.-]{1,40}$/.test(event) ? event : 'other'
          const key = eventCounts.has(name) || eventCounts.size < 8 ? name : 'other'
          eventCounts.set(key, (eventCounts.get(key) ?? 0) + 1)
          const { chunks, done } = folder.fold(event, data)
          for (const delta of chunks) {
            signal.throwIfAborted()
            if (delta.reasoning_content !== undefined) {
              if (!openBlocks.has('reasoning')) {
                openBlocks.add('reasoning')
                blockIndex.reasoning = nextIndex
                yield { type: 'block-start', index: nextIndex++, blockType: 'reasoning' }
              }
              signal.throwIfAborted()
              yield { type: 'reasoning-delta', index: blockIndex.reasoning, text: delta.reasoning_content }
            }
            if (delta.content !== undefined) {
              if (!openBlocks.has('text')) {
                openBlocks.add('text')
                blockIndex.text = nextIndex
                yield { type: 'block-start', index: nextIndex++, blockType: 'text' }
              }
              signal.throwIfAborted()
              yield { type: 'text-delta', index: blockIndex.text, text: delta.content }
            }
            if (delta.tool_calls !== undefined) {
              for (const call of delta.tool_calls) {
                const index = toolIndex(call.index)
                yield {
                  type: 'tool-call-delta',
                  index,
                  id: call.id,
                  ...(call.function?.name === undefined ? {} : { name: call.function.name }),
                  argumentsDelta: call.function?.arguments ?? '',
                }
              }
            }
          }
          signal.throwIfAborted()
          if (done) {
            finished = true
            break
          }
        }
      }
      signal.throwIfAborted()
    } catch (error) {
      if (signal.aborted) return { reason: abortedReason(signal.reason) }
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') return { reason: abortedReason(error) }
      if (error instanceof TraeStreamError) {
        const accountFailure = ACCOUNT_FAILURES.has(error.code)
        const retry = accountFailure && !folder.sawOutput && folder.usage === undefined
        const failure = {
          message: error.message,
          code: `trae-${error.code}`,
          ...(retry ? { retryable: true } : {}),
        }
        return { failure, retry, outcome: accountFailure ? outcomeOfCode(error.code) : undefined }
      }
      // Losing the response does not prove that the upstream rejected the POST.
      if (!response) return { failure: { message: '与 Trae 的连接中断，处理结果未知，未自动换号。', code: 'transport' } }
      return { failure: { message: 'Trae 流中断。', code: 'stream' } }
    } finally {
      clearTimeout(timer)
      controller.abort()
      reader?.releaseLock()
    }

    if (folder.empty) {
      const rawContentType = response?.headers?.get?.('content-type')?.split(';', 1)[0].trim() ?? ''
      const contentType = /^[A-Za-z0-9.+_-]+\/[A-Za-z0-9.+_-]+$/.test(rawContentType) ? rawContentType.toLowerCase() : 'unknown'
      const events = [...eventCounts].map(([name, count]) => `${name}:${count}`).join(',') || 'none'
      const details = `transport=agent-task status=${response?.status ?? 'unknown'} content-type=${contentType} bytes=${receivedBytes} frames=${frameCount} events=${events} output=${folder.sawOutput}`
      log(`[stream] empty ${details}`)
      return { failure: { message: `Trae 没有返回任何内容。 [${details}]`, code: 'empty' } }
    }
    if (!finished) return { failure: { message: 'Trae 响应提前结束。', code: 'truncated' } }
    const limited = ['length', 'max_tokens', 'max-tokens'].includes(folder.finishReason)
    if (!limited && folder.incompleteToolCall)
      return { failure: { message: 'Trae 返回了不完整的工具调用。', code: 'incomplete-tool-call' } }

    if (openBlocks.has('reasoning'))
      yield { type: 'block-end', index: blockIndex.reasoning, block: { type: 'reasoning', text: folder.reasoning } }
    if (openBlocks.has('text'))
      yield { type: 'block-end', index: blockIndex.text, block: { type: 'text', text: folder.content } }

    const kind = limited ? 'max-tokens' : folder.toolCalls.length ? 'tool-calls' : 'stop'
    return { reason: { kind }, usage: folder.usage }
  }

  /** The adapter enforces the attempt limit even if the pool returns a stale row. */
  async function* stream(options) {
    if (lifetime) options = { ...options, signal: options.signal ? AbortSignal.any([options.signal, lifetime]) : lifetime }
    const { signal } = options
    if (signal?.aborted) {
      yield { type: 'finish', reason: abortedReason(signal.reason) }
      return
    }
    const model = options.model ?? DEFAULT_MODEL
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

    try {
      const wireMessages = await toWireMessages(options, resolveAttachments)
      const body = {
        model,
        messages: wireMessages,
        ...(typeof options.system === 'string' ? { system: options.system } : {}),
        ...(options.reasoningEffort === undefined ? {} : { effort: String(options.reasoningEffort) }),
      }
      signal?.throwIfAborted()
      const identity = await identityOf()
      signal?.throwIfAborted()
      let credential = await credentialOf(undefined, model)
      signal?.throwIfAborted()
      const tried = new Set()
      let failure = { message: '没有可用的 Trae 凭据，请先在设置页授权账号。', code: 'no-credential' }
      if (!credential) {
        const message = await unavailableReasonOf(model)
        if (message) failure = { message, code: 'accounts-unavailable' }
      }
      while (credential) {
        const accountId = credentialIdOf(credential)
        const identified = typeof accountId === 'string' && accountId.trim() !== ''
        if (tried.size && (!identified || tried.has(accountId))) break
        if (identified) tried.add(accountId)

        // yield* forwards return() on an early break, closing the body and timer.
        const verdict = yield* attempt(options, credential, identity, body)
        signal?.throwIfAborted()
        if (verdict.reason) {
          if (verdict.usage !== undefined) {
            // Consumers can stop at finish, so never defer the write past it.
            if (identified) {
              try {
                await recordUsage({ accountId, accountName: credential.accountName, usage: verdict.usage })
              } catch {
                log('[usage] could not record')
              }
            }
            yield { type: 'usage', usage: verdict.usage }
          }
          signal?.throwIfAborted()
          yield { type: 'finish', reason: verdict.reason }
          return
        }
        failure = verdict.failure
        if (!identified) break
        if (verdict.outcome) await rememberFailure(accountId, verdict.outcome, model)
        signal?.throwIfAborted()
        if (!verdict.retry || tried.size >= MAX_ATTEMPTS) break
        credential = await nextCredential(new Set(tried), model)
        signal?.throwIfAborted()
      }
      yield { type: 'finish', reason: { kind: 'error', failure } }
    } catch (error) {
      const reason = signal?.aborted || error?.name === 'AbortError' || error?.name === 'TimeoutError'
        ? abortedReason(signal?.reason ?? error)
        : { kind: 'error', failure: { message: '无法准备 Trae 请求，请检查凭据和输入。', code: 'bad-request' } }
      yield { type: 'finish', reason }
    }
  }

  return {
    provider,
    providerInfo: (id = provider) => ({ id, name: 'Trae' }),
    providerRetryPolicy: (_provider) => undefined,
    imageRequestPricing: (_provider, _model) => undefined,
    imageRequestTarget: (_provider, _model, image) => ({
      width: image.width,
      height: image.height,
      maxImageBytes: image.bytes,
      imageTargetBytes: image.bytes,
    }),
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
    prepareCall: async (routeProvider, model, signal) => ({
      model: await resolveModel(routeProvider ?? provider, model ?? DEFAULT_MODEL, signal),
      stream,
    }),
    stream,
    /** The channel for a model, exposed so the UI can explain a refusal. */
    channelOf,
  }
}

/**
 * DSH messages to the SOLO `messages` array.
 *
 * DSH keeps a message's content as typed blocks; SOLO accepts `[{type:'text', text}]`
 * and `[{type:'image_url', image_url:{url}}]` parts, plus `tool_call_id` on tool
 * results. Image blocks carrying a DSH attachment ref are resolved through the
 * host's `attachments` service into data URLs.
 */
async function toWireMessages(options, resolveAttachments) {
  const out = []
  if (typeof options.system === 'string' && options.system !== '') out.push({ role: 'system', content: options.system })
  const attachments = resolveAttachments?.()
  for (const message of options.messages ?? []) {
    if (message === null || typeof message !== 'object') continue
    const role = message.role
    if (role === 'tool') {
      out.push({ role: 'tool', tool_call_id: String(message.toolCallId ?? message.source?.callId ?? ''), content: textOf(message) })
      continue
    }
    if (role === 'assistant') {
      const calls = (message.content ?? [])
        .filter((block) => block?.type === 'tool-call')
        .map((block) => ({ id: block.id, type: 'function', function: { name: block.name, arguments: block.arguments } }))
      out.push({ role: 'assistant', content: textOf(message), ...(calls.length === 0 ? {} : { tool_calls: calls }) })
      continue
    }
    if (role === 'user' || role === 'system' || role === 'developer') {
      const parts = await contentPartsOf(message, attachments, options.signal)
      out.push({ role, content: parts.length > 0 ? parts : [{ type: 'text', text: '' }] })
    }
  }
  return out
}

/** Convert a DSH message's content into SOLO text + image_url parts. */
async function contentPartsOf(message, attachments, signal) {
  const content = message?.content
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  if (!Array.isArray(content)) return []
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push({ type: 'text', text: block.text })
      continue
    }
    if (block.type === 'image_url' && typeof block.image_url?.url === 'string' && block.image_url.url !== '') {
      parts.push({ type: 'image_url', image_url: { url: block.image_url.url } })
      continue
    }
    if (block.type === 'image') {
      const url = await resolveImageDataUrl(block, attachments, signal)
      if (url !== undefined) parts.push({ type: 'image_url', image_url: { url } })
    }
  }
  return parts
}

/** Turn a DSH image block (attachment ref or inline base64) into a data URL. */
async function resolveImageDataUrl(block, attachments, signal) {
  if (typeof block.url === 'string' && block.url !== '') return block.url
  if (typeof block.data === 'string' && block.data !== '') {
    if (block.data.startsWith('data:')) return block.data
    const mime = block.mediaType || block.mimeType || 'image/png'
    return `data:${mime};base64,${block.data}`
  }
  const ref = block.attachment
  if (ref !== null && typeof ref === 'object' && typeof attachments?.readImageRequest === 'function') {
    const target = {
      width: typeof ref.width === 'number' && ref.width > 0 ? ref.width : 1568,
      height: typeof ref.height === 'number' && ref.height > 0 ? ref.height : 1568,
      maxImageBytes: 1048576,
      imageTargetBytes: 524288,
    }
    const version = await attachments.readImageRequest(ref, target, signal)
    if (version?.data !== undefined) {
      const mime = version.mediaType || version.mimeType || ref.mediaType || 'image/png'
      const b64 = typeof version.data === 'string' ? version.data : Buffer.from(version.data).toString('base64')
      return `data:${mime};base64,${b64}`
    }
  }
  return undefined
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

export { normalizeVersionCode }
