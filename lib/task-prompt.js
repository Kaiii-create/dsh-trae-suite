/** Project DSH messages into one self-contained Trae task. */
const PROMPT_TOKEN_BUDGET = 24_000 // leave space below the observed admission limit for tool schemas
const RECENT_TOOL_RESULTS = 6
const TOOL_RESULT_TOKENS = 2_000
const OMITTED = '（部分历史或工具输出因单次请求长度限制已省略）'
const CUT = '\n…（中间内容已省略）…\n'

// DSH puts both dialogue and host context in user-role messages. Only these
// sources publish complete replacements. Workspace/skill instructions can be
// incremental, and even identical human replies can mean different things.
const SNAPSHOTS = new Set(['time-context', 'latest-reminder', 'runtime-context', 'skill-catalog'])
const CONTEXT = new Set([
  ...SNAPSHOTS, 'agent-instructions', 'skill-invocation', 'compact-checkpoint',
  'working-directory', 'model-selection', 'session-reference', 'plugin-reference', 'ptc-mode',
])
const IMAGE_NOTE = '[图片未传给模型，无法查看图像内容，请勿猜测。]'
// DSH 0.4 projects attachment blocks to this exact text for text-only adapters.
const DSH_IMAGE = /^\[image omitted because this model accepts text only; attachment sha256:[a-f0-9]{8}\]$/i
const isImage = (part) => part?.type === 'image' || part?.type === 'image_url' ||
  (part?.type === 'text' && typeof part.text === 'string' && DSH_IMAGE.test(part.text))

export class TaskInputError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

function contentOf(content, imageText) {
  if (typeof content === 'string') return content
  const parts = []
  for (const part of Array.isArray(content) ? content : []) {
    if (isImage(part)) parts.push(imageText(part))
    else if (typeof part === 'string') parts.push(part)
    else if (part && (!part.type || part.type === 'text')) {
      const value = part.text ?? part.content
      if (typeof value === 'string' && value) parts.push(value)
    }
  }
  return parts.join('\n')
}

function callNotes(message, toolNames) {
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls
    : Array.isArray(message.content) ? message.content.filter((block) => block?.type === 'tool-call') : []
  const notes = []
  for (const call of calls) {
    const fn = call?.function ?? call
    if (!fn?.name || typeof fn.name !== 'string') continue
    if (call.id) toolNames.set(call.id, fn.name)
    const args = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {})
    notes.push('Tool call ' + fn.name + ' arguments: ' + args)
  }
  return notes
}

function roleOf(message) {
  const role = String(message.role ?? 'user').toLowerCase()
  if (role !== 'user') return role
  const source = message.source
  if (CONTEXT.has(source?.kind) || (source?.kind !== 'user' && source?.form === 'snapshot')) return 'context'
  return role
}

export function prepareTaskPrompt(messages, system, toolRule, cachedImage = () => undefined) {
  const systems = new Set([system])
  const toolNames = new Map()
  const snapshots = new Map()
  const records = []
  const input = (messages ?? []).filter((message) => message && typeof message === 'object')
  const users = input.filter((message) => roleOf(message) === 'user')
  const current = users.at(-1)
  const lastStep = Math.max(input.lastIndexOf(current), input.findLastIndex((item) => roleOf(item) === 'assistant'))
  const hasImage = (message) => Array.isArray(message?.content) && message.content.some(isImage)
  const currentHasImage = hasImage(current) ||
    input.some((item, i) => i > lastStep && item.role === 'tool' && hasImage(item))
  for (const [index, message] of input.entries()) {
    const role = roleOf(message)
    const images = []
    const text = contentOf(message.content, (block) => {
      if (message === current || (role === 'tool' && index > lastStep)) {
        if (block.offloaded || block.type === 'text') {
          if (role === 'tool') return IMAGE_NOTE
          throw new TaskInputError('UNSUPPORTED_CONTENT', 'DSH 已省略图片，请选择支持图片的 Trae 模型并重新附图。')
        }
        images.push({ block })
        return '[附图]'
      }
      // A follow-up can reuse the preceding turn's already-uploaded image.
      // Never upload historical attachments from another route or account.
      const id = !block.offloaded && !currentHasImage && message === users.at(-2) && cachedImage(block)
      if (!id) return IMAGE_NOTE
      images.push({ id })
      return '[上轮附图]'
    })
    if (role === 'system' || role === 'developer') {
      systems.add(text)
    } else if (role === 'context') {
      const kind = message.source.kind
      const record = { role, kind, text: 'DSH context (' + kind + '): ' + text }
      if (SNAPSHOTS.has(kind)) snapshots.set(kind, record)
      records.push(record)
    } else if (role === 'user') {
      records.push({ role, images, text: 'User: ' + text })
    } else if (role === 'assistant') {
      const parts = [text, ...callNotes(message, toolNames)].filter(Boolean)
      if (parts.length) records.push({ role, text: 'Assistant: ' + parts.join('\n') })
    } else if (role === 'tool') {
      const id = message.tool_call_id ?? message.toolCallId ?? message.source?.callId
      const name = toolNames.get(id) || id
      const label = name ? 'Tool result (' + name + '):' : 'Tool result:'
      records.push({ role, images, label, text: label + ' ' + text })
    }
  }
  systems.add(toolRule)
  const rules = [...systems].filter((item) => typeof item === 'string' && item.trim()).join('\n\n')
  const active = records.filter((entry) => !snapshots.has(entry.kind) || snapshots.get(entry.kind) === entry)
  const prompt = composePrompt(active, PROMPT_TOKEN_BUDGET - estimateTokens(rules))
  const images = active.flatMap((entry) => entry.text && entry.images ? entry.images : [])
  if (images.length > 5) throw new TaskInputError('UNSUPPORTED_CONTENT', '当前请求包含超过 5 张图片，请分批发送。')
  return { system: rules, prompt, images }
}

// 21 units per token gives the existing estimates of 1.5 CJK or 3.5 Latin
// characters per token. Count code points so a cut never splits an emoji.
const units = (character) => character.codePointAt(0) >= 0x2e80 ? 14 : 6

export function estimateTokens(text) {
  if (typeof text !== 'string') return 0
  let weight = 0
  for (const character of text) weight += units(character)
  return Math.ceil(weight / 21)
}

function clip(text, limit) {
  const room = (limit - estimateTokens(CUT)) * 21
  const take = (chars, available) => {
    let length = 0
    for (const char of chars) {
      available -= units(char)
      if (available < 0) break
      length += char.length
    }
    return length
  }
  const head = take(text, Math.floor(room * 0.6))
  const suffix = Array.from(text.slice(-Math.ceil(limit * 3.5))).reverse()
  const tail = take(suffix, Math.floor(room * 0.4))
  return text.slice(0, head) + CUT + text.slice(text.length - tail)
}

function composePrompt(records, budget) {
  const users = records.filter((entry) => entry.role === 'user')
  const latest = users.at(-1)
  if (!records.length || latest?.text.trim() === 'User:') {
    throw new TaskInputError('bad-request', '没有可发送的文字，请补充问题。')
  }
  const overflow = () => new TaskInputError('CONTEXT_WINDOW_EXCEEDED',
    '系统指令和本轮必要内容超过 Trae 单次请求上限。请缩短提问或引用的内容，插件未截断当前问题发送。')
  const join = () => records.map((entry) => entry.text).filter(Boolean).join('\n\n')
  // Avoid allocating a second, unbounded copy of potentially huge tool bodies.
  const rawSize = records.reduce((size, entry) => size + entry.text.length, 0)
  if (rawSize <= budget * 3.5) {
    const whole = join()
    if (estimateTokens(whole) <= budget) return whole
  }
  if (latest && estimateTokens(latest.text) > budget) throw overflow()

  // Charge for separators and the omission notice as well as the bodies.
  // Only the local records change; DSH retains the original conversation.
  const cost = (text) => text ? estimateTokens(text) + 1 : 0
  let used = records.reduce((sum, entry) => sum + cost(entry.text), cost(OMITTED))
  function replace(entry, text) {
    if (used <= budget || entry === latest) return
    const saving = cost(entry.text) - cost(text)
    if (saving <= 0) return
    used -= saving
    entry.text = text
  }
  function shrink(entry, limit) {
    if (used > budget && entry !== latest && estimateTokens(entry.text) > limit) {
      replace(entry, clip(entry.text, limit))
    }
  }

  const tools = records.filter((entry) => entry.role === 'tool')
  for (const tool of tools.slice(0, -RECENT_TOOL_RESULTS)) {
    replace(tool, tool.label + ' [已省略 ' + tool.text.length + ' 字；需要时可重新读取]')
  }
  for (const entry of records) if (entry.kind === 'skill-catalog') shrink(entry, 1_500)
  for (const tool of tools.slice(-RECENT_TOOL_RESULTS)) shrink(tool, TOOL_RESULT_TOKENS)

  // Drop complete turns, then complete assistant + tool batches. Crossing
  // the budget halfway through a group must not leave a stray reply/result.
  function drop(entry) {
    used -= cost(entry.text)
    entry.text = ''
  }
  const anchors = new Set([users[0], ...users.slice(-3)])
  let discard = false
  const batches = []
  let batch
  for (const entry of records) {
    if (entry.role === 'context') continue
    if (entry.role === 'user') {
      discard = used > budget && !anchors.has(entry)
      batch = undefined
    }
    if (discard) drop(entry)
    else if (entry.role !== 'user') {
      if (!batch || entry.role === 'assistant') {
        batch = []
        batches.push(batch)
      }
      batch.push(entry)
    }
  }
  for (const entry of records) {
    if (entry.role === 'context') shrink(entry, 3_000)
    if (entry.role === 'assistant') shrink(entry, 1_500)
    if (entry.role === 'user') shrink(entry, 4_000)
  }
  for (const older of batches.slice(0, -1)) {
    if (used <= budget) break
    older.forEach(drop)
  }
  // A particularly large current request can leave little room even for the
  // live thread. Keep the current question verbatim or fail before the POST.
  for (const entry of records) shrink(entry, 512)
  if (used > budget && !batch) batches.at(-1)?.forEach(drop)
  for (const entry of records) {
    if (entry.role === 'context' || entry.role === 'user') replace(entry, '')
  }
  const prompt = OMITTED + '\n\n' + join()
  if (estimateTokens(prompt) <= budget) return prompt
  if (latest && join() === latest.text) return latest.text
  throw overflow()
}
